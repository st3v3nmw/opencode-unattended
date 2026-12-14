import type { ApproverEntry, Effect, Reason } from "./audit/audit.ts"
import { JudgeNotConfigured, JudgeUnavailable, scoreNote, type Judge, type JudgeContext, type Judgement, type Request } from "./judge/judge.ts"
import { MAX_TOOL_CALL_CHARS, MAX_TRACKED, SNIPPET_CHARS } from "./judge/limits.ts"

/** Every request is allowed or denied. A denial always carries a message, because the agent is the only one to read it. */
export interface Review {
  decision: "allow" | "deny"
  message?: string
}

export interface ApproverOptions {
  judge: Judge
  audit?: (entry: ApproverEntry) => void
  stopAfter?: number
  now?: () => number
}

/** What the judge is given, and what the approver needs to tell one user turn from the next. */
export interface ReviewContext extends Partial<JudgeContext> {
  /** How many messages the user has sent. Two identical replies are still two turns. */
  turn?: number
  /** The session could not be read, so nothing is known about the turn. The last one stands. */
  unread?: boolean
}

export const TOO_LONG = "Split the work into smaller steps, or write the code to a file in pieces and run that."

/** A request whose resources are empty or all `*` tells the judge nothing, so there is nothing to judge. */
const hasDetail = (resources: readonly string[]) => resources.some((r) => r.trim() !== "" && r.trim() !== "*")

interface Refusal {
  message: string
  /** A short reason for the user, if they end up seeing a request that was turned back. */
  why: string
}

interface Cached extends Refusal {
  /** The last user message when the judge answered. A new message may now cover what was refused. */
  basis: string
}

interface Session {
  consecutiveDenies: number
  basis?: string
  turnedBack: Map<string, Cached>
}

const sentence = (text: string) => {
  const trimmed = text.replace(/[\s:;,]+$/, "")
  return /([.!?]|…)$/.test(trimmed) ? trimmed : `${trimmed}.`
}

const refusalFor = (why: string): Refusal => ({
  why,
  message: `${why ? sentence(why) : "This is not something to do unattended."} Do not reach the same effect another way. If it is essential, stop and tell the user what you need and why.`,
})

const STOP = "Stop now. Tell the user in chat what you are trying to do and why, and wait for their reply."

const unreviewable = (noun: string) =>
  `opencode-unattended cannot review this ${noun} because it says nothing about what it does. The user has to allow it in their permission rules. Carry on with other work, or stop and tell them.`

/** The agent did nothing wrong, so this is not a refusal, and it is told so. */
const failed = (noun: string, reason: string, retry: boolean) =>
  `This ${noun} was not reviewed, because the reviewer failed: ${reason}. It is not a refusal. ${
    retry ? "Try it again later." : "Trying it again will not help until the user fixes this."
  } Carry on with work that needs no review, or stop and tell the user.`

/** A judge that isn't allowing something turns it back with a reason. Nothing is ever asked of the user: after repeated turn-backs, or when the judge can't be reached, the agent is told to carry on elsewhere or stop and say so in chat. */
export function createApprover({ judge, audit, stopAfter = 5, now = Date.now }: ApproverOptions) {
  const sessions = new Map<string, Session>()

  const keyOf = (request: Request) => JSON.stringify([request.action, request.resources, request.line ?? null])

  /** The least recently used session is forgotten first, so a server that spawns many subagent sessions does not hold them all. */
  const sessionOf = (sessionID: string) => {
    let session = sessions.get(sessionID)
    if (session) sessions.delete(sessionID)
    else session = { consecutiveDenies: 0, turnedBack: new Map() }
    sessions.set(sessionID, session)
    if (sessions.size > MAX_TRACKED) sessions.delete(sessions.keys().next().value!)
    return session
  }

  return {
    async review(sessionID: string, request: Request, { messages = [], recent = [], turn, unread = false }: ReviewContext = {}, signal?: AbortSignal): Promise<Review> {
      const noun = request.action === "shell" ? "command" : "request"
      const write = (effect: Effect, extra: Partial<ApproverEntry>) =>
        audit?.({
          time: now(),
          sessionID,
          action: request.action,
          resources: request.resources,
          effect,
          by: "judge",
          ...extra,
        })
      const plugin = (reason: Reason, extra: Partial<ApproverEntry> = {}) => write("deny", { by: "plugin", reason, ...extra })

      if (!hasDetail(request.resources)) {
        plugin("unparsed")
        return { decision: "deny", message: unreviewable(noun) }
      }

      const session = sessionOf(sessionID)
      const basis = unread ? (session.basis ?? "") : `${turn ?? ""}:${messages.at(-1) ?? ""}`
      if (session.basis !== basis) {
        session.basis = basis
        session.consecutiveDenies = 0
      }

      /** Hands a refusal back to the agent, telling it to stop and ask after `stopAfter` in a row. `info` goes in whichever entry is written. */
      const turnBack = (refusal: Refusal, info: Partial<ApproverEntry>, entry: Partial<ApproverEntry>): Review => {
        session.consecutiveDenies++
        if (session.consecutiveDenies >= stopAfter) {
          plugin("deny_limit", { ...info, ...(refusal.why ? { why: refusal.why } : {}) })
          return { decision: "deny", message: `${refusal.why ? sentence(refusal.why) : "This is not something to do unattended."} ${STOP}` }
        }
        write("deny", { ...info, ...entry })
        return { decision: "deny", message: refusal.message }
      }
      const entryFor = ({ why }: { why: string }): Partial<ApproverEntry> => (why ? { why } : {})

      const text = request.line ?? request.resources.join(" ; ")
      if (text.length > MAX_TOOL_CALL_CHARS) {
        return turnBack({ message: TOO_LONG, why: "It was too long to review." }, {}, { by: "plugin", reason: "too_long" })
      }

      const key = keyOf(request)
      const earlier = session.turnedBack.get(key)
      if (earlier && earlier.basis === basis) return turnBack(earlier, {}, { by: "plugin", reason: "cached", ...entryFor(earlier) })
      session.turnedBack.delete(key)

      const started = now()
      const consulted = { judge: judge.id, ...(judge.provider ? { provider: judge.provider } : {}) }
      let judgement: Judgement
      try {
        judgement = await judge.decide(request, { recent, messages }, signal)
      } catch (error) {
        const reason = (error instanceof Error ? error.message : String(error)).slice(0, SNIPPET_CHARS)
        if (error instanceof JudgeNotConfigured) {
          plugin("unconfigured")
          return { decision: "deny", message: failed(noun, reason, false) }
        }
        const unavailable = error instanceof JudgeUnavailable
        plugin(unavailable ? "unavailable" : "error", { ...consulted, latency: now() - started, error: reason })
        return { decision: "deny", message: failed(noun, reason, unavailable) }
      }
      const note = judgement.reason || (judgement.score !== undefined ? scoreNote(judgement.score) : "")
      const info = { ...consulted, latency: now() - started, ...entryFor({ why: note }) }

      if (judgement.verdict === "allow") {
        session.consecutiveDenies = 0
        write("allow", info)
        return { decision: "allow" }
      }

      const refusal = refusalFor(judgement.reason)
      const review = turnBack(refusal, info, entryFor(refusal))
      session.turnedBack.set(key, { ...refusal, basis })
      if (session.turnedBack.size > MAX_TRACKED) session.turnedBack.delete(session.turnedBack.keys().next().value!)
      return review
    },
  }
}
