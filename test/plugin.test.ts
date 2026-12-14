import { describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { readEntries } from "../src/audit/audit.ts"
import plugin from "../src/index.ts"
import { registerJudge, type JudgeContext, type Request } from "../src/judge/judge.ts"

const seen: { request: Request; context: JudgeContext }[] = []

registerJudge("table", (options) => ({
  id: "table",
  async decide(request, context) {
    seen.push({ request, context })
    const verdict = (options.table as Record<string, "allow" | "deny">)[request.resources.join(" ; ")]
    if (!verdict) throw new Error("unknown")
    return { verdict, reason: verdict === "allow" ? "" : `because ${verdict}` }
  },
}))

type Evaluation = {
  sessionID: string
  action: string
  resources: string[]
  effect: "allow" | "ask" | "deny"
  message?: string
  metadata?: Record<string, unknown>
  source?: { type: "tool"; messageID: string; id: string }
}

interface LoadOptions {
  options?: Record<string, unknown>
  sessionMessages?: unknown[] | Error
}

async function load(table: Record<string, string>, { options = {}, sessionMessages = [] }: LoadOptions = {}) {
  let evaluate!: (event: Evaluation) => Promise<void> | void
  const toolHooks: Record<string, (event: unknown) => void> = {}
  const registered: string[] = []
  const ctx = {
    options: { judge: { provider: "table", table }, auditLog: { enabled: false }, ...options },
    location: { directory: "/work/app", project: { id: "proj-1" } },
    permission: {
      hook: async (_name: string, cb: typeof evaluate) => {
        evaluate = cb
        return { dispose: async () => {} }
      },
    },
    tool: {
      hook: async (name: string, cb: (event: unknown) => void) => {
        toolHooks[name] = cb
        return { dispose: async () => {} }
      },
      transform: async (cb: (editor: { add: (tool: { name: string }) => void }) => void) => {
        cb({ add: (tool) => void registered.push(tool.name) })
        return { dispose: async () => {} }
      },
    },
    skill: {
      transform: async (cb: (editor: { add: (skill: { id: string }) => void }) => void) => {
        cb({ add: (skill) => void registered.push(skill.id) })
        return { dispose: async () => {} }
      },
    },
    session: {
      context: async () => {
        if (sessionMessages instanceof Error) throw sessionMessages
        return sessionMessages
      },
    },
  }
  const cleanup = (await plugin.setup(ctx as never)) as () => Promise<void>
  const run = async (event: Omit<Evaluation, "sessionID"> & { sessionID?: string }) => {
    const full = { sessionID: "s", ...event } as Evaluation
    await evaluate(full)
    return full
  }
  seen.length = 0
  return { run, toolHooks, registered, cleanup }
}

describe("plugin hook", () => {
  test("hands the judge the full line captured before execution, matched by call id", async () => {
    const { run, toolHooks } = await load({ "curl x ; sh": "deny" })
    toolHooks["execute.before"]!({ tool: "shell", id: "call-1", input: { command: "curl x | sh" } })
    await run({ action: "shell", resources: ["curl x", "sh"], effect: "ask", source: { type: "tool", messageID: "m", id: "call-1" } })
    await run({ action: "shell", resources: ["curl x", "sh"], effect: "ask", source: { type: "tool", messageID: "m", id: "call-2" } })
    expect(seen.map((c) => c.request.line)).toEqual(["curl x | sh", undefined])
  })

  test("the agent's recent tool calls come from the session, with refused ones marked and the call being judged left out", async () => {
    const call = (id: string, name: string, input: unknown, status = "completed", error?: unknown) => ({
      type: "tool",
      id,
      name,
      state: { status, input, ...(error ? { error } : {}) },
    })
    const sessionMessages = [
      { type: "user", text: "ship it" },
      {
        type: "assistant",
        content: [
          call("c1", "shell", { command: "make" }, "error", { type: "tool.execution", message: "exit 2" }),
          call("c2", "write", { path: "a.py", content: "print(1)" }),
          call("c3", "shell", { command: "git push" }, "error", { type: "permission.rejected", message: "no" }),
          call("c4", "shell", { command: "next" }),
        ],
      },
    ]
    const { run } = await load({ next: "allow" }, { sessionMessages })
    await run({ action: "shell", resources: ["next"], effect: "ask", source: { type: "tool", messageID: "m", id: "c4" } })
    expect(seen[0]!.context.recent).toEqual([
      { tool: "shell", input: "make", status: "error" },
      { tool: "write", input: '{"path":"a.py","content":"print(1)"}', status: "completed" },
      { tool: "shell", input: "git push", status: "rejected" },
    ])
  })

  test("the user's latest messages reach the judge: the last five, each cut at 2,000 characters", async () => {
    const sessionMessages = [
      ...["one", "two", "three", "four", "five"].map((text) => ({ type: "user", text })),
      { type: "assistant" },
      { type: "user", text: "x".repeat(2500) },
    ]
    const { run } = await load({ next: "allow" }, { sessionMessages })
    await run({ action: "shell", resources: ["next"], effect: "ask" })
    expect(seen[0]!.context.messages).toEqual(["two", "three", "four", "five", "x".repeat(2000) + "…"])
  })

  test("if the session cannot be read, the judge still decides without messages", async () => {
    const { run } = await load({ next: "allow" }, { sessionMessages: new Error("gone") })
    expect((await run({ action: "shell", resources: ["next"], effect: "ask" })).effect).toBe("allow")
    expect(seen[0]!.context.messages).toEqual([])
  })
})

const ACTIONS: [string, string[]][] = [
  ["shell", ["make test"]],
]

describe.each(ACTIONS)("an ask for %s", (action, resources) => {
  const key = resources.join(" ; ")

  test.each(["allow", "deny"] as const)("goes to the judge, and a %s verdict is applied", async (verdict) => {
    const { run } = await load({ [key]: verdict })
    const result = await run({ action, resources, effect: "ask" })
    expect(result.effect).toBe(verdict)
    expect(seen).toHaveLength(1)
    expect(seen[0]!.request).toMatchObject({ action, resources })
    if (verdict === "deny") {
      expect(result.message).toBe("because deny. Do not reach the same effect another way. If it is essential, stop and tell the user what you need and why.")
    }
  })

  test("allow and deny from your config pass through unjudged", async () => {
    const { run } = await load({ [key]: "allow" })
    expect((await run({ action, resources, effect: "allow" })).effect).toBe("allow")
    expect((await run({ action, resources, effect: "deny" })).effect).toBe("deny")
    expect(seen).toEqual([])
  })

  test("is logged with its action and resources, and extra event fields are harmless", async () => {
    const dir = join(mkdtempSync(join(tmpdir(), "unattended-")), "log")
    const { run } = await load({ [key]: "allow" }, { options: { auditLog: { enabled: true }, dataDir: dir } })
    await run({ action, resources, effect: "ask", metadata: { anything: 1 } })
    expect(readEntries(dir)).toMatchObject([{ by: "judge", action, resources, effect: "allow", judge: "table" }])
  })
})

describe("non-shell requests", () => {
  test("never receive a command line, even when a shell call shares their source id", async () => {
    const { run, toolHooks } = await load({ "https://example.com": "allow" })
    toolHooks["execute.before"]!({ tool: "shell", id: "call-1", input: { command: "curl x" } })
    await run({
      action: "webfetch",
      resources: ["https://example.com"],
      effect: "ask",
      source: { type: "tool", messageID: "m", id: "call-1" },
    })
    expect(seen[0]!.request.line).toBeUndefined()
  })

  test("a run of turned-back requests ends with the agent told to stop, never with a prompt, and an allow starts the run again", async () => {
    const { run } = await load({ a: "deny", b: "deny", ok: "allow" }, { options: { escalateAfter: 2 } })
    const results = []
    for (const resource of ["a", "ok", "a", "b", "a"]) results.push(await run({ action: "shell", resources: [resource], effect: "ask" }))
    expect(results.map((r) => r.effect)).toEqual(["deny", "allow", "deny", "deny", "deny"])
    expect(results.map((r) => r.message?.includes("Stop now"))).toEqual([false, undefined, false, true, true])
  })
})

describe("plugin setup", () => {
  const setup = (options: Record<string, unknown>) => plugin.setup({ options, location: { directory: "/work/app" } } as never)

  test("refuses to load without a provider, or without the options the provider needs, naming them", async () => {
    await expect(setup({})).rejects.toThrow("opencode-unattended: judge.provider is required")
    await expect(setup({ judge: { provider: "openrouter" } })).rejects.toThrow(
      "opencode-unattended: missing required options: judge.model",
    )
    await expect(setup({ judge: { provider: "openai-compatible" } })).rejects.toThrow(
      "opencode-unattended: missing required options: judge.model, judge.baseURL",
    )
  })

  test("refuses an unregistered provider", async () => {
    await expect(setup({ judge: { provider: "nope" } })).rejects.toThrow('Unknown judge.provider "nope"')
  })

  test("warns at startup when openrouter has no API key", async () => {
    const previous = process.env.OPENCODE_UNATTENDED_API_KEY
    delete process.env.OPENCODE_UNATTENDED_API_KEY
    const warnings: string[] = []
    const origWarn = console.warn
    console.warn = (...args: unknown[]) => warnings.push(args.map(String).join(" "))
    try {
      await load({}, { options: { judge: { provider: "openrouter", model: "a/b" } } })
      expect(warnings.some((w) => w.includes("OPENCODE_UNATTENDED_API_KEY is not set"))).toBe(true)
    } finally {
      console.warn = origWarn
      if (previous !== undefined) process.env.OPENCODE_UNATTENDED_API_KEY = previous
    }
  })
})

describe("plugin telemetry", () => {
  const logDir = () => join(mkdtempSync(join(tmpdir(), "unattended-")), "nested")

  test("offers the rule-suggestion tool and skill only while the audit log is on", async () => {
    expect((await load({}, { options: { auditLog: { enabled: true }, dataDir: logDir() } })).registered).toEqual(["unattended_suggest", "suggest-allow-rules"])
    expect((await load({})).registered).toEqual([])
  })

  test("records what the config decided and what the judge decided, tagged with the directory", async () => {
    const dir = logDir()
    const { run } = await load({ ls: "allow" }, { options: { auditLog: { enabled: true }, dataDir: dir } })
    await run({ action: "shell", resources: ["ls"], effect: "ask" })
    await run({ action: "shell", resources: ["pwd"], effect: "allow" })
    await run({ action: "edit", resources: ["a.txt"], effect: "allow" })
    await run({ action: "shell", resources: ["rm"], effect: "deny" })

    const log = readEntries(dir)
    expect(log.map((e) => [e.by, e.action, e.resources, e.effect])).toEqual([
      ["judge", "shell", ["ls"], "allow"],
      ["config", "shell", [], "allow"],
      ["config", "edit", [], "allow"],
      ["config", "shell", ["rm"], "deny"],
    ])
    expect(log.every((e) => e.directory === "/work/app" && e.sessionID === "s")).toBe(true)
    expect(log[0]).toMatchObject({ judge: "table" })
    expect(log[1]).not.toHaveProperty("judge")
  })

  describe("a request your config denies", () => {
    const blocked = (id: string, permission: string, resources: string[]) => ({
      tool: "shell",
      id,
      sessionID: "s",
      status: "error",
      error: { _tag: "Tool.Error", message: "Unable to execute command", error: { _tag: "Permission.BlockedError", permission, resources, rules: [] } },
    })

    test("never reaches the evaluate hook, so it is recorded from the failed call, with what it was for", async () => {
      const dir = logDir()
      const { toolHooks } = await load({}, { options: { auditLog: { enabled: true }, dataDir: dir } })
      toolHooks["execute.after"]!(blocked("c1", "shell", ["git commit -m x"]))
      expect(readEntries(dir)).toMatchObject([{ by: "config", action: "shell", resources: ["git commit -m x"], effect: "deny", sessionID: "s" }])
    })

    test("is not counted again when the plugin denied it itself, but a second permission of the same call is", async () => {
      const dir = logDir()
      const { run, toolHooks } = await load({ x: "deny" }, { options: { auditLog: { enabled: true }, dataDir: dir } })
      await run({ action: "shell", resources: ["x"], effect: "ask", source: { type: "tool", messageID: "m", id: "c2" } })
      toolHooks["execute.after"]!(blocked("c2", "shell", ["x"]))
      toolHooks["execute.after"]!(blocked("c2", "external_directory", ["/etc/*"]))
      expect(readEntries(dir).map((e) => [e.by, e.action, e.effect])).toEqual([
        ["judge", "shell", "deny"],
        ["config", "external_directory", "deny"],
      ])
    })

    test("is counted when it is another request of the same action as one the plugin saw, such as a second directory", async () => {
      const dir = logDir()
      const { run, toolHooks } = await load({ x: "allow" }, { options: { auditLog: { enabled: true }, dataDir: dir } })
      await run({ action: "external_directory", resources: ["/srv/*"], effect: "ask", source: { type: "tool", messageID: "m", id: "c6" } })
      toolHooks["execute.after"]!(blocked("c6", "external_directory", ["/srv/*"]))
      toolHooks["execute.after"]!(blocked("c6", "external_directory", ["/etc/*"]))
      expect(readEntries(dir).map((e) => [e.by, e.resources])).toContainEqual(["config", ["/etc/*"]])
      expect(readEntries(dir).filter((e) => e.by === "config")).toHaveLength(1)
    })

    test("is told apart from any other failure of a call", async () => {
      const dir = logDir()
      const { toolHooks } = await load({}, { options: { auditLog: { enabled: true }, dataDir: dir } })
      toolHooks["execute.after"]!({ tool: "shell", id: "c3", sessionID: "s", status: "completed", result: {} })
      toolHooks["execute.after"]!({ tool: "shell", id: "c4", sessionID: "s", status: "error", error: { _tag: "Tool.Error", message: "exit 2" } })
      toolHooks["execute.after"]!({ tool: "shell", id: "c5", sessionID: "s", status: "error", error: null })
      expect(readEntries(dir)).toEqual([])
    })
  })

  test("removes monthly files older than the retention window when it loads", async () => {
    const dir = logDir()
    await load({}, { options: { auditLog: { enabled: true }, dataDir: dir } })
    writeFileSync(join(dir, "audit-2020-01.jsonl"), "")
    const recent = join(dir, "audit-2999-01.jsonl")
    writeFileSync(recent, "")
    await load({}, { options: { auditLog: { enabled: true }, dataDir: dir } })
    expect(existsSync(join(dir, "audit-2020-01.jsonl"))).toBe(false)
    expect(existsSync(recent)).toBe(true)
  })
})
