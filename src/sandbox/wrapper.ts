import { spawnSync } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, renameSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { hasSshRule, isAllowlist, NETWORKS, PROXY_BRIDGE_SCRIPT, type Network, type ProxyEndpoint } from "./network.ts"
import { PatternError, expand, seatbeltPattern, type Walk } from "./paths.ts"
import { canonical, levelOf, within, type Entry } from "./policy.ts"

export { NETWORKS, type Network }

const POSIX_QUOTE = (text: string) => `'${text.replace(/'/g, `'\\''`)}'`
const SBPL_QUOTE = (text: string) => `"${text.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`

/** Resolving a link or asking where a path is takes a look at each directory on the way, so those inside a denied one may be looked at, not listed or read. */
function ancestors(entries: readonly Entry[]): string[] {
  const denied = entries.filter((entry) => entry.level === "deny" && !entry.glob)
  const dirs = new Set<string>()
  for (const { path, glob, insensitive } of entries) {
    for (let dir = dirname(glob ? glob.prefix : path); dir !== "/" && dir !== "."; dir = dirname(dir)) {
      if (denied.some((entry) => within(dir, entry.path, Boolean(entry.insensitive || insensitive || glob?.insensitive)))) dirs.add(dir)
    }
  }
  const rules = [...dirs].sort().map((dir) => `(allow file-read-metadata (literal ${SBPL_QUOTE(dir)}))`)
  // Programs open "/" itself and look at /var, /etc and /tmp, which are links, on their way to where they point. They fail without it.
  return denied.some((entry) => entry.path === "/") ? [...rules, `(allow file-read-data (literal "/"))`, `(allow file-read-metadata (literal "/") (regex #"^/[^/]+$"))`] : rules
}

const networkRules = (network: Network, proxyPort?: number): string[] => {
  if (network === "allow") return []
  if (network === "loopback") {
    return ["(deny network*)", `(allow network-outbound (remote ip "localhost:*"))`, `(allow network-bind (local ip "localhost:*"))`, `(allow network-inbound (local ip "localhost:*"))`]
  }
  if (isAllowlist(network) && proxyPort !== undefined) {
    return ["(deny network*)", `(allow network-outbound (remote ip "localhost:${proxyPort}"))`]
  }
  return ["(deny network*)"]
}

const proxyEnvVars = (port: number, gitSshCommand?: string): [string, string][] => {
  const httpUrl = `http://127.0.0.1:${port}`
  const socksUrl = `socks5h://127.0.0.1:${port}`
  return [
    ["HTTP_PROXY", httpUrl],
    ["HTTPS_PROXY", httpUrl],
    ["http_proxy", httpUrl],
    ["https_proxy", httpUrl],
    ["ALL_PROXY", socksUrl],
    ["all_proxy", socksUrl],
    ["NO_PROXY", "localhost,127.0.0.1,::1"],
    ["no_proxy", "localhost,127.0.0.1,::1"],
    ...(gitSshCommand ? ([["GIT_SSH_COMMAND", gitSshCommand]] as [string, string][]) : []),
  ]
}

/** The command's start, which takes the named variables out of its environment and optionally sets extra ones. */
const envPrefix = (drop: readonly string[], set: readonly [string, string][] = []) => {
  const args = [...drop.map((name) => `-u ${POSIX_QUOTE(name)}`), ...set.map(([k, v]) => `${k}=${POSIX_QUOTE(v)}`)]
  return args.length ? `/usr/bin/env ${args.join(" ")} ` : ""
}

/** Everything is allowed, then each entry narrows its path. The last matching rule wins, so entries come least specific first. */
export function seatbeltProfile(entries: readonly Entry[], held: readonly string[] = [], network: Network = "allow", proxyPort?: number): string {
  const rules = entries.flatMap(({ path, level, glob }) => {
    const where = glob ? `(regex #"${seatbeltPattern(glob)}")` : `(subpath ${SBPL_QUOTE(path)})`
    if (level === "deny") return [`(deny file-read* file-write* file-link ${where})`]
    if (level === "read-only") return [`(allow file-read* ${where})`, `(deny file-write* file-link ${where})`]
    return [`(allow file-read* file-write* file-link ${where})`]
  })
  const kept = held.length ? [`(deny file-write-unlink ${held.map((dir) => `(literal ${SBPL_QUOTE(dir)})`).join(" ")})`] : []
  return ["(version 1)", "(allow default)", ...rules, ...ancestors(entries), ...kept, ...networkRules(network, proxyPort), ""].join("\n")
}

/** Directories whose move or deletion would carry a protected path out of reach of its entry. `matched` says what a pattern matches now, and a match that a more specific entry opens is no reason to hold its directory. */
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
    for (const path of matched(entry)) if (levelOf(path, entries) === entry.level) up(dirname(path))
  }
  return [...dirs].sort()
}

const pathDepth = (path: string) => path.split("/").filter(Boolean).length

/**
 * A mask follows its directory when the directory is renamed, so a read-only `.git/hooks` could be moved aside with `.git`
 * and replaced. Each writable directory above a protected path, with a writable parent, is bound onto itself, which makes it
 * a mount point that cannot be renamed. It comes just before the first entry inside it.
 */
export function withHolders(listed: readonly Entry[], policy: readonly Entry[]): Entry[] {
  const present = new Set(listed.map((entry) => entry.path))
  const first = new Map<string, number>()
  listed.forEach((entry, at) => {
    if (entry.level === "read-write") return
    for (let dir = dirname(entry.path); dir !== "/" && dir !== "."; dir = dirname(dir)) {
      if (!first.has(dir) && !present.has(dir) && levelOf(dir, policy) === "read-write" && levelOf(dirname(dir), policy) === "read-write") first.set(dir, at)
    }
  })
  return listed.flatMap((entry, at) => [
    ...[...first]
      .filter(([, index]) => index === at)
      .map(([path]) => path)
      .sort((a, b) => pathDepth(a) - pathDepth(b))
      .map((path): Entry => ({ path, level: "read-write", from: "default" })),
    entry,
  ])
}

/** Devices that bubblewrap's `--dev /dev` already mounts with a private devpts, shm, and standard stream links. */
const BWRAP_DEV = new Set(["/dev/null", "/dev/zero", "/dev/full", "/dev/tty", "/dev/ptmx", "/dev/pts", "/dev/shm", "/dev/urandom", "/dev/random"])

export interface ProxyBridge {
  runtime: string
  script: string
  socketPath: string
  bunBeBun?: boolean
  ssh?: boolean
}

/**
 * Runs the shell in bubblewrap. Each option goes in front of the last, so entries are written deepest first. Paths that don't exist are skipped.
 * When `/` is denied the root starts empty with a private `--dev /dev` and only what the entries open is bound into it.
 * A path that is a symbolic link inside an already-mounted parent is mounted where it leads, since bubblewrap cannot mount over a link whose target is not yet in the new root.
 * A command gets its own process IDs and a /proc of its own, so it cannot see or read the environment of OpenCode or anything else of yours.
 */
export function bwrapScript(shell: string, entries: readonly Entry[], drop: readonly string[] = [], network: Network = "allow", bridge?: ProxyBridge): string {
  const empty = entries[0]?.path === "/" && entries[0].level === "deny"
  const used = empty ? entries.slice(1) : entries
  const visible = (at: number, path: string): boolean => {
    if (path === "/") return false
    for (let i = at - 1; i >= 0; i--) {
      const other = used[i]!
      if (other.path !== path && within(path, other.path)) return other.level !== "deny"
    }
    return !empty || within(path, "/dev")
  }
  const mounts = used
    .map((entry, at) => ({ entry, at }))
    .reverse()
    .flatMap(({ entry: { path, level, from }, at }) => {
      const p = POSIX_QUOTE(path)
      if (level === "deny") {
        const mask = (target: string) => `if [ -d ${target} ]; then set -- --tmpfs ${target} "$@"; elif [ -e ${target} ]; then set -- --ro-bind /dev/null ${target} "$@"; fi`
        return visible(at, path) ? [`if [ -L ${p} ]; then t=$(readlink -f ${p} 2>/dev/null); ${mask('"$t"')}; else ${mask(p)}; fi`] : []
      }
      if (empty && from === "default" && BWRAP_DEV.has(path)) return []
      const mount = (target: string) =>
        level === "read-only" && within(path, "/dev")
          ? `if [ -c ${target} ]; then set -- --dev-bind ${target} ${target} "$@"; elif [ -e ${target} ]; then set -- --ro-bind ${target} ${target} "$@"; fi`
          : `if [ -e ${target} ]; then set -- ${level === "read-only" ? "--ro-bind" : within(path, "/dev") ? "--dev-bind" : "--bind"} ${target} ${target} "$@"; fi`
      if (visible(at, path)) return [`if [ -L ${p} ]; then t=$(readlink -f ${p} 2>/dev/null); ${mount('"$t"')}; else ${mount(p)}; fi`]
      return [mount(p)]
    })
  const dev = empty ? [`if [ -S /dev/log ]; then set -- --ro-bind /dev/log /dev/log "$@"; fi`, `set -- --dev /dev "$@"`] : []
  const unshareNet = network === "deny" || isAllowlist(network)
  const useBridge = isAllowlist(network) && bridge !== undefined
  const command = useBridge
    ? `set -- -- /usr/bin/env ${bridge.bunBeBun ? "BUN_BE_BUN=1 " : ""}${POSIX_QUOTE(bridge.runtime)} ${POSIX_QUOTE(bridge.script)} ${bridge.ssh ? "--ssh " : ""}${POSIX_QUOTE(bridge.socketPath)} ${POSIX_QUOTE(shell)} "$@"`
    : `set -- -- ${POSIX_QUOTE(shell)} "$@"`
  // Highest-precedence mounts (appended closest to `--` on the bwrap command line): the proxy socket
  // must stay writable even under read-only `${plugin}`, and the bridge runtime/script stay readable.
  const bridgeMounts = useBridge
    ? [
        `if [ -e ${POSIX_QUOTE(bridge.socketPath)} ]; then set -- --bind ${POSIX_QUOTE(bridge.socketPath)} ${POSIX_QUOTE(bridge.socketPath)} "$@"; fi`,
        `if [ -e ${POSIX_QUOTE(bridge.script)} ]; then set -- --ro-bind ${POSIX_QUOTE(bridge.script)} ${POSIX_QUOTE(bridge.script)} "$@"; fi`,
        `if [ -e ${POSIX_QUOTE(bridge.runtime)} ]; then set -- --ro-bind ${POSIX_QUOTE(bridge.runtime)} ${POSIX_QUOTE(bridge.runtime)} "$@"; fi`,
      ]
    : []
  return ["#!/bin/sh", command, ...bridgeMounts, ...mounts, ...dev, `exec ${envPrefix(drop)}bwrap ${empty ? "" : "--dev-bind / / "}--die-with-parent ${unshareNet ? "--unshare-net " : ""}--unshare-pid --proc /proc "$@"`, ""].join("\n")
}

export interface SandboxOptions {
  entries: readonly Entry[]
  dir: string
  platform?: NodeJS.Platform
  /** Variables the command does not inherit. */
  drop?: readonly string[]
  network?: Network
  /** Active host-side filtering proxy endpoint when `network` is an allowlist. */
  proxy?: ProxyEndpoint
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
  /** The script to run in place of `shell`. `more` names variables to drop besides those the sandbox was made with, for ones that appeared since. */
  wrapper(shell: string, more?: readonly string[]): string
  probe(): Problem | undefined
  /** What is protected less well than it should be, such as a pattern too big to list on macOS. */
  gaps(): string[]
}

const hash = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 12)

/** Scripts a session has not used for this long are removed. Each use touches its script, so one a running session holds stays. */
const STALE_MS = 30 * 24 * 60 * 60 * 1000

function prune(dir: string, keep: string, now: number) {
  try {
    for (const name of readdirSync(dir)) {
      if (!/^(?:shell-.*\.sh|profile-.*\.sb|proxy-bridge-.*\.mjs)$/.test(name) || name === keep) continue
      try {
        if (now - statSync(join(dir, name)).mtimeMs > STALE_MS) unlinkSync(join(dir, name))
      } catch {}
    }
  } catch {}
}

/** The script is written under another name and renamed into place, so a session starting at the same moment never runs half of it. */
function put(dir: string, name: string, text: string, mode: number): string {
  const path = join(dir, name)
  if (existsSync(path)) {
    try {
      const now = new Date()
      utimesSync(path, now, now)
    } catch {}
    return path
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const temp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`
  try {
    writeFileSync(temp, text, { mode })
    chmodSync(temp, mode)
    renameSync(temp, path)
  } catch (error) {
    try {
      unlinkSync(temp)
    } catch {}
    throw error
  }
  prune(dir, name, Date.now())
  return path
}

export function createSandbox({ entries, dir, platform = process.platform, drop = [], network = "allow", proxy, walk, now = Date.now }: SandboxOptions): Sandbox {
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

  /** A match that a more specific entry opens is left out, and so is an opening whose nearest covering entry is already writable, since a mount there would keep the file from being renamed or removed. */
  const listed = (): Entry[] => {
    const byPath = new Map<string, Entry>()
    for (const entry of entries) {
      const { glob, ...plain } = entry
      const expanded = glob ? list(entry).filter((path) => levelOf(path, entries) === entry.level).map((path) => ({ ...plain, path })) : [entry]
      for (const item of expanded) byPath.set(item.path, item)
    }
    const all = [...byPath.values()].sort((a, b) => pathDepth(a.path) - pathDepth(b.path) || a.path.localeCompare(b.path))
    return all.filter((entry, at) => {
      if (entry.level !== "read-write") return true
      for (let i = at - 1; i >= 0; i--) {
        const other = all[i]!
        if (within(entry.path, other.path)) return other.level !== "read-write"
      }
      return false
    })
  }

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

  /** Bubblewrap protects where a link leads, not the link, so in a writable directory the link can be removed and a real file or directory put in its place. */
  const linkGaps = (mounted: readonly Entry[]) => {
    for (const { path, level } of mounted) {
      const key = `link:${path}`
      let link = false
      try {
        link = level === "read-only" && !within(path, "/dev") && lstatSync(path).isSymbolicLink() && levelOf(dirname(path), entries) === "read-write"
      } catch {}
      if (link) gaps.set(key, `${path} is a symbolic link, so what it points to is protected but the link can still be replaced`)
      else gaps.delete(key)
    }
  }

  const script = (shell: string, names: readonly string[]): string => {
    if (platform === "darwin") {
      const proxyPort = isAllowlist(network) && proxy?.kind === "tcp" ? proxy.port : undefined
      const profile = seatbeltProfile(entries, held(), network, proxyPort)
      const path = put(dir, `profile-${hash(profile)}.sb`, profile, 0o600)
      let gitSshCommand: string | undefined
      if (proxyPort !== undefined && hasSshRule(network)) {
        const bridgePath = put(dir, `proxy-bridge-${hash(PROXY_BRIDGE_SCRIPT)}.mjs`, PROXY_BRIDGE_SCRIPT, 0o600)
        const isBun = Boolean((process.versions as { bun?: string }).bun)
        const rt = `${isBun ? "/usr/bin/env BUN_BE_BUN=1 " : ""}${POSIX_QUOTE(canonical(process.execPath))} ${POSIX_QUOTE(bridgePath)}`
        gitSshCommand = `ssh -o ProxyCommand=${POSIX_QUOTE(`${rt} --connect 127.0.0.1:${proxyPort} %h %p`)}`
      }
      const setEnv = proxyPort !== undefined ? proxyEnvVars(proxyPort, gitSshCommand) : []
      return `#!/bin/sh\nexec ${envPrefix(names, setEnv)}/usr/bin/sandbox-exec -f ${POSIX_QUOTE(path)} ${POSIX_QUOTE(shell)} "$@"\n`
    }
    if (platform === "linux") {
      if (network === "loopback") throw new PatternError('sandbox.network "loopback" is not available on Linux', 'Set sandbox.network to "deny" to cut off the network, "allow" to leave it open, or { "allow": [...] } for a host allowlist.')
      const mounted = listed()
      linkGaps(mounted)
      let bridge: ProxyBridge | undefined
      if (isAllowlist(network) && proxy?.kind === "unix") {
        const bridgePath = put(dir, `proxy-bridge-${hash(PROXY_BRIDGE_SCRIPT)}.mjs`, PROXY_BRIDGE_SCRIPT, 0o600)
        bridge = {
          runtime: canonical(process.execPath),
          script: bridgePath,
          socketPath: proxy.socketPath,
          bunBeBun: Boolean((process.versions as { bun?: string }).bun),
          ssh: hasSshRule(network),
        }
      }
      return bwrapScript(shell, withHolders(mounted, entries), names, network, bridge)
    }
    throw new Error(`the sandbox supports macOS and Linux, not ${platform}`)
  }

  const wrapper = (shell: string, more: readonly string[] = []) => {
    const text = script(shell, more.length ? [...new Set([...drop, ...more])].sort() : drop)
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
