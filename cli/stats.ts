import { DEFAULT_DATA_DIR, readEntries } from "../src/audit/audit.ts"
import { parseArgs, wantsHelp } from "./args.ts"
import { byJudge, formatActions, formatJudges, formatMonthly, monthly, parseWhen, summarize, top } from "../src/audit/stats.ts"

const USAGE = `usage: opencode-unattended stats [--since 180d] [--until DATE] [--project TEXT] [--top deny|error|ask] [--limit N] [--data-dir PATH]

  --since    window start: 30d, 4w, 12h, or a date like 2026-11-01 (default 180d)
  --until    window end, same forms; a date like 2026-11-01 includes the whole day (default now)
  --project  only entries whose directory contains TEXT
  --top      also list the most frequent denies, judge errors, or legacy asks
  --limit    show the N busiest actions, models and --top items (default 8, 10 for --top; 0 shows all)
  --data-dir data directory (default ${DEFAULT_DATA_DIR})`

const args = process.argv.slice(2)
if (wantsHelp(args)) {
  console.log(USAGE)
  process.exit(0)
}

try {
  const parsed = parseArgs(args, { values: ["--since", "--until", "--project", "--top", "--limit", "--data-dir"] })
  const option = parsed.value
  const now = Date.now()
  const dir = option("--data-dir") ?? DEFAULT_DATA_DIR
  const project = option("--project")
  const kind = option("--top")
  if (kind !== undefined && kind !== "ask" && kind !== "deny" && kind !== "error") {
    throw new Error(`--top must be deny, error or ask, not "${kind}"`)
  }
  const rawLimit = option("--limit")
  const limit = Number(rawLimit ?? 8)
  if (!Number.isInteger(limit) || limit < 0) throw new Error("--limit must be a whole number, 0 or more")
  const since = parseWhen(option("--since") ?? "180d", now)
  const until = option("--until") ? parseWhen(option("--until")!, now, { inclusive: true }) : now
  if (since > until) throw new Error("--since must be earlier than --until")

  const entries = readEntries(dir, { since, until }).filter((e) => !project || e.directory.includes(project))
  const stats = summarize(entries)
  const months = monthly(entries)
  const judges = byJudge(entries, limit)
  const topLimit = rawLimit !== undefined ? (limit === 0 ? Infinity : limit) : 10
  const ranked = kind ? top(entries, kind, topLimit) : undefined
  const range = `${new Date(since).toISOString().slice(0, 10)} to ${new Date(until).toISOString().slice(0, 10)}`

  if (entries.length === 0) {
    console.log(`no audit entries in ${dir} for ${range}${project ? ` matching project "${project}"` : ""}`)
  } else {
    const out = [`${range}${project ? `  project: ${project}` : ""}`, "", formatActions(stats.byAction, limit)]
    if (judges.length > 0) out.push("", formatJudges(judges, summarize(entries.filter((e) => e.judge !== undefined))))
    out.push("", formatMonthly(months, stats))
    if (ranked) out.push("", `top ${kind}:`, ...(ranked.length ? ranked.map((r) => `  ${String(r.count).padStart(4)}  ${r.label}`) : ["  none"]))
    console.log(out.join("\n"))
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exit(1)
}
