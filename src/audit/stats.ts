import { REASONS, monthLabel, type AuditEntry, type Effect, type Reason } from "./audit.ts"
import { parseDuration } from "../duration.ts"

export type Outcome = Effect | Reason

export interface ActionStats {
  action: string
  seen: number
  config: number
  sandbox: number
  /** Shell commands that ran inside the sandbox. */
  sandboxed: number
  /** Your config asked, so the plugin took over: the judge answered or the plugin fell back. */
  judged: number
  /** How many of them ended with you being prompted. Only entries from earlier versions, which could prompt. */
  asked: number
  denied: number
}

export interface Stats {
  seen: number
  config: number
  sandbox: number
  sandboxed: number
  judged: number
  prompted: number
  handled: number
  /** Over judged requests: the judge's verdicts, or the plugin's reason for deciding instead. */
  outcomes: Record<Outcome, number>
  latency: { p50: number; p95: number } | null
  byAction: ActionStats[]
}

const OUTCOMES: Outcome[] = ["allow", "ask", "deny", ...REASONS]

/** Reasons that mean the judge could not give an answer, so they are counted apart from its denies. */
const UNREVIEWED: readonly Reason[] = ["error", "unavailable", "unparsed", "unconfigured"]

const percentile = (sorted: number[], p: number) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))]!

export function summarize(entries: readonly AuditEntry[]): Stats {
  const outcomes = Object.fromEntries(OUTCOMES.map((o) => [o, 0])) as Stats["outcomes"]
  const actions = new Map<string, ActionStats>()
  const latencies: number[] = []
  let config = 0
  let sandbox = 0
  let sandboxed = 0
  let judged = 0
  let prompted = 0
  let handled = 0

  for (const entry of entries) {
    const row = actions.get(entry.action) ?? { action: entry.action, seen: 0, config: 0, sandbox: 0, sandboxed: 0, judged: 0, asked: 0, denied: 0 }
    actions.set(entry.action, row)
    row.seen++
    if (entry.effect === "ask") row.asked++
    else handled++
    if (entry.effect === "deny") row.denied++
    if (entry.sandboxed) {
      sandboxed++
      row.sandboxed++
    }

    if (entry.by === "config") {
      config++
      row.config++
    } else if (entry.by === "sandbox") {
      sandbox++
      row.sandbox++
    } else {
      judged++
      row.judged++
      if (entry.effect === "ask") prompted++
      const reason = entry.by === "plugin" ? entry.reason : undefined
      outcomes[reason && (entry.effect === "ask" || UNREVIEWED.includes(reason)) ? reason : entry.effect]++
      if (entry.latency !== undefined) latencies.push(entry.latency)
    }
  }

  latencies.sort((a, b) => a - b)
  return {
    seen: entries.length,
    config,
    sandbox,
    sandboxed,
    judged,
    prompted,
    handled,
    outcomes,
    latency: latencies.length ? { p50: percentile(latencies, 0.5), p95: percentile(latencies, 0.95) } : null,
    byAction: [...actions.values()].sort((a, b) => b.seen - a.seen || a.action.localeCompare(b.action)),
  }
}

export interface MonthStats {
  month: string
  stats: Stats
}

export function monthly(entries: readonly AuditEntry[]): MonthStats[] {
  const groups = new Map<string, AuditEntry[]>()
  for (const entry of entries) {
    const month = monthLabel(entry.time)
    const group = groups.get(month)
    if (group) group.push(entry)
    else groups.set(month, [entry])
  }
  return [...groups.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([month, group]) => ({ month, stats: summarize(group) }))
}

export interface JudgeStats {
  model: string
  provider?: string
  others?: true
  stats: Stats
}

const judgeLabel = ({ model, provider }: Pick<JudgeStats, "model" | "provider">) => (provider ? `${model} @ ${provider}` : model)

/** One summary per judge model and provider, most judged first. Beyond `limit`, the rest fold into an `others` row. */
export function byJudge(entries: readonly AuditEntry[], limit = 0): JudgeStats[] {
  const groups = new Map<string, { model: string; provider?: string; entries: AuditEntry[] }>()
  for (const entry of entries) {
    if (entry.judge === undefined) continue
    const key = `${entry.judge}\n${entry.provider ?? ""}`
    const group = groups.get(key) ?? { model: entry.judge, provider: entry.provider, entries: [] }
    group.entries.push(entry)
    groups.set(key, group)
  }
  const rows = [...groups.values()]
    .map(({ model, provider, entries }) => ({ model, ...(provider ? { provider } : {}), entries, stats: summarize(entries) }))
    .sort((a, b) => b.stats.judged - a.stats.judged || judgeLabel(a).localeCompare(judgeLabel(b)))
  const plain = ({ entries, ...row }: (typeof rows)[number]): JudgeStats => row

  if (limit <= 0 || rows.length <= limit + 1) return rows.map(plain)
  const rest = rows.slice(limit)
  return [
    ...rows.slice(0, limit).map(plain),
    { model: `others (${rest.length})`, others: true, stats: summarize(rest.flatMap((row) => row.entries)) },
  ]
}

export interface Ranked {
  label: string
  count: number
}

/** The most frequent asks or denies, or judge errors. A deny the plugin made because it could not review a request is an outage, not a decision, so `error` lists it and `deny` does not. */
export function top(entries: readonly AuditEntry[], kind: "ask" | "deny" | "error", limit = 10): Ranked[] {
  const counts = new Map<string, number>()
  const add = (label: string) => counts.set(label, (counts.get(label) ?? 0) + 1)
  const resource = (e: AuditEntry) => (e.action === "shell" ? "" : `${e.action} `) + e.resources.join(" ; ")

  for (const entry of entries) {
    if (kind === "error") {
      if (entry.reason === "error" || entry.reason === "unavailable") add(entry.error ?? "unknown error")
      else if (entry.reason === "unconfigured") add("judge not configured")
    } else if (entry.effect === kind && !(kind === "deny" && entry.by === "plugin" && entry.reason !== undefined && UNREVIEWED.includes(entry.reason))) {
      add(resource(entry))
    }
  }
  return [...counts.entries()]
    .map(([label, count]) => ({ label, count }))
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label))
    .slice(0, limit)
}

/** `30d`, `4w` and `12h` mean that long before `now`; anything else must be a date such as `2026-11-01`. With `inclusive`, a date-only string means the end of that UTC day. */
export function parseWhen(text: string, now: number, { inclusive = false }: { inclusive?: boolean } = {}): number {
  const trimmed = text.trim()
  const ago = parseDuration(trimmed)
  if (ago !== undefined) return now - ago
  const time = Date.parse(trimmed)
  if (Number.isNaN(time)) throw new Error(`cannot read "${text}": use 30d, 4w, 12h or a date like 2026-11-01`)
  return inclusive && /^\d{4}-\d{2}-\d{2}$/.test(trimmed) ? time + 86_400_000 - 1 : time
}

const rate = (part: number, whole: number) => (whole ? `${((part / whole) * 100).toFixed(1)}%` : "-")
const share = (part: number, whole: number) => (whole ? `${rate(part, whole)} (${part})` : "-")
const seconds = (ms: number) => `${(ms / 1000).toFixed(1)}s`
const cell = (value: string | number, width: number) => String(value).padStart(width)
const span = (text: string, width: number) => text.padStart(Math.floor((width + text.length) / 2)).padEnd(width)

const sumActions = (action: string, rows: readonly ActionStats[]): ActionStats =>
  rows.reduce(
    (sum, row) => ({
      ...sum,
      seen: sum.seen + row.seen,
      config: sum.config + row.config,
      sandbox: sum.sandbox + row.sandbox,
      sandboxed: sum.sandboxed + row.sandboxed,
      judged: sum.judged + row.judged,
      asked: sum.asked + row.asked,
      denied: sum.denied + row.denied,
    }),
    { action, seen: 0, config: 0, sandbox: 0, sandboxed: 0, judged: 0, asked: 0, denied: 0 },
  )

/** The busiest `limit` actions (0 for all), the rest folded into `others`, then a total. Handler and outcome shares are grouped separately, and optional columns appear only when present. */
export function formatActions(rows: readonly ActionStats[], limit = 8): string {
  const fold = limit > 0 && rows.length > limit + 1
  const shown = fold ? [...rows.slice(0, limit), sumActions(`others (${rows.length - limit})`, rows.slice(limit))] : [...rows]
  if (rows.length > 1) shown.push(sumActions("TOTAL", rows))

  const hasSandbox = rows.some((r) => r.sandbox > 0)
  const hasPrompted = rows.some((r) => r.asked > 0)
  const handlers: { header: string; pick: (a: ActionStats) => number }[] = [
    { header: "CONFIG", pick: (a) => a.config },
    { header: "JUDGED", pick: (a) => a.judged },
    ...(hasSandbox ? [{ header: "SANDBOX", pick: (a: ActionStats) => a.sandbox }] : []),
  ]
  const outcomes: { header: string; pick: (a: ActionStats) => number }[] = [
    { header: "DENIED", pick: (a) => a.denied },
    ...(hasPrompted ? [{ header: "PROMPTED", pick: (a: ActionStats) => a.asked }] : []),
  ]
  const columns = [...handlers, ...outcomes]
  const headers = ["REQUESTS", ...columns.map((c) => c.header)]

  const name = Math.max(6, ...shown.map((a) => a.action.length))
  const measure = rows.length > 1 ? (i: number) => (i === shown.length - 1 ? share : rate) : () => rate
  const body = shown.map((a, i) => {
    const show = measure(i)
    return [String(a.seen), ...columns.map((c) => show(c.pick(a), a.seen))]
  })
  const widths = headers.map((h, i) => Math.max(h.length, ...body.map((cells) => cells[i]!.length)) + 4)
  const row = (label: string, cells: string[]) => label.padEnd(name + 2) + cells.map((c, i) => c.padStart(widths[i]!)).join("")
  const handlerWidth = widths.slice(1, 1 + handlers.length).reduce((sum, width) => sum + width, 0)
  const outcomeWidth = widths.slice(1 + handlers.length).reduce((sum, width) => sum + width, 0)
  const groups = " ".repeat(name + 2 + widths[0]!) + span("% handled by", handlerWidth) + span("% outcome", outcomeWidth)

  const lines = [groups.trimEnd(), row("ACTION", headers), ...shown.map((a, i) => row(a.action, body[i]!))]
  const totalSandboxed = rows.reduce((sum, r) => sum + r.sandboxed, 0)
  if (totalSandboxed > 0) {
    const shell = rows.find((r) => r.action === "shell")
    const allowedShell = shell ? shell.seen - shell.denied - shell.asked : totalSandboxed
    lines.push(`sandboxed shell commands: ${totalSandboxed}/${allowedShell} allowed (${rate(totalSandboxed, allowedShell)})`)
  }
  return lines.join("\n")
}

const monthName = (month: string) => {
  const [year, number] = month.split("-").map(Number)
  return new Date(Date.UTC(year!, number! - 1, 1)).toLocaleString("en-US", { month: "short", year: "numeric", timeZone: "UTC" })
}

const latencyCells = (latency: Stats["latency"]) => [cell(latency ? seconds(latency.p50) : "-", 7), cell(latency ? seconds(latency.p95) : "-", 7)]

const failedOf = (o: Stats["outcomes"]) => o.error + o.unavailable + o.unconfigured + o.unparsed

/** One row per month, plus a `total` row when there is more than one. Shares of requests show their count in parentheses. */
export function formatMonthly(rows: readonly MonthStats[], total?: Stats): string {
  const lines: [string, Stats][] = rows.map(({ month, stats }) => [monthName(month), stats])
  if (total && rows.length > 1) lines.push(["TOTAL", total])

  const hasPrompted = lines.some(([, stats]) => stats.seen > stats.handled || stats.prompted > 0)
  const promptedShare = (stats: Stats) => share(stats.seen - stats.handled, stats.seen)
  const judgedShare = (stats: Stats) => share(stats.judged, stats.seen)

  const label = 9
  const seen = 8
  const asked = hasPrompted ? Math.max(8, ...lines.map(([, stats]) => promptedShare(stats).length)) + 3 : 0
  const judged = Math.max(7, ...lines.map(([, stats]) => judgedShare(stats).length)) + 3
  const allowed = 8
  const denied = 7
  const prompted = hasPrompted ? 9 : 0
  const failed = 7
  const p50 = 7
  const p95 = 7

  const lead = (width: number, header: string) => width - header.length
  const first = hasPrompted ? lead(asked, "PROMPTED") : lead(judged, "JUDGED")
  const reqSpan = hasPrompted ? asked + 1 + judged - first : judged - first
  const second = lead(allowed, "ALLOWED")
  const judgedSpan = allowed + 1 + denied + (hasPrompted ? 1 + prompted : 0) + 1 + failed - second
  const groups =
    " ".repeat(label + 1 + seen + 1 + first) +
    span("% of requests", reqSpan) +
    " " +
    " ".repeat(second) +
    span("% of judged", judgedSpan)
  const header = [
    "MONTH".padEnd(label),
    cell("REQUESTS", seen),
    ...(hasPrompted ? [cell("PROMPTED", asked)] : []),
    cell("JUDGED", judged),
    cell("ALLOWED", allowed),
    cell("DENIED", denied),
    ...(hasPrompted ? [cell("PROMPTED", prompted)] : []),
    cell("FAILED", failed),
    cell("P50", p50),
    cell("P95", p95),
  ]
  const line = (name: string, stats: Stats) => {
    const { outcomes: o, judged: n, latency } = stats
    return [
      name.padEnd(label),
      cell(stats.seen, seen),
      ...(hasPrompted ? [cell(promptedShare(stats), asked)] : []),
      cell(judgedShare(stats), judged),
      cell(rate(o.allow, n), allowed),
      cell(rate(o.deny, n), denied),
      ...(hasPrompted ? [cell(rate(stats.prompted, n), prompted)] : []),
      cell(rate(failedOf(o), n), failed),
      ...latencyCells(latency),
    ].join(" ")
  }
  return [groups.trimEnd(), header.join(" "), ...lines.map(([name, stats]) => line(name, stats))].join("\n")
}

/** Models grouped under their provider, busiest first, then `others`, and a `total` row when there is more than one row. */
export function formatJudges(rows: readonly JudgeStats[], total?: Stats): string {
  const title = "MODEL"
  const indent = "  "
  const folded = rows.find((row) => row.others)
  const byProvider = new Map<string, JudgeStats[]>()
  for (const row of rows.filter((row) => !row.others)) byProvider.set(row.provider ?? "", [...(byProvider.get(row.provider ?? "") ?? []), row])

  const groups = [...byProvider.entries()]
    .map(([provider, models]) => ({
      heading: provider || "UNKNOWN",
      unknown: !provider,
      total: models.reduce((sum, row) => sum + row.stats.judged, 0),
      models: [...models].sort((a, b) => b.stats.judged - a.stats.judged || a.model.localeCompare(b.model)),
    }))
    .sort((a, b) => Number(a.unknown) - Number(b.unknown) || b.total - a.total || a.heading.localeCompare(b.heading))

  const hasPrompted = rows.some((row) => row.stats.prompted > 0) || (total?.prompted ?? 0) > 0
  const width = Math.max(title.length, ...groups.flatMap((group) => group.models.map((row) => indent.length + row.model.length)), folded?.model.length ?? 0)
  const header = [
    title.padEnd(width),
    cell("JUDGED", 7),
    cell("ALLOWED", 8),
    cell("DENIED", 7),
    ...(hasPrompted ? [cell("PROMPTED", 9)] : []),
    cell("FAILED", 7),
    cell("P50", 7),
    cell("P95", 7),
  ]
  const line = (label: string, { outcomes: o, judged, prompted, latency }: Stats) =>
    [
      label.padEnd(width),
      cell(judged, 7),
      cell(rate(o.allow, judged), 8),
      cell(rate(o.deny, judged), 7),
      ...(hasPrompted ? [cell(rate(prompted, judged), 9)] : []),
      cell(rate(o.error + o.unavailable, judged), 7),
      ...latencyCells(latency),
    ].join(" ")

  const judgedSpan = 8 + 1 + 7 + (hasPrompted ? 1 + 9 : 0) + 1 + 7
  const label = (" ".repeat(width + 1 + 7 + 1) + span("% of judged", judgedSpan)).trimEnd()
  const lines = [label, header.join(" ")]
  for (const group of groups) {
    lines.push(group.heading)
    for (const row of group.models) lines.push(line(indent + row.model, row.stats))
  }
  if (folded) lines.push(line(folded.model, folded.stats))
  if (total && rows.length > 1) lines.push(line("TOTAL", total))
  return lines.join("\n")
}
