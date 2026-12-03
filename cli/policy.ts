import { DEFAULT_DATA_DIR } from "../src/audit/audit.ts"
import { formatPolicy, readSnapshots } from "../src/sandbox/snapshot.ts"

const USAGE = `usage: opencode-unattended policy [--project TEXT] [--data-dir PATH]

  --project   only projects whose directory contains TEXT
  --data-dir  data directory (default ${DEFAULT_DATA_DIR})

Shows what the sandbox protects in each project it has started in, as of the last start.`

const args = process.argv.slice(2)
if (args.includes("--help") || args.includes("-h")) {
  console.log(USAGE)
  process.exit(0)
}
const option = (name: string) => {
  const i = args.indexOf(name)
  return i === -1 ? undefined : args[i + 1]
}

const project = option("--project")
const snapshots = readSnapshots(option("--data-dir") ?? DEFAULT_DATA_DIR).filter((s) => !project || s.project.includes(project))
console.log(snapshots.length ? formatPolicy(snapshots) : 'no policy found: it is written when the plugin starts with "sandbox": { "enabled": true }')
