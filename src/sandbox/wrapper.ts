import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { PatternError, expand, seatbeltPattern, type Walk } from "./paths.ts"
import { levelOf, within, type Entry } from "./policy.ts"

const POSIX_QUOTE = (text: string) => `'${text.replace(/'/g, `'\\''`)}'`
const SBPL_QUOTE = (text: string) => `"${text.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`

/** Resolving a link or asking where a path is takes a look at each directory on the way, so those inside a denied one may be looked at, not listed or read. */
function ancestors(entries: readonly Entry[]): string[] {
  const denied = entries.filter((entry) => entry.level === "deny" && !entry.glob)
  const dirs = new Set<string>()
  for (const { path, glob } of entries) {
    for (let dir = dirname(glob ? glob.prefix : path); dir !== "/" && dir !== "."; dir = dirname(dir)) {
      if (denied.some((entry) => within(dir, entry.path))) dirs.add(dir)
    }
  }
  const rules = [...dirs].sort().map((dir) => `(allow file-read-metadata (literal ${SBPL_QUOTE(dir)}))`)
  // Programs open "/" itself and look at /var, /etc and /tmp, which are links, on their way to where they point. They fail without it.
  return denied.some((entry) => entry.path === "/") ? [...rules, `(allow file-read-data (literal "/"))`, `(allow file-read-metadata (literal "/") (regex #"^/[^/]+$"))`] : rules
}

/** The command's start, which takes the named variables out of its environment. */
const unset = (names: readonly string[]) => (names.length ? `/usr/bin/env ${names.map((name) => `-u ${POSIX_QUOTE(name)}`).join(" ")} ` : "")

/** Everything is allowed, then each entry narrows its path. The last matching rule wins, so entries come least specific first. */
export function seatbeltProfile(entries: readonly Entry[], held: readonly string[] = []): string {
  const rules = entries.flatMap(({ path, level, glob }) => {
    const where = glob ? `(regex #"${seatbeltPattern(glob)}")` : `(subpath ${SBPL_QUOTE(path)})`
    if (level === "deny") return [`(deny file-read* file-write* file-link ${where})`]
    if (level === "read-only") return [`(allow file-read* ${where})`, `(deny file-write* file-link ${where})`]
    return [`(allow file-read* file-write* file-link ${where})`]
  })
  const kept = held.length ? [`(deny file-write-unlink ${held.map((dir) => `(literal ${SBPL_QUOTE(dir)})`).join(" ")})`] : []
  return ["(version 1)", "(allow default)", ...rules, ...ancestors(entries), ...kept, ""].join("\n")
}

/** Directories whose move or deletion would carry a protected path out of reach of its entry. `matched` says what a pattern matches now. */
export function heldDirs(entries: readonly Entry[], matched: (entry: Entry) => readonly string[]): string[] {
  const dirs = new Set<string>()
  const up = (start: string) => {
    for (let dir = start; dir !== "/" && dir !== "."; dir = dirname(dir)) dirs.add(dir)
  }
  for (const entry of entries) {
    if (entry.level === "read-write") continue
    if (!entry.glob) {
      up(dirname(entry.path))
      continue
    }
    up(entry.glob.prefix)
    for (const path of matched(entry)) up(dirname(path))
  }
  return [...dirs].sort()
}

/**
 * A mask follows its directory when the directory is renamed, so a read-only `.git/hooks` could be moved aside with `.git`
 * and replaced. Each writable directory above a protected path, with a writable parent, is bound onto itself, which makes it
 * a mount point that cannot be renamed. It comes just before the first entry inside it.
 */
export function withHolders(listed: readonly Entry[], policy: readonly Entry[]): Entry[] {
  const first = new Map<string, number>()
  listed.forEach((entry, at) => {
    if (entry.level === "read-write") return
    for (let dir = dirname(entry.path); dir !== "/" && dir !== "."; dir = dirname(dir)) {
      if (!first.has(dir) && levelOf(dir, policy) === "read-write" && levelOf(dirname(dir), policy) === "read-write") first.set(dir, at)
    }
  })
  const depth = (path: string) => path.split("/").filter(Boolean).length
  return listed.flatMap((entry, at) => [
    ...[...first]
      .filter(([, index]) => index === at)
      .map(([path]) => path)
      .sort((a, b) => depth(a) - depth(b))
      .map((path): Entry => ({ path, level: "read-write", from: "default" })),
    entry,
  ])
}

/**
 * Runs the shell in bubblewrap. Each option goes in front of the last, so entries are written deepest first. Paths that don't exist are skipped.
 * When `/` is denied the root starts empty and only what the entries open is bound into it.
 * A command gets its own process IDs and a /proc of its own, so it cannot see or read the environment of OpenCode or anything else of yours.
 */
export function bwrapScript(shell: string, entries: readonly Entry[], drop: readonly string[] = []): string {
  const empty = entries[0]?.path === "/" && entries[0].level === "deny"
  const used = empty ? entries.slice(1) : entries
  const open = (at: number, path: string) => !empty || used.slice(0, at).some((other) => other.level !== "deny" && within(path, other.path))
  const mounts = used
    .map((entry, at) => ({ entry, at }))
    .reverse()
    .flatMap(({ entry: { path, level }, at }) => {
      const p = POSIX_QUOTE(path)
      if (level === "deny") return open(at, path) ? [`if [ -d ${p} ]; then set -- --tmpfs ${p} "$@"; elif [ -e ${p} ]; then set -- --ro-bind /dev/null ${p} "$@"; fi`] : []
      const bind = level === "read-only" ? "--ro-bind" : within(path, "/dev") ? "--dev-bind" : "--bind"
      return [`if [ -e ${p} ]; then set -- ${bind} ${p} ${p} "$@"; fi`]
    })
  const streams = empty ? [["fd", "fd"], ...["stdin", "stdout", "stderr"].map((name, fd) => [`fd/${fd}`, name])].map(([from, name]) => `set -- --symlink /proc/self/${from} /dev/${name} "$@"`) : []
  return ["#!/bin/sh", `set -- -- ${POSIX_QUOTE(shell)} "$@"`, ...mounts, ...streams, `exec ${unset(drop)}bwrap ${empty ? "" : "--dev-bind / / "}--die-with-parent --unshare-pid --proc /proc "$@"`, ""].join("\n")
}

export interface SandboxOptions {
  entries: readonly Entry[]
  dir: string
  platform?: NodeJS.Platform
  /** Variables the command does not inherit. */
  drop?: readonly string[]
  /** How patterns are listed on Linux, where the kernel cannot match them. */
  walk?: Walk
  now?: () => number
}

export interface Problem {
  reason: string
  remedy?: string
}

/** How long a pattern's matches are remembered, so a command doesn't walk a large tree each time. */
const REMEMBER_MS = 15_000

export interface Sandbox {
  wrapper(shell: string): string
  probe(): Problem | undefined
  /** What is protected less well than it should be, such as a pattern too big to list on macOS. */
  gaps(): string[]
}

const hash = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 12)

function put(dir: string, name: string, text: string, mode: number): string {
  const path = join(dir, name)
  if (!existsSync(path)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    writeFileSync(path, text, { mode })
    chmodSync(path, mode)
  }
  return path
}

export function createSandbox({ entries, dir, platform = process.platform, drop = [], walk, now = Date.now }: SandboxOptions): Sandbox {
  const remembered = new Map<Entry, { at: number; keep: number; paths: string[] }>()
  const gaps = new Map<string, string>()

  const list = (entry: Entry): string[] => {
    let known = remembered.get(entry)
    if (!known || now() - known.at > known.keep) {
      const started = now()
      const paths = expand(entry.glob!, { ...walk, now })
      known = { at: now(), keep: Math.max(REMEMBER_MS, 20 * (now() - started)), paths }
      remembered.set(entry, known)
    }
    return known.paths
  }

  const listed = (): Entry[] =>
    entries.flatMap((entry) => {
      const { glob, ...plain } = entry
      return glob ? list(entry).map((path) => ({ ...plain, path })) : [entry]
    })

  /** On macOS the kernel matches patterns, so the list only picks directories to keep in place. */
  const held = () =>
    heldDirs(entries, (entry) => {
      try {
        gaps.delete(entry.path)
        return list(entry)
      } catch (error) {
        if (!(error instanceof PatternError)) throw error
        gaps.set(entry.path, `${error.message}, so the directories that hold its matches can still be renamed or deleted`)
        return []
      }
    })

  const script = (shell: string): string => {
    if (platform === "darwin") {
      const profile = seatbeltProfile(entries, held())
      const path = put(dir, `profile-${hash(profile)}.sb`, profile, 0o600)
      return `#!/bin/sh\nexec ${unset(drop)}/usr/bin/sandbox-exec -f ${POSIX_QUOTE(path)} ${POSIX_QUOTE(shell)} "$@"\n`
    }
    if (platform === "linux") return bwrapScript(shell, withHolders(listed(), entries), drop)
    throw new Error(`the sandbox supports macOS and Linux, not ${platform}`)
  }

  const wrapper = (shell: string) => {
    const text = script(shell)
    return put(dir, `shell-${hash(text)}.sh`, text, 0o700)
  }

  return {
    wrapper,
    gaps: () => [...gaps.values()],
    probe() {
      try {
        const run = spawnSync(wrapper("/bin/sh"), ["-c", "true"], { timeout: 10_000, encoding: "utf8" })
        if (run.error) return { reason: run.error.message }
        if (run.status !== 0) return { reason: (run.stderr || `exited with status ${run.status}`).trim().split("\n")[0]! }
      } catch (error) {
        if (error instanceof PatternError) return { reason: error.message, remedy: error.remedy }
        return { reason: error instanceof Error ? error.message : String(error) }
      }
    },
  }
}
