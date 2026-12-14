import { JudgeNotConfigured, JudgeUnavailable } from "./judge.ts"
import { FIRST_WAIT_MS, LONGEST_WAIT_MS, RETRY_FOR_MS } from "./limits.ts"

export function hostOf(baseURL: string): string | undefined {
  try {
    return new URL(baseURL.trim()).host || undefined
  } catch {
    return undefined
  }
}

export const API_KEY_ENV = "OPENCODE_UNATTENDED_API_KEY"

/** The key from the environment. A server on this machine may need none, but a hosted provider answers 401 without one, and that is better said at once. */
export function apiKeyFrom(env: Record<string, string | undefined>, required: boolean, baseURL: string): string | undefined {
  const key = env[API_KEY_ENV]?.trim()
  if (required && !key) throw new JudgeNotConfigured(`${API_KEY_ENV} is not set, and ${hostOf(baseURL) ?? "the judge"} needs an API key`)
  return key || undefined
}

/** What to tell the user at startup when the judge needs a key and none is set. */
export function missingKey(env: Record<string, string | undefined>, required: boolean, baseURL: string): string | undefined {
  if (!required || env[API_KEY_ENV]?.trim()) return undefined
  return `${API_KEY_ENV} is not set, and ${hostOf(baseURL) ?? "the judge"} needs an API key; reviews will fail until it is set`
}

/** Failures worth another try: the service is limited or struggling, not the request being wrong. */
const transient = (status: number) => status === 429 || status >= 500

function retryAfterMs(header: string | null, now: number): number | undefined {
  if (!header?.trim()) return undefined
  const seconds = Number(header)
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000)
  const date = Date.parse(header)
  return Number.isNaN(date) ? undefined : Math.max(0, date - now)
}

export const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason)
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal!.reason)
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    signal?.addEventListener("abort", onAbort, { once: true })
  })

export interface PostOptions {
  url: string
  headers: Record<string, string>
  body: string
  timeoutMs: number
  retryForMs?: number
  signal?: AbortSignal
  fetch: typeof fetch
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>
  now: () => number
  warn?: (message: string) => void
}

/** The wait before attempt `attempt + 1`, or undefined when there is no time left. It doubles, is cut to what remains, and a server's Retry-After is believed unless it asks for more than remains. */
export function nextWait(attempt: number, remainingMs: number, retryAfterMs?: number): number | undefined {
  if (remainingMs <= 0) return undefined
  if (retryAfterMs !== undefined && retryAfterMs > remainingMs) return undefined
  const wait = retryAfterMs ?? Math.min(FIRST_WAIT_MS * 2 ** attempt, LONGEST_WAIT_MS)
  return Math.min(Math.max(wait, FIRST_WAIT_MS), remainingMs)
}

const lastWarned = new WeakMap<object, number>()

/** Reviews that run side by side meet one outage together, so the warning is given once per retry window, not once per review. */
function recentlyWarned(warn: object, now: number, windowMs: number): boolean {
  const before = lastWarned.get(warn)
  if (before !== undefined && now - before < windowMs) return true
  lastWarned.set(warn, now)
  return false
}

/** Retries a limited or struggling service until `retryForMs` has passed, and returns the JSON of the first good reply. The last attempt starts a full timeout before then. Reading the reply is part of the attempt, so a connection that drops halfway is tried again. Rejects with JudgeUnavailable once the time is spent, and with a plain error for a reply that is no use however often it is asked for. */
export async function post(options: PostOptions): Promise<unknown> {
  const { signal } = options
  const retryForMs = options.retryForMs ?? RETRY_FOR_MS
  const lastStart = options.now() + retryForMs - options.timeoutMs
  for (let attempt = 0; ; attempt++) {
    const timeout = AbortSignal.timeout(options.timeoutMs)
    let failure: string
    let retryAfter: number | undefined
    try {
      const response = await options.fetch(options.url, {
        method: "POST",
        headers: options.headers,
        body: options.body,
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      })
      if (transient(response.status)) {
        failure = `judge HTTP ${response.status}`
        retryAfter = retryAfterMs(response.headers.get("retry-after"), options.now())
        await response.body?.cancel()
      } else if (!response.ok) {
        await response.body?.cancel().catch(() => {})
        throw new Refused(`judge HTTP ${response.status}`)
      } else {
        const text = await response.text()
        try {
          return JSON.parse(text)
        } catch {
          throw new Refused("judge replied with something that is not JSON")
        }
      }
    } catch (error) {
      if (error instanceof Refused) throw error
      if (signal?.aborted) throw error
      failure = timeout.aborted ? `judge timed out after ${options.timeoutMs / 1000}s` : `judge unreachable: ${error instanceof Error ? error.message : String(error)}`
    }
    const wait = nextWait(attempt, lastStart - options.now(), retryAfter)
    if (wait === undefined) {
      throw new JudgeUnavailable(retryAfter !== undefined ? `${failure} (retry after ${Math.ceil(retryAfter / 1000)}s)` : failure)
    }
    if (attempt === 0 && options.warn && !recentlyWarned(options.warn, options.now(), retryForMs)) {
      const seconds = Math.round(retryForMs / 1000)
      const budget = seconds >= 60 && seconds % 60 === 0 ? `${seconds / 60}m` : `${seconds}s`
      options.warn(`opencode-unattended: ${failure}; retrying for up to ${budget} (next try in ${Math.ceil(wait / 1000)}s)`)
    }
    await options.sleep(wait, signal)
  }
}

/** A failure that asking again would not change. */
class Refused extends Error {}
