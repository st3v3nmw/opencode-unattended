import { realpathSync } from "node:fs"
import { basename, dirname, join, sep } from "node:path"
import { escape, matches, show, size, split, type Glob, expandKey, type Dirs } from "./paths.ts"

export type Level = "deny" | "read-only" | "read-write"

export const LEVELS: readonly Level[] = ["deny", "read-only", "read-write"]

export type Files = Readonly<Record<string, Level>>

export type Layer = "default" | "config" | "project"

export interface Entry {
  /** Absolute, symlinks resolved. For a pattern, the text with wildcards. */
  path: string
  level: Level
  from: Layer
  glob?: Glob
  /** Set on macOS, where `/Work/App` and `/work/app` are one directory. */
  insensitive?: boolean
}

/** Devices commands use routinely. Every other device stays closed. On Linux the standard streams are links into /proc, made by the wrapper, which gives commands a /proc of their own. */
const NULLS: Files = {
  "/dev/null": "read-write",
  "/dev/zero": "read-write",
  "/dev/tty": "read-write",
  "/dev/ptmx": "read-write",
  "/dev/urandom": "read-only",
  "/dev/random": "read-only",
}
const DEVICES = {
  darwin: { ...NULLS, "/dev/ttys*": "read-write", "/dev/stdin": "read-write", "/dev/stdout": "read-write", "/dev/stderr": "read-write", "/dev/dtracehelper": "read-write", "/dev/fd": "read-write" },
  other: { ...NULLS, "/dev/pts": "read-write", "/dev/shm": "read-write" },
} as const

/** What programs need to start and run, none of it secret. */
const SYSTEM = {
  darwin: ["/usr", "/bin", "/sbin", "/System", "/Library/Developer/CommandLineTools", "/Applications/Xcode.app", "/etc", "/Library/Preferences/com.apple.networkd.plist", "/private/var/select", "/private/var/db/timezone", "/opt/homebrew"],
  other: ["/usr", "/bin", "/sbin", "/lib", "/lib32", "/lib64", "/etc", "/opt", "/sys", "/snap", "/run/systemd/resolve", "/run/systemd/userdb", "/run/authd.sock", "/var/lib/sss/pipes", "/home/linuxbrew/.linuxbrew"],
} as const

export interface Surroundings {
  git?: readonly string[]
  platform?: NodeJS.Platform
  /** The directories of `$PATH` outside the project. */
  bin?: readonly string[]
  /** Files under the home directory that git reads, from its configuration. */
  gitFiles?: readonly string[]
}

/** The `.env.*` files that hold placeholders and local values, not credentials. */
const ENV_TEMPLATES = ["example", "sample", "template", "test"]

const readOnly = (paths: readonly string[]): [string, Level][] => paths.map((path) => [escape(path), "read-only"])

/** Nothing is open but what programs need to run. Write the project, scratch and cache directories, and the git directories a commit writes to. */
export const defaults = ({ git = [], platform = process.platform, bin = [], gitFiles = [] }: Surroundings = {}): Files => ({
  "/": "deny",
  ...Object.fromEntries(readOnly(platform === "darwin" ? SYSTEM.darwin : SYSTEM.other)),
  // Your credentials live here. What tools need is opened below.
  "${home}": "deny",
  "${home}/.rustup": "read-only",
  "${home}/.cargo/bin": "read-only",
  "${home}/.cargo/registry": "read-write",
  "${home}/.cargo/git": "read-write",
  "${home}/.cargo/config.toml": "read-only",
  "${home}/.cargo/.package-cache": "read-write",
  "${home}/.cargo/.package-cache-mutate": "read-write",
  "${home}/.cargo/.global-cache": "read-write",
  "${home}/.nvm": "read-only",
  "${data}/uv": "read-only",
  "${home}/go/pkg": "read-write",
  "${home}/.ssh/config": "read-only",
  "${home}/.gitconfig": "read-only",
  "${config}/git": "read-only",
  ...Object.fromEntries([...readOnly(bin), ...readOnly(gitFiles)]),
  "${project}": "read-write",
  "${temp}": "read-write",
  "/tmp": "read-write",
  "${cache}": "read-write",
  ...(platform === "darwin" ? { "${home}/Library/Caches": "read-write" } : {}),
  ...(platform === "darwin" ? DEVICES.darwin : DEVICES.other),
  // Real credentials. The openings are patterns too, so they reach the same depths.
  "${project}/**/.env": "deny",
  "${project}/**/.env.*": "deny",
  ...Object.fromEntries(ENV_TEMPLATES.map((name): [string, Level] => [`\${project}/**/.env.${name}`, "read-write"])),
  // Hooks and config make git run programs later.
  ...Object.fromEntries(
    git.flatMap((dir, i): [string, Level][] => {
      const at = escape(dir)
      return [
        [at, "read-write"],
        [join(at, "hooks"), "read-only"],
        [join(at, "config"), "read-only"],
        [join(at, "config.worktree"), "read-only"],
        ...(i === git.length - 1
          ? ([
              [join(at, "worktrees", "*", "config.worktree"), "read-only"],
              [join(at, "modules", "**", "hooks"), "read-only"],
              [join(at, "modules", "**", "config"), "read-only"],
              [join(at, "modules", "**", "config.worktree"), "read-only"],
            ] as [string, Level][])
          : []),
      ]
    }),
  ),
  // A command needs none of it, except tool-output, which the agent is sent to read.
  "${data}/opencode": "deny",
  "${data}/opencode/tool-output": "read-only",
  // Changing these changes the next session.
  "${config}/opencode": "read-only",
  "${project}/opencode.json": "read-only",
  "${project}/opencode.jsonc": "read-only",
  "${project}/.opencode": "read-only",
  "${cache}/opencode/bin": "read-only",
  "${plugin}": "read-only",
})

export function canonical(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    const parent = dirname(path)
    return parent === path ? path : join(canonical(parent), basename(path))
  }
}

export function within(path: string, root: string, insensitive = false): boolean {
  const base = root.endsWith(sep) ? root : root + sep
  if (path === root || path.startsWith(base)) return true
  if (!insensitive) return false
  const lower = path.toLowerCase()
  return lower === root.toLowerCase() || lower.startsWith(base.toLowerCase())
}

const depth = (path: string) => path.split(sep).filter(Boolean).length

export interface Layers {
  defaults: Files
  config?: Files
  projects?: Readonly<Record<string, Files>>
}

/** A path written through a symbolic link gets an entry too, since opening the link is a use of it. */
function entriesFor(key: string, level: Level, from: Layer, where: Dirs, insensitive: boolean): Entry[] {
  const { prefix, rest } = split(expandKey(key, where))
  const make = (fixed: string): Entry => {
    if (!rest.length) return { path: fixed, level, from, ...(insensitive ? { insensitive } : {}) }
    const glob: Glob = { prefix: fixed, rest, insensitive }
    return { path: show(glob), level, from, glob }
  }
  const real = make(canonical(prefix))
  return prefix === canonical(prefix) ? [real] : [real, make(prefix)]
}

/** The key naming the deepest directory that holds the project, if any does. */
export function projectKey(keys: readonly string[], where: Dirs): string | undefined {
  const project = canonical(where.project)
  return keys
    .map((key) => ({ key, path: entriesFor(key, "deny", "project", where, false)[0]!.path }))
    .filter(({ path }) => within(project, path))
    .sort((a, b) => depth(b.path) - depth(a.path))[0]?.key
}

/** Layers add up. The project entry naming the deepest enclosing directory comes last. */
export function resolve(layers: Layers, where: Dirs, { platform = process.platform }: { platform?: NodeJS.Platform } = {}): Entry[] {
  const merged = new Map<string, Entry>()
  const insensitive = platform === "darwin"
  const add = (files: Files | undefined, from: Layer) => {
    for (const [key, level] of Object.entries(files ?? {})) {
      for (const entry of entriesFor(key, level, from, where, insensitive)) merged.set(entry.path, entry)
    }
  }
  add(layers.defaults, "default")
  add(layers.config, "config")

  const named = projectKey(Object.keys(layers.projects ?? {}), where)
  if (named !== undefined) add(layers.projects![named], "project")

  return [...merged.values()]
}

const LAYERS: Record<Layer, number> = { default: 0, config: 1, project: 2 }
const STRICTNESS: Record<Level, number> = { "read-write": 0, "read-only": 1, deny: 2 }

/** Orders by segments named, then plain segments, then layer, then strictness. Negative when `a` is less specific. */
export function compare(a: Entry, b: Entry): number {
  const sizes = (entry: Entry) => (entry.glob ? size(entry.glob) : { segments: depth(entry.path), plain: depth(entry.path) })
  const [x, y] = [sizes(a), sizes(b)]
  return x.segments - y.segments || x.plain - y.plain || LAYERS[a.from] - LAYERS[b.from] || STRICTNESS[a.level] - STRICTNESS[b.level]
}

export const covers = (entry: Entry, path: string) => (entry.glob ? matches(entry.glob, path) : within(path, entry.path, entry.insensitive))

/** Least specific first, so later rules override earlier ones. Open paths with nothing restricted around them are dropped. */
export function effective(entries: readonly Entry[]): Entry[] {
  return [...entries]
    .filter((entry) => entry.glob || entry.level !== "read-write" || entries.some((other) => other.level !== "read-write" && other !== entry && covers(other, entry.path)))
    .sort((a, b) => compare(a, b) || a.path.localeCompare(b.path))
}

/** The level of the most specific entry covering `path`. */
export function levelOf(path: string, entries: readonly Entry[]): Level {
  let best: Entry | undefined
  for (const entry of entries) if (covers(entry, path) && (!best || compare(entry, best) > 0)) best = entry
  return best?.level ?? "read-write"
}

/** Whether a protected path lies inside `directory`. A pattern that cannot be listed counts as matching. */
export function holdsDenied(directory: string, entries: readonly Entry[], matched: (glob: Glob) => readonly string[] | undefined = () => []): boolean {
  return entries.some((entry) => {
    if (entry.level !== "deny") return false
    if (!entry.glob) return entry.path !== directory && within(entry.path, directory, entry.insensitive) && levelOf(entry.path, entries) === "deny"
    const paths = matched(entry.glob)
    return paths === undefined || paths.some((path) => within(path, directory) && levelOf(path, entries) === "deny")
  })
}
