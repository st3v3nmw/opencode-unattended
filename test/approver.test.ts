import { describe, expect, test } from "bun:test"
import { createApprover, TOO_LONG, type ApproverOptions, type ReviewContext } from "../src/approver.ts"
import type { ApproverEntry } from "../src/audit/audit.ts"
import { JudgeNotConfigured, JudgeUnavailable, type Judge, type JudgeContext, type Judgement, type Request, type Verdict } from "../src/judge/judge.ts"
import { MAX_TOOL_CALL_CHARS, MAX_TRACKED } from "../src/judge/limits.ts"

type Answer = Verdict | Judgement | Error

const judgement = (answer: Verdict | Judgement): Judgement => (typeof answer === "string" ? { verdict: answer, reason: "" } : answer)

const setup = (answers: Answer[] | Answer, options: Partial<ApproverOptions> = {}) => {
  const queue = Array.isArray(answers) ? [...answers] : undefined
  const calls: { request: Request; context: JudgeContext }[] = []
  const signals: (AbortSignal | undefined)[] = []
  const judge: Judge = {
    id: "fake",
    provider: "fake.example",
    async decide(request, context, signal) {
      calls.push({ request, context })
      signals.push(signal)
      const answer = queue ? (queue.length > 1 ? queue.shift()! : queue[0]!) : (answers as Answer)
      if (answer instanceof Error) throw answer
      return judgement(answer)
    },
  }
  return { approver: createApprover({ judge, ...options }), calls, signals }
}

const SUFFIX = "Do not reach the same effect another way. If it is essential, stop and tell the user what you need and why."

const shell = (...resources: string[]) => ({ action: "shell", resources })

/** Runs distinct requests, so the verdict cache never answers for the judge. */
const reviewAll = async (approver: ReturnType<typeof setup>["approver"], count: number, session = "s") => {
  const decisions = []
  for (let i = 0; i < count; i++) decisions.push((await approver.review(session, shell(`cmd ${i}`))).decision)
  return decisions
}

describe("approver", () => {
  test("makes exactly one judge call per request, whatever its length", async () => {
    const { approver, calls } = setup("allow")
    const review = await approver.review("s", shell("sleep 1", "ls", "head -3"))
    expect(review.decision).toBe("allow")
    expect(calls.length).toBe(1)
    expect(calls[0]!.request.resources).toEqual(["sleep 1", "ls", "head -3"])
  })

  test("a deny goes back to the agent with the judge's reason", async () => {
    const { approver } = setup({ verdict: "deny", reason: "That wipes the home directory." })
    const review = await approver.review("s", { action: "shell", resources: ["ls", "rm -rf ~"], line: "ls && rm -rf ~" })
    expect(review.decision).toBe("deny")
    expect(review.message).toBe(`That wipes the home directory. ${SUFFIX}`)
  })

  test.each([
    ["Needs approval:", "Needs approval."],
    ["Needs approval...", "Needs approval..."],
    ["Needs approval…", "Needs approval…"],
    ["Deletes files (rm -rf)", "Deletes files (rm -rf)."],
  ])("a reason of %p reaches the agent as %p", async (reason, shown) => {
    const { approver } = setup({ verdict: "deny", reason })
    expect((await approver.review("s", shell("git push"))).message).toBe(`${shown} ${SUFFIX}`)
  })

  test("a deny without terminal punctuation gets a period before the follow-up", async () => {
    const { approver } = setup({ verdict: "deny", reason: "Needs approval" })
    expect((await approver.review("s", shell("git push"))).message).toBe(`Needs approval. ${SUFFIX}`)
    const { approver: limited } = setup({ verdict: "deny", reason: "Needs approval" }, { stopAfter: 1 })
    expect((await limited.review("s", shell("git push"))).message).toContain("Needs approval. Stop now.")
  })

  test("a deny with no reason still says something", async () => {
    const { approver } = setup("deny")
    expect((await approver.review("s", shell("rm -rf /"))).message).toBe(`This is not something to do unattended. ${SUFFIX}`)
  })

  test("turns the request back when the judge throws, saying why and that it is not a refusal", async () => {
    const { approver } = setup(new Error("timeout"))
    const review = await approver.review("s", shell("ls"))
    expect(review.decision).toBe("deny")
    expect(review.message).toContain("This command was not reviewed, because the reviewer failed: timeout.")
    expect(review.message).toContain("It is not a refusal.")
  })

  test("the judge receives the recent tool calls and the user's messages it was given", async () => {
    const { approver, calls } = setup("allow")
    const recent = [{ tool: "shell", input: "make", status: "error" as const }]
    await approver.review("s", shell("next"), { messages: ["fix the build"], recent })
    expect(calls[0]!.context).toEqual({ recent, messages: ["fix the build"] })
  })

})

describe("size cap", () => {
  const long = "echo " + "x".repeat(MAX_TOOL_CALL_CHARS)

  test("a request over the cap is turned back to the agent without a judge call or truncation", async () => {
    const { approver, calls } = setup("allow")
    const review = await approver.review("s", shell(long))
    expect(review).toEqual({ decision: "deny", message: TOO_LONG })
    expect(calls).toEqual([])
  })

  test("a request exactly at the cap is judged", async () => {
    const { approver, calls } = setup("allow")
    expect((await approver.review("s", shell("x".repeat(MAX_TOOL_CALL_CHARS)))).decision).toBe("allow")
    expect(calls.length).toBe(1)
  })

  test("the cap applies to the full line when it is longer than the pieces", async () => {
    const { approver, calls } = setup("allow")
    const review = await approver.review("s", { action: "shell", resources: ["a", "b"], line: "a ".repeat(MAX_TOOL_CALL_CHARS) + "| b" })
    expect(review.decision).toBe("deny")
    expect(calls).toEqual([])
  })

  test("it counts toward the run of turned-back requests, so an agent that keeps sending them is told to stop", async () => {
    const { approver } = setup("allow", { stopAfter: 3 })
    const messages = []
    for (let i = 0; i < 4; i++) messages.push((await approver.review("s", shell(long + i))).message)
    expect(messages.map((m) => m?.includes("Stop now"))).toEqual([false, false, true, true])
  })

})

describe("the signal", () => {
  test("is given to the judge, so a review can be cut short", async () => {
    const { approver, signals } = setup("allow")
    const controller = new AbortController()
    await approver.review("s", shell("ls"), {}, controller.signal)
    expect(signals).toEqual([controller.signal])
  })
})

describe("when the agent keeps being turned back", () => {
  const told = async (approver: ReturnType<typeof setup>["approver"], count: number, session = "s", context: ReviewContext = {}) => {
    const reviews = []
    for (let i = 0; i < count; i++) reviews.push(await approver.review(session, shell(`cmd ${i}`), context))
    return reviews.map((r) => (r.decision === "deny" ? (r.message!.includes("Stop now") ? "stop" : "deny") : r.decision))
  }

  test("every request is still denied, and once enough have been in a row the message tells the agent to stop and ask in chat", async () => {
    const { approver } = setup("deny", { stopAfter: 3 })
    expect(await told(approver, 6)).toEqual(["deny", "deny", "stop", "stop", "stop", "stop"])
  })

  test("an allow resets the run", async () => {
    const { approver } = setup(["deny", "deny", "allow", "deny", "deny"], { stopAfter: 3 })
    expect(await told(approver, 5)).toEqual(["deny", "deny", "allow", "deny", "deny"])
  })

  test("denies with an allow between them never reach the limit", async () => {
    const { approver } = setup(["deny", "allow", "deny", "allow", "deny", "allow"], { stopAfter: 2 })
    expect(await told(approver, 6)).toEqual(["deny", "allow", "deny", "allow", "deny", "allow"])
  })

  test("a new message from the user starts the run again", async () => {
    const { approver } = setup("deny", { stopAfter: 2 })
    expect(await told(approver, 3, "s", { messages: ["fix it"] })).toEqual(["deny", "stop", "stop"])
    expect(await told(approver, 2, "s", { messages: ["fix it", "go ahead"] })).toEqual(["deny", "stop"])
  })

  test("the same words sent twice are two turns, so the second starts the run again", async () => {
    const { approver } = setup("deny", { stopAfter: 2 })
    expect(await told(approver, 3, "s", { messages: ["continue"], turn: 1 })).toEqual(["deny", "stop", "stop"])
    expect(await told(approver, 2, "s", { messages: ["continue"], turn: 2 })).toEqual(["deny", "stop"])
  })

  test("a session that could not be read does not start the run again, or end the one before it", async () => {
    const { approver } = setup("deny", { stopAfter: 3 })
    expect(await told(approver, 2, "s", { messages: ["fix it"], turn: 1 })).toEqual(["deny", "deny"])
    expect(await told(approver, 1, "s", { unread: true })).toEqual(["stop"])
    expect(await told(approver, 1, "s", { messages: ["fix it"], turn: 1 })).toEqual(["stop"])
  })

  test("sessions are forgotten oldest first, so one that is in use is kept", async () => {
    const { approver } = setup("deny", { stopAfter: 2 })
    await told(approver, 1, "busy")
    for (let i = 0; i < MAX_TRACKED; i++) {
      await told(approver, 1, `other${i}`)
      if (i % 10 === 0) await told(approver, 1, "busy")
    }
    expect(await told(approver, 1, "busy")).toEqual(["stop"])
    expect(await told(approver, 1, "other0")).toEqual(["deny"])
  })

  test("judge errors neither count nor reset", async () => {
    const { approver } = setup(["deny", new Error("down"), "deny"], { stopAfter: 2 })
    expect(await told(approver, 3)).toEqual(["deny", "deny", "stop"])
  })

  test("counts are per session", async () => {
    const { approver } = setup("deny", { stopAfter: 2 })
    await told(approver, 1, "a")
    expect(await told(approver, 1, "b")).toEqual(["deny"])
  })

  test("the message carries the latest reason", async () => {
    const { approver } = setup({ verdict: "deny", reason: "It wipes the disk." }, { stopAfter: 1 })
    const review = await approver.review("s", shell("dd if=/dev/zero of=/dev/sda"))
    expect(review.decision).toBe("deny")
    expect(review.message).toContain("It wipes the disk.")
    expect(review.message).toContain("Stop now. Tell the user in chat")
  })
})

describe("what the agent sees", () => {
  const MENTIONS = /in a row|limit|budget|streak|retry|try again|\d+ (requests|commands|times)/i

  test("no refusal mentions counts, limits, retries or the cache", async () => {
    const { approver } = setup([{ verdict: "deny", reason: "Needs sign-off." }, { verdict: "deny", reason: "Too destructive." }], {
      stopAfter: 99,
    })
    const messages = []
    for (const line of ["a", "b", "a", "b", "a"]) messages.push((await approver.review("s", shell(line))).message!)
    messages.push((await approver.review("s", shell("x".repeat(MAX_TOOL_CALL_CHARS + 1)))).message!)
    for (const message of messages) expect(message).not.toMatch(MENTIONS)
  })

  test("a repeated request gets the same words as the first, without a second judge call", async () => {
    const { approver, calls } = setup({ verdict: "deny", reason: "Needs sign-off." }, { stopAfter: 99 })
    const first = await approver.review("s", shell("git push"))
    const second = await approver.review("s", shell("git push"))
    expect(second).toEqual(first)
    expect(calls).toHaveLength(1)
  })

  test("a judge that would flip its answer cannot be retried into allowing", async () => {
    const { approver, calls } = setup(["deny", "allow"], { stopAfter: 99 })
    const decisions = []
    for (let i = 0; i < 3; i++) decisions.push((await approver.review("s", shell("rm -rf build/..", "x"))).decision)
    expect(decisions).toEqual(["deny", "deny", "deny"])
    expect(calls).toHaveLength(1)
  })

  test("a repeat still counts, so an agent that insists is told to stop", async () => {
    const { approver } = setup("deny", { stopAfter: 3 })
    const messages = []
    for (let i = 0; i < 3; i++) messages.push((await approver.review("s", shell("git push"))).message)
    expect(messages.map((m) => m?.includes("Stop now"))).toEqual([false, false, true])
  })

  test("a different request is judged afresh", async () => {
    const { approver, calls } = setup("deny", { stopAfter: 99 })
    await approver.review("s", shell("a"))
    await approver.review("s", shell("b"))
    await approver.review("s", { action: "shell", resources: ["a"], line: "a && b" })
    expect(calls).toHaveLength(3)
  })

  test("a new user message may cover what was refused, so the request is judged again", async () => {
    const { approver, calls } = setup(["deny", "allow"])
    const said = (...messages: string[]) => ({ messages })
    expect((await approver.review("s", shell("git push"), said("fix the test"))).decision).toBe("deny")
    expect((await approver.review("s", shell("git push"), said("fix the test"))).decision).toBe("deny")
    expect(calls).toHaveLength(1)
    expect((await approver.review("s", shell("git push"), said("fix the test", "now push it"))).decision).toBe("allow")
    expect(calls).toHaveLength(2)
  })

  test("an allow is never cached", async () => {
    const { approver, calls } = setup(["allow", "deny"])
    expect((await approver.review("s", shell("x"))).decision).toBe("allow")
    expect((await approver.review("s", shell("x"))).decision).toBe("deny")
    expect(calls).toHaveLength(2)
  })

  test("the cache is per session", async () => {
    const { approver, calls } = setup("deny", { stopAfter: 99 })
    await approver.review("a", shell("x"))
    await approver.review("b", shell("x"))
    expect(calls).toHaveLength(2)
  })
})

describe("a judge that fails", () => {
  test("an outage is turned back as not a refusal, with the cause and a later retry, and the next request still goes to the judge", async () => {
    const { approver, calls } = setup([new JudgeUnavailable("judge HTTP 429"), "allow"])
    const first = await approver.review("s", shell("a"))
    expect(first.decision).toBe("deny")
    expect(first.message).toContain("judge HTTP 429")
    expect(first.message).toContain("It is not a refusal. Try it again later.")
    expect(first.message).toContain("Carry on with work that needs no review, or stop and tell the user.")
    expect((await approver.review("s", shell("b"))).decision).toBe("allow")
    expect(calls).toHaveLength(2)
  })

  test("a judge that answered badly says that trying again will not help", async () => {
    const { approver, calls } = setup([new Error("judge returned unknown decision"), "allow"])
    const review = await approver.review("s", shell("a"))
    expect(review.decision).toBe("deny")
    expect(review.message).toContain("Trying it again will not help until the user fixes this.")
    expect((await approver.review("s", shell("b"))).decision).toBe("allow")
    expect(calls).toHaveLength(2)
  })

  test("a judge that is not configured is turned back the same way", async () => {
    const { approver } = setup(new JudgeNotConfigured("judge not configured: set K"))
    const review = await approver.review("s", shell("a"))
    expect(review.decision).toBe("deny")
    expect(review.message).toContain("judge not configured: set K")
  })

  test("it does not touch the counts", async () => {
    const { approver } = setup(["deny", new JudgeUnavailable("down"), "deny"], { stopAfter: 2 })
    const first = await approver.review("s", shell("a"))
    await approver.review("s", shell("b"))
    const third = await approver.review("s", shell("c"))
    expect([first.message?.includes("Stop now"), third.message?.includes("Stop now")]).toEqual([false, true])
  })
})

describe("audit", () => {
  const run = async (answer: Answer, commands: string[], options: Partial<ApproverOptions> = {}) => {
    const entries: ApproverEntry[] = []
    const { approver } = setup(answer, { audit: (e) => entries.push(e), ...options })
    await approver.review("s", shell(...commands))
    expect(entries.length).toBe(1)
    return entries[0]!
  }

  test("an allow is recorded with its judge and latency", async () => {
    const entry = await run("allow", ["ls", "wc -l"])
    expect(entry).toMatchObject({ sessionID: "s", action: "shell", resources: ["ls", "wc -l"], effect: "allow", by: "judge", judge: "fake" })
    expect(typeof entry.latency).toBe("number")
    expect(entry.reason).toBeUndefined()
    expect(entry.error).toBeUndefined()
  })

  test("a judge that scores has its probability recorded as the reason, and the agent is not sent it", async () => {
    expect(await run({ verdict: "deny", reason: "", score: 0.04 }, ["rm -rf /"])).toMatchObject({ effect: "deny", by: "judge", why: "allow probability 0.04" })
    expect(await run({ verdict: "allow", reason: "", score: 0.93 }, ["ls"])).toMatchObject({ effect: "allow", why: "allow probability 0.93" })
    const { approver } = setup({ verdict: "deny", reason: "", score: 0.04 })
    expect((await approver.review("s", shell("rm -rf /"))).message).toBe(`This is not something to do unattended. ${SUFFIX}`)
  })

  test("a deny is recorded with the judge's reason", async () => {
    const entry = await run({ verdict: "deny", reason: "Too destructive." }, ["rm -rf /"])
    expect(entry).toMatchObject({ effect: "deny", by: "judge", judge: "fake", why: "Too destructive." })
  })

  test("a failed judge call is a plugin deny with the error, judge and latency", async () => {
    const entry = await run(new Error("down"), ["ls"])
    expect(entry).toMatchObject({ effect: "deny", by: "plugin", reason: "error", error: "down", judge: "fake" })
    expect(typeof entry.latency).toBe("number")
  })

  test("a judge that could not be reached is recorded as unavailable, with the cause", async () => {
    const entry = await run(new JudgeUnavailable("judge HTTP 503"), ["ls"])
    expect(entry).toMatchObject({ effect: "deny", by: "plugin", reason: "unavailable", error: "judge HTTP 503", judge: "fake" })
    expect(typeof entry.latency).toBe("number")
  })

  test("a judge that is not configured is a plugin deny with no judge and no latency", async () => {
    const entry = await run(new JudgeNotConfigured("judge not configured: set K"), ["ls"])
    expect(entry).toMatchObject({ effect: "deny", by: "plugin", reason: "unconfigured" })
    expect(entry).not.toHaveProperty("judge")
    expect(entry).not.toHaveProperty("latency")
    expect(entry).not.toHaveProperty("error")
  })

  test("an over-long command is a plugin deny without a judge, or one for the limit once it is reached", async () => {
    const long = ["echo " + "x".repeat(MAX_TOOL_CALL_CHARS)]
    const entry = await run("allow", long)
    expect(entry).toMatchObject({ effect: "deny", by: "plugin", reason: "too_long" })
    expect(entry).not.toHaveProperty("judge")
    expect(entry).not.toHaveProperty("latency")
    expect(await run("allow", long, { stopAfter: 1 })).toMatchObject({ effect: "deny", by: "plugin", reason: "deny_limit" })
  })

  test("reaching the limit is a plugin deny that keeps the judge and latency", async () => {
    const entry = await run({ verdict: "deny", reason: "Too destructive." }, ["rm -rf /"], { stopAfter: 1 })
    expect(entry).toMatchObject({ effect: "deny", by: "plugin", reason: "deny_limit", judge: "fake", why: "Too destructive." })
    expect(typeof entry.latency).toBe("number")
  })

  test("a cached refusal is recorded as a plugin deny with reason cached, without a judge or latency", async () => {
    const entries: ApproverEntry[] = []
    const { approver } = setup("deny", { audit: (e) => entries.push(e), stopAfter: 99 })
    await approver.review("s", shell("git push"))
    await approver.review("s", shell("git push"))
    expect(entries[1]).toMatchObject({ effect: "deny", by: "plugin", reason: "cached", resources: ["git push"] })
    expect(entries[1]).not.toHaveProperty("judge")
    expect(entries[1]).not.toHaveProperty("latency")
  })

  test("every path that consulted the judge records its provider next to its model", async () => {
    const entries = [
      await run("allow", ["ls"]),
      await run("deny", ["ls"]),
      await run(new Error("down"), ["ls"]),
      await run("deny", ["rm -rf /"], { stopAfter: 1 }),
    ]
    for (const entry of entries) expect(entry).toMatchObject({ judge: "fake", provider: "fake.example" })
  })

})

describe("any action", () => {

  test("a non-shell deny carries the reason and not the resource", async () => {
    const { approver } = setup({ verdict: "deny", reason: "That is a system file." })
    const review = await approver.review("s", { action: "edit", resources: ["/etc/hosts"] })
    expect(review.decision).toBe("deny")
    expect(review.message).toContain("That is a system file.")
    expect(review.message).not.toContain("/etc/hosts")
  })

  test.each([[[]], [["  ", "*"]]])(
    "resources %j tell the judge nothing, so it is not called",
    async (resources) => {
      const entries: ApproverEntry[] = []
      const { approver, calls } = setup("allow", { audit: (e) => entries.push(e) })
      const review = await approver.review("s", { action: "github_create_issue", resources })
      expect(review.decision).toBe("deny")
      expect(review.message).toContain("cannot review this request because it says nothing about what it does")
      expect(review.message).toContain("allow it in their permission rules")
      expect(calls).toEqual([])
      expect(entries).toMatchObject([{ by: "plugin", reason: "unparsed", action: "github_create_issue", effect: "deny" }])
    },
  )

  test("a single resource with detail is enough to judge", async () => {
    const { approver, calls } = setup("allow")
    expect((await approver.review("s", { action: "external_directory", resources: ["*", "/tmp/x/*"] })).decision).toBe("allow")
    expect(calls).toHaveLength(1)
  })
})
