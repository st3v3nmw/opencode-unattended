import { API_KEY_ENV, apiKeyFrom, hostOf, post, sleep } from "./http.ts"
import type { Judge, Judgement, Usage } from "./judge.ts"
import { ATTEMPT_TIMEOUT_MS } from "./limits.ts"
import { INSTRUCTIONS, requestState } from "./prompt.ts"

/** A request is allowed when the model puts its probability of "allow" at or above this. */
export const ALLOW_AT = 0.5

export const QUESTION = `${INSTRUCTIONS}\n\nShould this request be allowed? Answer yes to allow and no to deny.`

export interface DecisionOptions {
  model: string
  baseURL: string
  timeoutMs: number
  retryForMs?: number
  fetch: typeof fetch
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>
  now: () => number
  env: Record<string, string | undefined>
  /** Fails a review at once when there is no key, instead of sending a request that will be refused. */
  requireKey: boolean
  warn?: (message: string) => void
}

export const endpoint = (baseURL: string) => `${baseURL.trim().replace(/\/+$/, "").replace(/\/decisions$/, "")}/decisions`

const count = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined)

function usageOf(raw: { input_tokens?: unknown; output_tokens?: unknown; cost?: unknown } | undefined): Usage | undefined {
  const promptTokens = count(raw?.input_tokens)
  const completionTokens = count(raw?.output_tokens)
  if (promptTokens === undefined || completionTokens === undefined) return undefined
  const cost = count(raw?.cost)
  return { promptTokens, completionTokens, ...(cost !== undefined ? { cost } : {}) }
}

/** Asks a decision model one yes/no question. It answers with a probability and no text, so a judgement has a score and no reason. */
export function createDecisionJudge(partial: Pick<DecisionOptions, "model" | "baseURL"> & Partial<DecisionOptions>): Judge {
  const options: DecisionOptions = {
    timeoutMs: ATTEMPT_TIMEOUT_MS,
    fetch: globalThis.fetch,
    requireKey: false,
    sleep,
    now: Date.now,
    env: process.env,
    warn: (message) => console.warn(message),
    ...partial,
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
    async decide(request, context, signal): Promise<Judgement> {
      const apiKey = apiKeyFrom(options.env, options.requireKey, options.baseURL)
      const body = (await post({
        url: endpoint(options.baseURL),
        headers: { "content-type": "application/json", ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
        body: JSON.stringify({
          model: options.model,
          state: requestState(request, context),
          questions: { allow: { type: "noul", instructions: QUESTION } },
        }),
        timeoutMs: options.timeoutMs,
        retryForMs: options.retryForMs,
        signal,
        fetch: options.fetch,
        sleep: options.sleep,
        now: options.now,
        warn: options.warn,
      })) as { answers?: { allow?: { noul?: unknown } }; usage?: Parameters<typeof usageOf>[0] }
      const score = body.answers?.allow?.noul
      if (typeof score !== "number" || !(score >= 0 && score <= 1)) throw new Error("judge returned no probability for allow")
      const usage = usageOf(body.usage)
      return { verdict: score >= ALLOW_AT ? "allow" : "deny", reason: "", score, ...(usage ? { usage } : {}) }
    },
  }
}
