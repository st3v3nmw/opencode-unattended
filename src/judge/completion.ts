import { parseDuration } from "../duration.ts"
import { API_KEY_ENV, apiKeyFrom, hostOf, post, sleep } from "./http.ts"
import {
  type Judge,
  type JudgeOptions,
  type Judgement,
  type Usage,
} from "./judge.ts"
import { ATTEMPT_TIMEOUT_MS, DEFAULT_MAX_TOKENS } from "./limits.ts"
import { SYSTEM_PROMPT, renderRequest } from "./prompt.ts"
import { VERDICTS, isVerdict } from "./judge.ts"

export const DEFAULT_CACHE_TTL = "1h"

export interface PromptCache {
  enabled: boolean
  ttl: string
}

export interface CompletionOptions {
  model: string
  baseURL: string
  timeoutMs: number
  retryForMs?: number
  maxTokens: number
  /** Marks the system prompt cacheable and pins routing so a provider can reuse it between calls. */
  promptCache: PromptCache
  fetch: typeof fetch
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>
  now: () => number
  env: Record<string, string | undefined>
  /** Fails a review at once when there is no key, instead of sending a request that will be refused. */
  requireKey: boolean
  warn?: (message: string) => void
}

const CONFIG_KEYS = ["model", "baseURL"] as const
type ConfigKey = (typeof CONFIG_KEYS)[number]
type JudgeConfig = Pick<CompletionOptions, ConfigKey> & Partial<Pick<CompletionOptions, "promptCache" | "retryForMs">>

/** One id for every call, so OpenRouter keeps routing them to the provider whose cache is warm. */
export const CACHE_SESSION_ID = "opencode-unattended"


export const RESPONSE_FORMAT = {
  type: "json_schema",
  json_schema: {
    name: "decision",
    strict: true,
    schema: {
      type: "object",
      properties: { decision: { type: "string", enum: [...VERDICTS] }, reason: { type: "string" } },
      required: ["decision", "reason"],
      additionalProperties: false,
    },
  },
} as const

export function parseJudgement(content: unknown): Judgement {
  if (typeof content !== "string") throw new Error("judge response has no text content")
  const text = content.trim().replace(/^```(?:json)?\s*|\s*```$/g, "")
  const parsed = JSON.parse(text) as { decision?: unknown; reason?: unknown } | null
  // A model that still answers `ask` is holding the request back, which is a deny.
  const decision = parsed?.decision === "ask" ? "deny" : parsed?.decision
  if (!isVerdict(decision)) throw new Error(`judge returned unknown decision: ${JSON.stringify(decision)}`)
  const reason = typeof parsed?.reason === "string" ? parsed.reason.replace(/\s+/g, " ").trim() : ""
  return { verdict: decision, reason }
}

const count = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined)

interface RawUsage {
  prompt_tokens?: unknown
  completion_tokens?: unknown
  cost?: unknown
  completion_tokens_details?: { reasoning_tokens?: unknown }
  prompt_tokens_details?: { cached_tokens?: unknown; cache_write_tokens?: unknown }
}

function usageOf(raw: RawUsage | undefined): Usage | undefined {
  const promptTokens = count(raw?.prompt_tokens)
  const completionTokens = count(raw?.completion_tokens)
  if (promptTokens === undefined || completionTokens === undefined) return undefined
  const optional = {
    reasoningTokens: count(raw?.completion_tokens_details?.reasoning_tokens),
    cachedTokens: count(raw?.prompt_tokens_details?.cached_tokens),
    cacheWriteTokens: count(raw?.prompt_tokens_details?.cache_write_tokens),
    cost: count(raw?.cost),
  }
  return {
    promptTokens,
    completionTokens,
    ...Object.fromEntries(Object.entries(optional).filter(([, value]) => value !== undefined)),
  }
}

export const endpoint = (baseURL: string) =>
  `${baseURL.trim().replace(/\/+$/, "").replace(/\/chat\/completions$/, "")}/chat/completions`

const JUDGE_KNOWN = ["model", "baseURL", "promptCache", "retryFor"] as const
const JUDGE_ALL = ["provider", "model", "baseURL", "modality", "promptCache", "stopAfter", "retryFor"] as const
const JUDGE_LEGACY = ["timeout", "timeoutMs"] as const
const CACHE_KNOWN = ["enabled", "ttl"] as const

function promptCacheConfig(value: unknown): PromptCache {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`judge.promptCache must be an object such as { "ttl": "${DEFAULT_CACHE_TTL}" }`)
  }
  const unknown = Object.keys(value).find((key) => !(CACHE_KNOWN as readonly string[]).includes(key))
  if (unknown !== undefined) throw new Error(`judge.promptCache.${unknown} is not an option. The options are ${CACHE_KNOWN.join(", ")}`)
  const { enabled = true, ttl = DEFAULT_CACHE_TTL } = value as Record<string, unknown>
  if (typeof enabled !== "boolean") throw new Error("judge.promptCache.enabled must be true or false")
  if (typeof ttl !== "string" || !parseDuration(ttl)) throw new Error('judge.promptCache.ttl must be a duration like "5m" or "1h"')
  return { enabled, ttl: ttl.trim() }
}

function retryForConfig(value: unknown): number {
  const ms = typeof value === "string" ? parseDuration(value) : undefined
  if (ms === undefined) throw new Error('judge.retryFor must be a duration like "5m", "30s" or "0s"')
  return ms
}

/** Validates the `judge` options: `model` and `baseURL` are required. The key is always read from OPENCODE_UNATTENDED_API_KEY. */
export function judgeConfig(options: JudgeOptions): JudgeConfig {
  const unknown = Object.keys(options).find(
    (key) => !(JUDGE_KNOWN as readonly string[]).includes(key) && !(JUDGE_LEGACY as readonly string[]).includes(key),
  )
  if (unknown !== undefined) throw new Error(`judge.${unknown} is not an option. The options are ${JUDGE_ALL.join(", ")}`)

  const missing = CONFIG_KEYS.filter((key) => options[key] === undefined)
  if (missing.length > 0) throw new Error(`missing required options: ${missing.map((key) => `judge.${key}`).join(", ")}`)

  const config = {} as JudgeConfig
  for (const key of CONFIG_KEYS) {
    const value = options[key]
    if (typeof value !== "string" || !value.trim()) throw new Error(`judge.${key} must be a non-empty string`)
    config[key] = value.trim()
  }
  try {
    if (!/^https?:$/.test(new URL(config.baseURL).protocol)) throw new Error()
  } catch {
    throw new Error(`judge.baseURL must be an http or https URL such as "http://localhost:11434/v1", not "${config.baseURL}"`)
  }
  if (options.promptCache !== undefined) config.promptCache = promptCacheConfig(options.promptCache)
  if (options.retryFor !== undefined) config.retryForMs = retryForConfig(options.retryFor)
  return config
}

export function createCompletionJudge(partial: Pick<CompletionOptions, ConfigKey> & Partial<CompletionOptions>): Judge {
  const env = partial.env ?? process.env
  const options: CompletionOptions = {
    timeoutMs: ATTEMPT_TIMEOUT_MS,
    maxTokens: DEFAULT_MAX_TOKENS,
    promptCache: { enabled: false, ttl: DEFAULT_CACHE_TTL },
    fetch: globalThis.fetch,
    requireKey: false,
    sleep,
    now: Date.now,
    warn: (message) => console.warn(message),
    ...partial,
    env,
  }

  return {
    id: options.model,
    provider: hostOf(options.baseURL),
    check() {
      if (options.requireKey && !options.env[API_KEY_ENV]?.trim()) {
        return `${API_KEY_ENV} is not set, and ${hostOf(options.baseURL) ?? "the judge"} needs an API key; reviews will fail until it is set`
      }
      return undefined
    },
    async decide(request, context, signal) {
      const apiKey = apiKeyFrom(options.env, options.requireKey, options.baseURL)

      const { enabled: cached, ttl } = options.promptCache
      const payload = JSON.stringify({
        model: options.model,
        max_tokens: options.maxTokens,
        response_format: RESPONSE_FORMAT,
        ...(cached ? { session_id: CACHE_SESSION_ID } : {}),
        messages: [
          {
            role: "system",
            content: cached
              ? [{ type: "text", text: SYSTEM_PROMPT, cache_control: { type: "ephemeral", ttl } }]
              : SYSTEM_PROMPT,
          },
          { role: "user", content: renderRequest(request, context) },
        ],
      })
      const body = (await post({
        url: endpoint(options.baseURL),
        headers: { "content-type": "application/json", ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
        body: payload,
        timeoutMs: options.timeoutMs,
        retryForMs: options.retryForMs,
        signal,
        fetch: options.fetch,
        sleep: options.sleep,
        now: options.now,
        warn: options.warn,
      })) as {
        choices?: { finish_reason?: unknown; message?: { content?: unknown; refusal?: unknown } }[]
        usage?: RawUsage
      }
      const choice = body.choices?.[0]
      const message = choice?.message
      if (typeof message?.refusal === "string" && message.refusal) {
        throw new Error(`judge refused: ${message.refusal.slice(0, 120)}`)
      }
      let judgement: Judgement
      try {
        judgement = parseJudgement(message?.content)
      } catch (error) {
        if (choice?.finish_reason === "length") throw new Error(`judge ran out of tokens (max_tokens ${options.maxTokens}) before answering`)
        throw error
      }
      const usage = usageOf(body.usage)
      return usage ? { ...judgement, usage } : judgement
    },
  }
}
