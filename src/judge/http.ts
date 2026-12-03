import { JudgeUnavailable } from "./judge.ts"
import { FIRST_WAIT_MS, LONGEST_WAIT_MS, RETRY_FOR_MS } from "./limits.ts"

export function hostOf(baseURL: string): string | undefined {
  try {
    return new URL(baseURL.trim()).host || undefined
  } catch {
    return undefined
  }
}

export const API_KEY_ENV = "OPENCODE_UNATTENDED_API_KEY"

/** Failures worth another try: the service is limited or struggling, not the request being wrong. */
const transient = (status: number) => status === 429 || status >= 500

function retryAfterMs(header: string | null): number | undefined {
  if (!header?.trim()) return undefined
  const seconds = Number(header)
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000)
  const date = Date.parse(header)
  return Number.isNaN(date) ? undefined : Math.max(0, date - Date.now())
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
}

/** The wait before attempt `attempt + 1`, or undefined when there is no time left. It doubles, is cut to what remains, and a server's Retry-After is believed unless it asks for more than remains. */
export function nextWait(attempt: number, remainingMs: number, retryAfterMs?: number): number | undefined {
  if (remainingMs <= 0) return undefined
  if (retryAfterMs !== undefined && retryAfterMs > remainingMs) return undefined
  const wait = retryAfterMs ?? Math.min(FIRST_WAIT_MS * 2 ** attempt, LONGEST_WAIT_MS)
  return Math.min(Math.max(wait, FIRST_WAIT_MS), remainingMs)
}

/** Retries a limited or struggling service until `retryForMs` has passed. The last attempt starts a full timeout before then. Rejects with JudgeUnavailable once the time is spent. */
export async function post(options: PostOptions): Promise<Response> {
  const { signal } = options
  const lastStart = options.now() + (options.retryForMs ?? RETRY_FOR_MS) - options.timeoutMs
  let response: Response
  for (let attempt = 0; ; attempt++) {
    const timeout = AbortSignal.timeout(options.timeoutMs)
    let failure: string
    let retryAfter: number | undefined
    try {
      response = await options.fetch(options.url, {
        method: "POST",
        headers: options.headers,
        body: options.body,
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      })
      if (!transient(response.status)) break
      failure = `judge HTTP ${response.status}`
      retryAfter = retryAfterMs(response.headers.get("retry-after"))
      await response.body?.cancel()
    } catch (error) {
      if (signal?.aborted) throw error
      failure = timeout.aborted ? `judge timed out after ${options.timeoutMs / 1000}s` : `judge unreachable: ${error instanceof Error ? error.message : String(error)}`
    }
    const wait = nextWait(attempt, lastStart - options.now(), retryAfter)
    if (wait === undefined) {
      throw new JudgeUnavailable(retryAfter !== undefined ? `${failure} (retry after ${Math.ceil(retryAfter / 1000)}s)` : failure)
    }
    await options.sleep(wait, signal)
  }
  return response
}
