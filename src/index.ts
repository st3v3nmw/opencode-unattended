import { Plugin } from "@opencode/plugin"
import { createApprover, type ReviewContext } from "./approver.ts"
import { createWriter, prune, readEntries, type ApproverEntry } from "./audit/audit.ts"
import { recentCommands } from "./suggest/history.ts"
import { createJudge, type Judge, type Request } from "./judge/judge.ts"
import "./judge/providers.ts"
import { lastUserMessages, recentToolCalls, userTurns } from "./judge/context.ts"
import { MAX_TRACKED, RECENT_TOOL_CALLS, RECENT_TOOL_CALL_CHARS, USER_MESSAGES, USER_MESSAGE_CHARS } from "./judge/limits.ts"

import { parseOptions, type Settings } from "./options.ts"
import { startSandbox } from "./sandbox/setup.ts"
import { removeSnapshot } from "./sandbox/snapshot.ts"
import { SUGGEST_SKILL } from "./suggest/skill.ts"
import { suggestTool } from "./suggest/tool.ts"

export default Plugin.define({
  id: "unattended",
  async setup(ctx) {
    let settings: Settings
    let judge: Judge
    try {
      settings = parseOptions(ctx.options, ctx.location.directory)
      judge = createJudge(settings.provider, settings.judge)
    } catch (error) {
      throw new Error(`opencode-unattended: ${error instanceof Error ? error.message : String(error)}`)
    }
    const { stopAfter, dataDir, auditLog } = settings
    const warning = judge.check?.()
    if (warning) console.warn(`opencode-unattended: ${warning}`)

    let sandboxed = false
    let audit: ((entry: ApproverEntry) => void) | undefined
    if (auditLog.enabled) {
      prune(dataDir)
      const write = createWriter(dataDir)
      audit = (entry) => write({ ...entry, directory: ctx.location.directory, ...(sandboxed && entry.action === "shell" && entry.effect === "allow" ? { sandboxed: true } : {}) })
    }

    if (!settings.sandbox.enabled) removeSnapshot(dataDir, ctx.location.directory)
    const sandbox = settings.sandbox.enabled
      ? await startSandbox(ctx as never, settings, {
          refused: (tool, hit, sessionID) =>
            audit?.({ time: Date.now(), sessionID, action: tool, resources: [hit], effect: "deny", by: "sandbox" }),
          onNetwork: ({ effect, host, port, reason }) =>
            audit?.({ time: Date.now(), sessionID: "", action: "network", resources: [`${host}:${port}`], effect, by: "sandbox", ...(reason ? { why: reason } : {}) }),
        })
      : undefined
    sandboxed = sandbox?.active ?? false

    const approver = createApprover({ judge, audit, stopAfter })
    /** Ends a review that is waiting out an outage when the plugin is disposed, instead of leaving it to run for half an hour. */
    const stopped = new AbortController()

    const lines = new Map<string, string>()
    /** Calls the evaluate hook has seen, so a denial it made isn't counted again as your config's. */
    const evaluated = new Map<string, true>()
    const seen = (id: string, action: string, resources: readonly string[]) => JSON.stringify([id, action, resources])
    const remember = <T>(map: Map<string, T>, id: string, value: T) => {
      map.set(id, value)
      if (map.size > MAX_TRACKED) map.delete(map.keys().next().value!)
    }
    const registrations: { dispose: () => Promise<void> }[] = [
      ...(sandbox?.registrations ?? []),
      await ctx.permission.hook("evaluate", async (event) => {
        if (event.source) remember(evaluated, seen(event.source.id, event.action, event.resources), true)
        if (event.effect !== "ask") {
          audit?.({
            time: Date.now(),
            sessionID: event.sessionID,
            action: event.action,
            resources: event.resources,
            effect: event.effect,
            by: "config",
          })
          return
        }
        const line = event.action === "shell" && event.source ? lines.get(event.source.id) : undefined
        const context: ReviewContext = await ctx.session.context({ sessionID: event.sessionID }).then(
          (all) => ({
            messages: lastUserMessages(all, USER_MESSAGES, USER_MESSAGE_CHARS),
            recent: recentToolCalls(all, event.source?.id, RECENT_TOOL_CALLS, RECENT_TOOL_CALL_CHARS),
            turn: userTurns(all),
          }),
          () => ({ messages: [], recent: [], unread: true }),
        )
        const review = await approver.review(event.sessionID, { action: event.action, resources: event.resources, line }, context, stopped.signal)
        event.effect = review.decision
        if (review.message) event.message = review.message
      }),
      // OpenCode does not run the evaluate hook for a request your rules deny, but it does report the failed call.
      await ctx.tool.hook("execute.after", (event) => {
        if (event.status !== "error") return
        const blocked = blockedBy(event.error)
        if (!blocked || evaluated.has(seen(event.id, blocked.permission, blocked.resources))) return
        audit?.({ time: Date.now(), sessionID: event.sessionID, action: blocked.permission, resources: blocked.resources, effect: "deny", by: "config" })
      }),
      await ctx.tool.hook("execute.before", (event) => {
        const command = (event.input as { command?: unknown } | null)?.command
        if (event.tool !== "shell" || typeof command !== "string") return
        remember(lines, event.id, command)
      }),
    ]

    if (auditLog.enabled) {
      const tool = suggestTool({
        entries: (since) => readEntries(dataDir, { since }),
        commands: (since) => recentCommands(ctx.session, since),
      })
      registrations.push(
        await ctx.tool.transform((editor) => editor.add(tool)),
        await ctx.skill.transform((editor) => editor.add(SUGGEST_SKILL as Parameters<typeof editor.add>[0])),
      )
    }

    return async () => {
      stopped.abort(new Error("opencode-unattended was disposed"))
      await Promise.all(registrations.map((r) => r.dispose()))
    }
  },
})

export interface Blocked {
  permission: string
  resources: string[]
}

export function blockedBy(error: unknown): Blocked | undefined {
  const inner = (error as { error?: unknown } | null)?.error as { _tag?: unknown; permission?: unknown; resources?: unknown } | null | undefined
  if (inner?._tag !== "Permission.BlockedError" || typeof inner.permission !== "string") return undefined
  const resources = Array.isArray(inner.resources) ? inner.resources.filter((r): r is string => typeof r === "string") : []
  return { permission: inner.permission, resources }
}
