import { DEFAULT_DATA_DIR } from "./audit/audit.ts"
import type { JudgeOptions } from "./judge/judge.ts"
import { LEVELS, type Files } from "./sandbox/policy.ts"
import { ENTRY } from "./sandbox/env.ts"
import { NETWORKS, parseAllowRule, type Network } from "./sandbox/network.ts"
import { dirs, expandPath, unknownVariables } from "./sandbox/paths.ts"

export interface Settings {
  provider: string
  /** Everything under `judge` except `provider` and `stopAfter`; the selected provider validates it. */
  judge: JudgeOptions
  stopAfter: number
  dataDir: string
  auditLog: { enabled: boolean }
  sandbox: {
    enabled: boolean
    filesystem: Files
    /** Names or patterns of variables commands do not inherit, and `!NAME` for ones kept despite the defaults. */
    env: string[]
    network: Network
  }
  projects: Record<string, { filesystem: Files; env: string[]; network?: Network }>
}

type Raw = Readonly<Record<string, unknown>>

const isRecord = (value: unknown): value is Raw =>
  typeof value === "object" && value !== null && !Array.isArray(value)

function integer(value: unknown, name: string, fallback: number, min: number): number {
  if (value === undefined) return fallback
  if (typeof value !== "number" || !Number.isInteger(value) || value < min) {
    throw new Error(`${name} must be an integer of at least ${min}`)
  }
  return value
}

function flag(value: unknown, name: string): boolean {
  if (value !== undefined && typeof value !== "boolean") throw new Error(`${name} must be true or false`)
  return value ?? false
}

/** Refuses keys the plugin does not know, because in a policy a misspelled one that is ignored protects nothing. `legacy` keys are accepted without advertising them. */
function only(value: Raw, name: string, known: readonly string[], hints: Readonly<Record<string, string>> = {}, legacy: readonly string[] = []) {
  const unknown = Object.keys(value).find((key) => !known.includes(key) && !legacy.includes(key))
  if (unknown !== undefined) throw new Error(`${name}.${unknown} is not an option${hints[unknown] ? ` (${hints[unknown]})` : ""}. The options are ${known.join(", ")}`)
}

const RENAMED = { files: "files is now filesystem, a map from a path to deny, read-only or read-write" }

function filesystem(value: unknown, name: string): Files {
  if (value === undefined) return {}
  if (!isRecord(value)) throw new Error(`${name} must be an object from a path to ${LEVELS.join(", ")}`)
  for (const [path, level] of Object.entries(value)) {
    if (!path.trim()) throw new Error(`${name} has an empty path`)
    const unknown = unknownVariables(path)
    if (unknown.length) throw new Error(`${name}: unknown variable \${${unknown[0]}} in "${path}"`)
    if (path.split("/").some((segment) => segment.includes("**") && segment !== "**")) throw new Error(`${name}: "${path}" uses ** inside a name, and ** must be a whole segment, as in "${"${project}"}/**/.env"`)
    if (!LEVELS.includes(level as never)) throw new Error(`${name}["${path}"] must be one of ${LEVELS.join(", ")}`)
  }
  return value as Files
}

function parseSandbox(raw: unknown): Settings["sandbox"] {
  if (raw !== undefined && !isRecord(raw)) throw new Error('sandbox must be an object such as { "enabled": true }')
  const value = raw ?? {}
  only(value, "sandbox", ["enabled", "filesystem", "env", "network"], {
    ...RENAMED,
    required: "there is no such option, because a sandbox that can't start now always stops the session and says why",
  })
  return {
    enabled: flag(value.enabled, "sandbox.enabled"),
    filesystem: filesystem(value.filesystem, "sandbox.filesystem"),
    env: envEntries(value.env),
    network: network(value.network),
  }
}

function network(value: unknown, name = "sandbox.network"): Network {
  if (value === undefined) return "allow"
  if (typeof value === "string") {
    if (!NETWORKS.includes(value as (typeof NETWORKS)[number])) {
      throw new Error(`${name} must be one of ${NETWORKS.join(", ")}, or an object such as { "allow": ["proxy.golang.org"] }`)
    }
    return value as Network
  }
  if (!isRecord(value)) {
    throw new Error(`${name} must be one of ${NETWORKS.join(", ")}, or an object such as { "allow": ["proxy.golang.org"] }`)
  }
  only(value, name, ["allow", "webfetch", "websearch"])
  if (!Array.isArray(value.allow)) {
    throw new Error(`${name}.allow must be a list of hostnames such as ["proxy.golang.org", "*.github.com"]`)
  }
  const allow: string[] = []
  for (const entry of value.allow) {
    if (typeof entry !== "string") throw new Error(`${name}.allow entries must be strings`)
    const rule = parseAllowRule(entry)
    allow.push(rule.raw)
  }
  const webfetch = value.webfetch !== undefined ? flag(value.webfetch, `${name}.webfetch`) : undefined
  const websearch = value.websearch !== undefined ? flag(value.websearch, `${name}.websearch`) : undefined
  return { allow, ...(webfetch !== undefined ? { webfetch } : {}), ...(websearch !== undefined ? { websearch } : {}) }
}

function envEntries(value: unknown, name = "sandbox.env"): string[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) throw new Error(`${name} must be a list of names, such as ["AWS_*", "!SSH_AUTH_SOCK"]`)
  for (const entry of value) {
    if (typeof entry !== "string" || !ENTRY.test(entry)) throw new Error(`${name} has "${String(entry)}", which must be a name or a pattern with *, with ! in front to keep it`)
  }
  return value as string[]
}

function parseProjects(raw: unknown): Settings["projects"] {
  if (raw === undefined) return {}
  if (!isRecord(raw)) throw new Error("projects must be an object from a directory to its overrides")
  const projects: Settings["projects"] = {}
  for (const [directory, entry] of Object.entries(raw)) {
    const name = `projects["${directory}"]`
    if (!isRecord(entry)) throw new Error(`${name} must be an object such as { "sandbox": { "filesystem": {} } }`)
    only(entry, name, ["sandbox"])
    const unknown = unknownVariables(directory)
    if (unknown.length) throw new Error(`${name}: unknown variable \${${unknown[0]}}`)
    if (/[*?]/.test(directory)) throw new Error(`${name} names a directory, so it cannot hold * or ?`)
    if (directory.includes("${project}")) throw new Error(`${name} cannot use \${project}, which is what picks the project`)
    if (entry.sandbox !== undefined && !isRecord(entry.sandbox)) throw new Error(`${name}.sandbox must be an object with filesystem`)
    only(entry.sandbox ?? {}, `${name}.sandbox`, ["filesystem", "env", "network"], RENAMED)
    const sandbox = entry.sandbox as Raw | undefined
    const net = sandbox?.network !== undefined ? network(sandbox.network, `${name}.sandbox.network`) : undefined
    projects[directory] = {
      filesystem: filesystem(sandbox?.filesystem, `${name}.sandbox.filesystem`),
      env: envEntries(sandbox?.env, `${name}.sandbox.env`),
      ...(net !== undefined ? { network: net } : {}),
    }
  }
  return projects
}

/** `directory` is where a relative `dataDir` is taken from: the project OpenCode was started in. */
export function parseOptions(raw: Raw, directory = process.cwd()): Settings {
  only(raw, "options", ["judge", "dataDir", "auditLog", "sandbox", "projects"], {}, ["escalateAfter", "auditDir", "context"])
  if (raw.judge !== undefined && !isRecord(raw.judge)) {
    throw new Error(`judge must be an object with provider and model, not ${typeof raw.judge}`)
  }
  const { provider: named, apiStyle, stopAfter, escalateAfter, ...judge } = raw.judge ?? {}
  // TODO: remove apiStyle, which provider replaces. "openai" was the one style, now called openai-compatible.
  const provider = named ?? (apiStyle === "openai" ? "openai-compatible" : apiStyle)
  if (provider === undefined) {
    throw new Error('judge.provider is required, for example "openrouter", or "openai-compatible" with a judge.baseURL')
  }
  if (typeof provider !== "string" || !provider) throw new Error("judge.provider must be a non-empty string")

  if (raw.auditLog !== undefined && !isRecord(raw.auditLog)) {
    throw new Error('auditLog must be an object such as { "enabled": false }')
  }
  if (raw.auditLog !== undefined) only(raw.auditLog, "auditLog", ["enabled"])
  const { enabled } = raw.auditLog ?? {}
  if (enabled !== undefined && typeof enabled !== "boolean") throw new Error("auditLog.enabled must be true or false")

  // TODO: remove auditDir, which dataDir and auditLog.enabled replace.
  const { auditDir } = raw
  if (auditDir !== undefined && auditDir !== false && (typeof auditDir !== "string" || !auditDir.trim())) {
    throw new Error("auditDir must be a directory path or false")
  }
  const chosen = raw.dataDir ?? (typeof auditDir === "string" ? auditDir : DEFAULT_DATA_DIR)
  if (typeof chosen !== "string" || !chosen.trim()) throw new Error("dataDir must be a directory path")
  if (chosen.includes("${project}")) throw new Error("dataDir cannot use ${project}, because it does not depend on the project")
  if (chosen.includes("${plugin}")) throw new Error("dataDir cannot use ${plugin}, because it is what names that directory")
  const dataDir = expandPath(chosen, dirs(directory))

  return {
    provider,
    judge,
    // TODO: remove escalateAfter, the old name of stopAfter, and its top-level form.
    stopAfter: integer(stopAfter ?? escalateAfter ?? raw.escalateAfter, "judge.stopAfter", 5, 1),
    dataDir,
    auditLog: { enabled: enabled ?? auditDir !== false },
    sandbox: parseSandbox(raw.sandbox),
    projects: parseProjects(raw.projects),
  }
}
