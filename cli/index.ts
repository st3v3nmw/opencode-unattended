#!/usr/bin/env bun
import { readFileSync } from "node:fs"

const USAGE = `usage: opencode-unattended <command> [options]

  stats     summarize the audit log
  suggest   propose permission rules from audit and session history
  policy    show what the sandbox protects, per project

Options:
  -v, --version  print the version
  -h, --help     show this help

Run a command with --help for its options.`

const commands: Record<string, () => Promise<unknown>> = {
  stats: () => import("./stats.ts"),
  suggest: () => import("./suggest.ts"),
  policy: () => import("./policy.ts"),
}

const name = process.argv[2]
if (!name || name === "--help" || name === "-h") {
  console.log(USAGE)
  process.exit(0)
}
if (name === "--version" || name === "-v") {
  const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }
  console.log(version)
  process.exit(0)
}
const load = commands[name]
if (!load) {
  console.error(`opencode-unattended: unknown command "${name}"\n\n${USAGE}`)
  process.exit(1)
}
process.argv.splice(2, 1)
await load()
