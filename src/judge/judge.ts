/** What the judge answers. A request it does not allow is turned back to the agent, so there is no third answer. */
export const VERDICTS = ["allow", "deny"] as const

export type Verdict = (typeof VERDICTS)[number]

export const isVerdict = (value: unknown): value is Verdict =>
  typeof value === "string" && (VERDICTS as readonly string[]).includes(value)

export interface RecentCall {
  tool: string
  input: string
  status: "completed" | "error" | "rejected"
}

export interface JudgeContext {
  recent: readonly RecentCall[]
  messages: readonly string[]
}

/** What a call used, as the server reported it. `cost` is in dollars and only present when the server bills per call. */
export interface Usage {
  promptTokens: number
  completionTokens: number
  reasoningTokens?: number
  cachedTokens?: number
  cacheWriteTokens?: number
  cost?: number
}

export interface Judgement {
  verdict: Verdict
  reason: string
  score?: number
  usage?: Usage
}

/** What a scoring judge has instead of a reason, for the audit log. It is never sent to the agent. */
export const scoreNote = (score: number) => `allow probability ${score.toFixed(2)}`

export interface Request {
  action: string
  resources: readonly string[]
  line?: string
}

export class JudgeNotConfigured extends Error {
  override readonly name = "JudgeNotConfigured"
}

export class JudgeUnavailable extends Error {
  override readonly name = "JudgeUnavailable"
}

export interface Judge {
  readonly id: string
  readonly provider?: string
  /** Optional startup check that returns a warning if reviews are likely to fail (for example, a missing API key). */
  check?(): string | undefined
  decide(request: Request, context: JudgeContext, signal?: AbortSignal): Promise<Judgement>
}

export type JudgeOptions = Record<string, unknown>
export type JudgeFactory = (options: JudgeOptions) => Judge

const registry = new Map<string, JudgeFactory>()

export function registerJudge(name: string, factory: JudgeFactory): void {
  registry.set(name, factory)
}

export function createJudge(name: string, options: JudgeOptions): Judge {
  const factory = registry.get(name)
  if (!factory) {
    throw new Error(`Unknown judge.provider "${name}". Registered: ${[...registry.keys()].join(", ") || "none"}`)
  }
  return factory(options)
}
