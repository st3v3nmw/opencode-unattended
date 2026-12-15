import { createHash } from "node:crypto"
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import type { Dropped } from "./env.ts"
import { formatNetwork, type Network } from "./network.ts"
import type { Entry } from "./policy.ts"

/** What the sandbox is doing for one project, written at start so the command line can show it. */
export interface Snapshot {
  project: string
  time: number
  active: boolean
  problem?: string
  gaps?: string[]
  /** The variables commands do not get. Names only. */
  env?: Dropped[]
  /** Set unless the network is open. */
  network?: Network
  entries: Entry[]
}

const dir = (dataDir: string) => join(dataDir, "policy")
const file = (dataDir: string, project: string) => join(dir(dataDir), `${createHash("sha256").update(project).digest("hex").slice(0, 12)}.json`)

export function writeSnapshot(dataDir: string, snapshot: Snapshot): void {
  try {
    mkdirSync(dir(dataDir), { recursive: true, mode: 0o700 })
    writeFileSync(file(dataDir, snapshot.project), JSON.stringify(snapshot, null, 2) + "\n", { mode: 0o600 })
  } catch {}
}

export function removeSnapshot(dataDir: string, project: string): void {
  try {
    rmSync(file(dataDir, project), { force: true })
  } catch {}
}

export function readSnapshots(dataDir: string): Snapshot[] {
  let names: string[]
  try {
    names = readdirSync(dir(dataDir)).filter((name) => name.endsWith(".json"))
  } catch {
    return []
  }
  const snapshots: Snapshot[] = []
  for (const name of names) {
    try {
      snapshots.push(JSON.parse(readFileSync(join(dir(dataDir), name), "utf8")) as Snapshot)
    } catch {}
  }
  return snapshots.sort((a, b) => a.project.localeCompare(b.project))
}

const shorten = (path: string, home = homedir()) => (home && (path === home || path.startsWith(home + "/")) ? "~" + path.slice(home.length) : path)

const stamp = (time: number) => {
  const iso = new Date(time).toISOString()
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`
}

export function formatPolicy(snapshots: readonly Snapshot[], home = homedir()): string {
  return snapshots
    .map(({ project, time, active, problem, gaps = [], env = [], network, entries }) => {
      const width = Math.max("PATH".length, ...entries.map((entry) => shorten(entry.path, home).length))
      const state = active ? "running" : `not running${problem ? ` (${problem})` : ""}`
      const updated = time > 0 ? ` (as of ${stamp(time)})` : ""
      const rows = entries.length
        ? [`  ${"PATH".padEnd(width)}  ${"LEVEL".padEnd(10)}  SOURCE`, ...entries.map((entry) => `  ${shorten(entry.path, home).padEnd(width)}  ${entry.level.padEnd(10)}  ${entry.from}`)]
        : ["  no paths"]
      const envLines = env.length ? [`  env dropped (${env.length}):`, ...env.map(({ name, why }) => `    ${name} (${why})`)] : []
      return [
        `${shorten(project, home)}: sandbox ${state}${updated}`,
        ...rows,
        ...gaps.map((gap) => `  gap: ${gap}`),
        `  network: ${formatNetwork(network)}`,
        ...envLines,
      ].join("\n")
    })
    .join("\n\n")
}
