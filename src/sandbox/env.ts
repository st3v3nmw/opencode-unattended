export type Why = "judge" | "default" | "name" | "value" | "config"

export interface Dropped {
  name: string
  why: Why
}

/** The reviewer's key. Nothing rescues it. */
export const JUDGE_KEY = "OPENCODE_UNATTENDED_API_KEY"

/** Gone unless the config keeps them with `!NAME`. They hand a command your keys without being named like one. */
const DEFAULT_DROPPED = ["SSH_AUTH_SOCK", "SECURITYSESSIONID"]

/** AUTHOR is not a credential, and git reads GIT_AUTHOR_NAME. A bare KEY would take KEYBOARD_LAYOUT too, so it must be API_KEY or PRIVATE_KEY. */
const CREDENTIAL_NAME = /TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|PRIVATE_?KEY|CREDENTIAL|AUTH(?!OR)/i

const KEY_SHAPES: readonly RegExp[] = [
  /(^|[^A-Za-z0-9])sk-[A-Za-z0-9_-]{16,}/,
  /(^|[^A-Za-z0-9])(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}/,
  /(^|[^A-Za-z0-9])github_pat_[A-Za-z0-9_]{20,}/,
  /(^|[^A-Za-z0-9])glpat-[A-Za-z0-9_-]{20,}/,
  /(^|[^A-Za-z0-9])xox[abprs]-[A-Za-z0-9-]{10,}/,
  /(^|[^A-Za-z0-9])(AKIA|ASIA)[A-Z0-9]{16}([^A-Za-z0-9]|$)/,
  /(^|[^A-Za-z0-9])AIza[A-Za-z0-9_-]{35}/,
  /(^|[^A-Za-z0-9])npm_[A-Za-z0-9]{36}/,
  /(^|[^A-Za-z0-9])hf_[A-Za-z0-9]{30,}/,
  /(^|[^A-Za-z0-9])pypi-[A-Za-z0-9_-]{50,}/,
  /eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:[^/\s@]+@/i,
]

export const looksLikeKey = (value: string) => KEY_SHAPES.some((shape) => shape.test(value))

const VALID_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/

/** A name, or a pattern with `*`. */
const nameMatcher = (pattern: string): RegExp => new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`)

/** `sandbox.env` entry shape: a name or pattern, kept when it starts with `!`. */
export const ENTRY = /^!?[A-Za-z0-9_*]+$/

/**
 * The variables a command is not given, and why. Values are read to look for keys, never returned.
 * An entry of `sandbox.env` drops a name or pattern, and `!NAME` keeps one that a default or a pattern would drop.
 */
export function scrub(env: Readonly<Record<string, string | undefined>>, config: readonly string[] = []): Dropped[] {
  const drop = config.filter((entry) => !entry.startsWith("!")).map(nameMatcher)
  const keep = config.filter((entry) => entry.startsWith("!")).map((entry) => nameMatcher(entry.slice(1)))
  const dropped: Dropped[] = []
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined || !VALID_NAME.test(name)) continue
    const why: Why | undefined =
      name === JUDGE_KEY
        ? "judge"
        : keep.some((match) => match.test(name))
          ? undefined
          : DEFAULT_DROPPED.includes(name)
            ? "default"
            : drop.some((match) => match.test(name))
              ? "config"
              : CREDENTIAL_NAME.test(name)
                ? "name"
                : looksLikeKey(value)
                  ? "value"
                  : undefined
    if (why) dropped.push({ name, why })
  }
  return dropped.sort((a, b) => a.name.localeCompare(b.name))
}
