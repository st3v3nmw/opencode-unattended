import { spawnSync } from "node:child_process"
import { readFileSync, statSync } from "node:fs"
import { delimiter, dirname, isAbsolute, join, resolve as resolvePath, sep } from "node:path"
import type { Settings } from "../options.ts"
import { scrub } from "./env.ts"
import { guard, guardNetwork, type Refused } from "./guard.ts"
import { compileAllowlist, isAllowlist, proxySocketPath, startNetworkProxy, type NetworkDecision, type NetworkProxy } from "./network.ts"
import { PatternError, dirs } from "./paths.ts"
import { canonical, defaults, effective, projectKey, resolve, within } from "./policy.ts"
import { writeSnapshot } from "./snapshot.ts"
import { createSandbox } from "./wrapper.ts"

interface Registration {
  dispose: () => Promise<void>
}

export interface Host {
  location: { directory: string }
  shell: { hook(name: "create.before", callback: (event: { shell: string; env?: Record<string, string | undefined> }) => void): Promise<Registration> }
  tool: { transform(callback: (editor: any) => void): Promise<Registration> }
}

export interface Hooks {
  warn?: (message: string) => void
  refused?: Refused
  onNetwork?: (decision: NetworkDecision) => void
  platform?: NodeJS.Platform
  env?: Record<string, string | undefined>
  home?: string
}

export interface Started {
  active: boolean
  registrations: Registration[]
}

/** Guards the file and network tools and wraps every shell command. If the sandbox cannot start, every command and tool call fails with a message that tells the agent to stop and report. */
export async function startSandbox(
  host: Host,
  { sandbox: options, projects, dataDir }: Pick<Settings, "sandbox" | "projects" | "dataDir">,
  { warn = (message) => console.warn(message), refused, onNetwork, platform = process.platform, env, home }: Hooks = {},
): Promise<Started> {
  const where = dirs(host.location.directory, { env, home, plugin: dataDir })
  const surroundings = {
    git: gitDirs(canonical(where.project), canonical(where.home)),
    platform,
    bin: binDirs(env?.PATH ?? process.env.PATH, where.home, where.project),
    gitFiles: gitFiles(where.home, env ?? process.env, where.project),
  }
  const files = Object.fromEntries(Object.entries(projects).map(([key, project]) => [key, project.filesystem]))
  const entries = resolve({ defaults: defaults(surroundings), config: options.filesystem, projects: files }, where, { platform })
  const chosen = projectKey(Object.keys(projects), where)
  const envRules = [...options.env, ...(chosen === undefined ? [] : projects[chosen]!.env)]
  const effectiveNetwork = chosen === undefined ? options.network : (projects[chosen]!.network ?? options.network)
  const policy = effective(entries)
  const dir = join(dataDir, "sandbox")
  const dropped = scrub(env ?? process.env, envRules)

  // A policy for your home directory, or above it, would leave all of it writable.
  const wide = within(canonical(where.home), canonical(where.project))

  let proxy: NetworkProxy | undefined
  let proxyProblem: { reason: string; remedy?: string } | undefined
  if (!wide && isAllowlist(effectiveNetwork) && (platform === "linux" || platform === "darwin")) {
    try {
      const rules = compileAllowlist(effectiveNetwork.allow)
      proxy = await startNetworkProxy({
        rules,
        listen: platform === "linux" ? { kind: "unix", path: proxySocketPath(canonical(dir)) } : { kind: "tcp", host: "127.0.0.1", port: 0 },
        onDecision: onNetwork,
      })
    } catch (error) {
      proxyProblem = { reason: `could not start sandbox network proxy: ${error instanceof Error ? error.message : String(error)}` }
    }
  }

  const box = createSandbox({
    entries: policy,
    dir: canonical(dir),
    platform,
    drop: dropped.map(({ name }) => name),
    network: effectiveNetwork,
    proxy: proxy?.endpoint,
  })

  const found = wide
    ? { reason: `OpenCode was started in ${where.project}, which is your home directory or contains it`, remedy: "Start OpenCode inside a project directory." }
    : (proxyProblem ?? box.probe())
  if (found !== undefined && proxy !== undefined) {
    await proxy.close()
    proxy = undefined
  }
  const problem = found?.reason
  const broken = found === undefined ? undefined : unusable(found.reason, platform, found.remedy)
  const told = new Set<string>()
  /** Writes what is known about the sandbox, and warns of each gap once. A gap can appear later, when a tree grows past what can be listed. */
  const report = () => {
    const gaps = box.gaps()
    writeSnapshot(dataDir, { project: where.project, time: Date.now(), active: !problem, ...(problem ? { problem } : {}), ...(gaps.length ? { gaps } : {}), ...(dropped.length ? { env: dropped } : {}), ...(effectiveNetwork !== "allow" ? { network: effectiveNetwork } : {}), entries: policy.map(({ path, level, from }) => ({ path, level, from })) })
    const fresh = gaps.filter((gap) => !told.has(gap))
    for (const gap of fresh) {
      told.add(gap)
      warn(`opencode-unattended: ${gap}`)
    }
    return fresh.length > 0
  }
  report()
  if (problem) warn(`opencode-unattended: the sandbox cannot start (${problem}). Shell commands and file tools are refused until it can.`)

  const registrations: Registration[] = [
    await host.tool.transform((editor) => {
      const missing = guard(editor, policy, where, refused, broken)
      if (missing.length) warn(`opencode-unattended: the sandbox could not guard these tools, which OpenCode no longer has: ${missing.join(", ")}`)
      guardNetwork(editor, effectiveNetwork, refused, broken)
    }),
    await host.shell.hook("create.before", (event) => {
      if (broken !== undefined) throw new Error(broken)
      try {
        const now = scrub({ ...(env ?? process.env), ...event.env }, envRules).map(({ name }) => name)
        event.shell = box.wrapper(event.shell, now)
        if (event.env) for (const name of now) delete event.env[name]
        if (box.gaps().some((gap) => !told.has(gap))) report()
      } catch (error) {
        throw new Error(unusable(error instanceof Error ? error.message : String(error), platform, error instanceof PatternError ? error.remedy : undefined))
      }
    }),
  ]
  if (proxy !== undefined) {
    const activeProxy = proxy
    registrations.push({ dispose: () => activeProxy.close() })
  }
  return { active: !problem, registrations }
}

/** The directories of `$PATH`, outside the project (where `node_modules/.bin` must stay writable), and not the home directory itself. */
export function binDirs(path: string | undefined, home: string, project: string): string[] {
  const root = canonical(home)
  const keep = (dir: string) => {
    const real = canonical(dir)
    return real !== root && real !== "/" && !within(real, canonical(project)) && !within(root, real)
  }
  return [...new Set((path ?? "").split(delimiter).filter((dir) => isAbsolute(dir) && keep(dir)))]
}

/** The files git reads from your global configuration, the ones it includes (some only inside certain directories, so asked from the project), and your global ignore file. Only names are asked for, never values, except the ignore file's path. */
export function gitFiles(home: string, env: Record<string, string | undefined>, project = home): string[] {
  const run = (args: string[]) =>
    spawnSync("git", ["config", "--global", "--includes", ...args], {
      cwd: project,
      encoding: "utf8",
      timeout: 3000,
      env: { ...env, HOME: home, GIT_CONFIG_NOSYSTEM: "1", PATH: env.PATH ?? process.env.PATH },
    })
  const root = canonical(home)
  const files: string[] = []
  try {
    for (const line of (run(["--show-origin", "--name-only", "--list"]).stdout ?? "").split("\n")) {
      const origin = line.split("\t")[0]!
      if (origin.startsWith("file:")) files.push(origin.slice(5))
    }
    const ignore = (run(["--type=path", "--get", "core.excludesfile"]).stdout ?? "").trim()
    if (ignore) files.push(ignore)
  } catch {
  }
  return [...new Set(files.filter((file) => isAbsolute(file) && within(canonical(file), root)))]
}

/** The git directories of the project's repository. In a linked worktree they lie outside the project. Stops below `home` when the project is inside it. */
export function gitDirs(project: string, home?: string): string[] {
  // So that a dotfiles repository in ~/.git is not every project's repository.
  const ceiling = home !== undefined && project !== home && project.startsWith(home + sep) ? home : undefined
  for (let dir = project; dir !== ceiling; dir = dirname(dir)) {
    const dot = join(dir, ".git")
    try {
      if (statSync(dot).isDirectory()) return [dot]
      const link = /^gitdir:\s*(.+)$/m.exec(readFileSync(dot, "utf8"))
      if (!link) return []
      const own = resolvePath(dir, link[1]!.trim())
      const common = commonDir(own)
      return common === own ? [own] : [own, common]
    } catch {
    }
    if (dirname(dir) === dir) return []
  }
  return []
}

function commonDir(gitDir: string): string {
  try {
    return resolvePath(gitDir, readFileSync(join(gitDir, "commondir"), "utf8").trim())
  } catch {
    return gitDir
  }
}

function fix(reason: string, platform: NodeJS.Platform): string {
  if (platform !== "darwin" && platform !== "linux") return "The sandbox runs on macOS and Linux only."
  if (platform === "darwin") {
    return /sandbox_apply|not permitted/i.test(reason)
      ? "OpenCode is already running inside another sandbox, and macOS does not allow one inside another. Start OpenCode outside it."
      : "Check that /usr/bin/sandbox-exec exists and runs."
  }
  if (/not found|no such file|ENOENT/i.test(reason)) return "Install bubblewrap, for example `sudo apt install bubblewrap` or `sudo dnf install bubblewrap`."
  if (/namespace|uid map|not permitted|denied/i.test(reason)) {
    return "Allow unprivileged user namespaces for bubblewrap. On Ubuntu 24.04 that takes an AppArmor profile for bwrap or `sudo sysctl kernel.apparmor_restrict_unprivileged_userns=0`, and inside a container it takes permission to create namespaces."
  }
  return "Run `bwrap --dev-bind / / true` in a terminal to see what is wrong."
}

/** What the agent is told while the sandbox is broken: stop, tell the user, and offer a fix. `remedy` replaces the one guessed from the reason. */
export function unusable(reason: string, platform: NodeJS.Platform = process.platform, remedy = fix(reason, platform)): string {
  return (
    `The sandbox that confines every command cannot run (${reason}), so nothing is safe to run. Stop working now. ` +
    `Tell the user in chat that the sandbox is broken and why, and propose this fix: ${remedy} ` +
    `Another way out is to set sandbox.enabled to false in the opencode-unattended options, which is the user's decision, not yours. Wait for their reply.`
  )
}
