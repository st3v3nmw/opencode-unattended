import { lstatSync, readdirSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { isAbsolute, join, resolve } from "node:path"

/** A path with wildcards: `prefix` is the fixed part, `rest` the segments from the first wildcard. A `**` segment spans any number of directories, none included. */
export interface Glob {
  prefix: string
  rest: readonly string[]
  insensitive: boolean
}

export const GLOBSTAR = "**"

export const escape = (text: string) => text.replace(/[\\*?]/g, "\\$&")

export const unescape = (text: string) => text.replace(/\\(.)/g, "$1")

export const wild = (segment: string) => /(^|[^\\])(\\\\)*[*?]/.test(segment)

const regexQuote = (char: string) => char.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")

function segmentPattern(segment: string): string {
  let out = ""
  for (let i = 0; i < segment.length; i++) {
    const char = segment[i]!
    if (char === "\\" && i + 1 < segment.length) out += regexQuote(segment[++i]!)
    else if (char === "*") out += "[^/]*"
    else if (char === "?") out += "[^/]"
    else out += regexQuote(char)
  }
  return out
}

/** Splits an absolute path into its fixed prefix and the rest. A trailing `**` is dropped, since a path covers what is inside it. */
export function split(text: string): { prefix: string; rest: string[] } {
  const segments = text.split("/").filter(Boolean)
  const at = segments.findIndex((segment) => segment === GLOBSTAR || wild(segment))
  const literal = at === -1 ? segments : segments.slice(0, at)
  const rest = at === -1 ? [] : segments.slice(at)
  while (rest.at(-1) === GLOBSTAR) rest.pop()
  const squeezed = rest.filter((segment, i) => !(segment === GLOBSTAR && rest[i - 1] === GLOBSTAR))
  return { prefix: "/" + literal.map(unescape).join("/"), rest: squeezed }
}

const compiled = new WeakMap<Glob, RegExp>()

function regex(glob: Glob): RegExp {
  let found = compiled.get(glob)
  if (!found) {
    const pieces = glob.rest.map((segment, i) =>
      segment === GLOBSTAR ? "(?:[^/]+/)*" : segmentPattern(segment) + (i === glob.rest.length - 1 ? "" : "/"),
    )
    found = new RegExp(`^${pieces.join("")}(?:/.*)?$`, glob.insensitive ? "i" : "")
    compiled.set(glob, found)
  }
  return found
}

export function matches(glob: Glob, path: string): boolean {
  const root = glob.prefix === "/" ? "/" : glob.prefix + "/"
  if (glob.insensitive ? path.slice(0, root.length).toLowerCase() !== root.toLowerCase() : !path.startsWith(root)) return false
  return regex(glob).test(path.slice(root.length))
}

// A globstar names no segment, since it can match none, so a root-level path is as specific as the same name under a globstar.
export function size(glob: Glob): { segments: number; plain: number } {
  const depth = glob.prefix.split("/").filter(Boolean).length
  const named = glob.rest.filter((segment) => segment !== GLOBSTAR)
  return { segments: depth + named.length, plain: depth + named.filter((segment) => !wild(segment)).length }
}

export const show = (glob: Glob) => join(glob.prefix, ...glob.rest)

const SAFE = /[A-Za-z0-9_\-/ ,=@%:~#!&;<>'`]/

/** An extended regex for Seatbelt, with every character that means anything put in a bracket. On an insensitive glob each letter matches in both cases, since Seatbelt has no flag for it. */
export function seatbeltPattern(glob: Glob): string {
  const plain = (char: string) => {
    const lower = char.toLowerCase()
    const upper = char.toUpperCase()
    if (glob.insensitive && lower !== upper && lower.length === 1 && upper.length === 1) return `[${lower}${upper}]`
    if (SAFE.test(char) || char.charCodeAt(0) > 127) return char
    if (char === "^") return "[\\^]"
    if (char === "]") return "[]]"
    if (char === "\\") return "[\\\\]"
    if (char === '"') return '[\\"]'
    return `[${char}]`
  }
  const segment = (text: string) => {
    let out = ""
    for (let i = 0; i < text.length; i++) {
      const char = text[i]!
      if (char === "\\" && i + 1 < text.length) out += plain(text[++i]!)
      else if (char === "*") out += "[^/]*"
      else if (char === "?") out += "[^/]"
      else out += plain(char)
    }
    return out
  }
  const prefix = [...glob.prefix].map(plain).join("")
  const pieces = glob.rest.map((part, i) => (part === GLOBSTAR ? "([^/]+/)*" : segment(part) + (i === glob.rest.length - 1 ? "" : "/")))
  return `^${prefix}${glob.prefix === "/" ? "" : "/"}${pieces.join("")}(/.*)?$`
}

/** A pattern too big to list, and how to fix it. */
export class PatternError extends Error {
  constructor(
    message: string,
    readonly remedy: string,
  ) {
    super(message)
  }
}

export interface Walk {
  limit?: number
  now?: () => number
  budget?: number
  depth?: number
}

/** How many directories down a `**` goes. Deeper matches aren't listed. */
export const DEPTH = 8

/** What exists now and matches. A symbolic link can be a match, so a command cannot read through a link named like a secret, and is never entered. Throws `PatternError` when the walk is too big. */
export function expand(glob: Glob, { limit = 200_000, now = Date.now, budget = 3_000, depth: deepest = DEPTH }: Walk = {}): string[] {
  const found: string[] = []
  const started = now()
  let looked = 0
  const same = (segment: string, name: string) => new RegExp(`^${segmentPattern(segment)}$`, glob.insensitive ? "i" : "").test(name)

  const list = (dir: string): { name: string; directory: boolean }[] => {
    if (++looked > limit || now() - started > budget) {
      throw new PatternError(
        `the pattern ${show(glob)} covers too many directories to list`,
        "Narrow the pattern in sandbox.filesystem so that it names a smaller part of the disk, for example one that starts below the directory you work in.",
      )
    }
    try {
      return readdirSync(dir, { withFileTypes: true }).map((entry) => ({ name: entry.name, directory: entry.isDirectory() }))
    } catch {
      return []
    }
  }

  const visit = (dir: string, at: number, down = 0) => {
    const segment = glob.rest[at]
    if (segment === undefined) {
      found.push(dir)
      return
    }
    if (segment === GLOBSTAR) {
      visit(dir, at + 1, down)
      if (down < deepest) for (const child of list(dir)) if (child.directory) visit(join(dir, child.name), at, down + 1)
      return
    }
    if (!wild(segment)) {
      const next = join(dir, unescape(segment))
      try {
        const link = lstatSync(next).isSymbolicLink()
        if (!link || at === glob.rest.length - 1) visit(next, at + 1, down)
      } catch {}
      return
    }
    for (const child of list(dir)) if (same(segment, child.name) && (child.directory || at === glob.rest.length - 1)) visit(join(dir, child.name), at + 1, down)
  }

  visit(glob.prefix, 0)
  return [...new Set(found)].sort()
}

export interface Dirs {
  project: string
  home: string
  config: string
  data: string
  state: string
  cache: string
  temp: string
  plugin: string
}

export const VARIABLES = ["project", "home", "config", "data", "state", "cache", "temp", "plugin"] as const

export function dirs(
  project: string,
  { env = process.env, home = homedir(), temp = tmpdir(), plugin = "" }: { env?: Record<string, string | undefined>; home?: string; temp?: string; plugin?: string } = {},
): Dirs {
  return {
    project,
    home,
    config: env.XDG_CONFIG_HOME || join(home, ".config"),
    data: env.XDG_DATA_HOME || join(home, ".local", "share"),
    state: env.XDG_STATE_HOME || join(home, ".local", "state"),
    cache: env.XDG_CACHE_HOME || join(home, ".cache"),
    temp,
    plugin,
  }
}

const VARIABLE = /\$\{([^}]*)\}/g

export const unknownVariables = (text: string): string[] =>
  [...text.matchAll(VARIABLE)].map((match) => match[1]!).filter((name) => !(VARIABLES as readonly string[]).includes(name))

export function plainPath(text: string, where: Pick<Dirs, "home" | "project">): string {
  const tilde = text === "~" ? where.home : text.startsWith("~/") ? join(where.home, text.slice(2)) : text
  return isAbsolute(tilde) ? resolve(tilde) : resolve(where.project, tilde)
}

export function expandPath(text: string, where: Dirs): string {
  const unknown = unknownVariables(text)
  if (unknown.length) throw new Error(`unknown variable \${${unknown[0]}} in "${text}". Use one of ${VARIABLES.map((name) => `\${${name}}`).join(", ")}`)
  return plainPath(text.replace(VARIABLE, (_, name: keyof Dirs) => where[name]), where)
}

/** Like `expandPath`, for keys that may hold wildcards. What a variable or `~` stands for is made plain, so a `*` in your project's name is not a wildcard. */
export function expandKey(text: string, where: Dirs): string {
  const unknown = unknownVariables(text)
  if (unknown.length) throw new Error(`unknown variable \${${unknown[0]}} in "${text}". Use one of ${VARIABLES.map((name) => `\${${name}}`).join(", ")}`)
  const filled = text.replace(VARIABLE, (_, name: keyof Dirs) => escape(where[name]))
  const home = escape(where.home)
  const tilde = filled === "~" ? home : filled.startsWith("~/") ? join(home, filled.slice(2)) : filled
  return isAbsolute(tilde) ? resolve(tilde) : resolve(escape(where.project), tilde)
}
