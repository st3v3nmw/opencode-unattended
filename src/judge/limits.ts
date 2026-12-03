/** What the judge is shown. The request being judged is never truncated, because the judge decides on exactly what it sees. */
export const MAX_TOOL_CALL_CHARS = 8_000
export const USER_MESSAGES = 5
export const USER_MESSAGE_CHARS = 2_000
export const RECENT_TOOL_CALLS = 10
export const RECENT_TOOL_CALL_CHARS = 8_000

/** The answer is short, but a reasoning model spends tokens thinking first, and a cut-off answer is no answer. */
export const DEFAULT_MAX_TOKENS = 4096

export const SNIPPET_CHARS = 200

/** How many call ids, cached refusals and the like are remembered before the oldest are forgotten. */
export const MAX_TRACKED = 100

export const ATTEMPT_TIMEOUT_MS = 60_000

/** How long a review may take in all, attempts and waits included. After that it is turned back to the agent. */
export const RETRY_FOR_MS = 30 * 60_000

/** The wait after the first failed attempt. Each later wait doubles, up to the longest. */
export const FIRST_WAIT_MS = 15_000
export const LONGEST_WAIT_MS = 5 * 60_000
