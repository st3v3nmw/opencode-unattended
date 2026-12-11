import { createHash } from "node:crypto"
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import type { Dropped } from "./env.ts"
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
  network?: string
  entries: Entry[]
}

const dir = (dataDir: string) => join(dataDir, "policy")

export function writeSnapshot(dataDir: string, snapshot: Snapshot): void {
  try {
    mkdirSync(dir(dataDir), { recursive: true, mode: 0o700 })
    const name = createHash("sha256").update(snapshot.project).digest("hex").slice(0, 12)
    writeFileSync(join(dir(dataDir), `${name}.json`), JSON.stringify(snapshot, null, 2) + "\n", { mode: 0o600 })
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

export function formatPolicy(snapshots: readonly Snapshot[], home = homedir()): string {
  return snapshots
    .map(({ project, active, problem, gaps = [], env = [], network, entries }) => {
      const width = Math.max(0, ...entries.map((entry) => shorten(entry.path, home).length))
      const state = active ? "running" : `not running${problem ? ` (${problem})` : ""}`
      const rows = entries.map((entry) => `  ${shorten(entry.path, home).padEnd(width)}  ${entry.level.padEnd(10)}  ${entry.from}`)
      return [`${shorten(project, home)}: sandbox ${state}`, ...(rows.length ? rows : ["  no paths"]), ...gaps.map((gap) => `  gap: ${gap}`), ...(network ? [`  network: ${network}`] : []), ...(env.length ? [`  env dropped: ${env.map(({ name, why }) => `${name} (${why})`).join(", ")}`] : [])].join("\n")
    })
    .join("\n\n")
}
