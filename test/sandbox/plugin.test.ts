import { describe, expect, test } from "bun:test"
import { mkdtempSync, realpathSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { readEntries } from "../../src/audit/audit.ts"
import plugin from "../../src/index.ts"
import { registerJudge } from "../../src/judge/judge.ts"
import { GUARDED } from "../../src/sandbox/guard.ts"
import { readSnapshots, writeSnapshot } from "../../src/sandbox/snapshot.ts"
import { createSandbox } from "../../src/sandbox/wrapper.ts"

registerJudge("always-allow", () => ({ id: "always-allow", decide: async () => ({ verdict: "allow", reason: "" }) }))

const dir = realpathSync(mkdtempSync(join(tmpdir(), "unattended-plugin-")))
const works = (process.platform === "darwin" || process.platform === "linux") && createSandbox({ entries: [], dir }).probe() === undefined

type Tool = { execute: (input: unknown, context?: unknown) => Promise<unknown> }

async function load(sandbox: unknown, given: Record<string, Tool> = {}, data = join(dir, String(Math.random()).slice(2))) {
  const tools: Record<string, Tool> = { ...Object.fromEntries(GUARDED.map((id) => [id, { execute: async () => {} }])), ...given }
  let evaluate!: (event: unknown) => Promise<void>
  const shellHooks: ((event: { shell: string }) => void)[] = []
  const ctx = {
    options: { judge: { provider: "always-allow" }, dataDir: data, sandbox },
    location: { directory: dir, project: { id: "p" } },
    permission: { hook: async (_: string, cb: typeof evaluate) => ((evaluate = cb), { dispose: async () => {} }) },
    tool: {
      hook: async () => ({ dispose: async () => {} }),
      transform: async (callback: (editor: unknown) => void) => {
        callback({ add: () => {}, get: (id: string) => tools[id], update: (id: string, update: (tool: unknown) => void) => tools[id] && update(tools[id]) })
        return { dispose: async () => {} }
      },
    },
    skill: { transform: async () => ({ dispose: async () => {} }) },
    shell: { hook: async (_: string, cb: (event: { shell: string }) => void) => (shellHooks.push(cb), { dispose: async () => {} }) },
    session: { context: async () => [] },
  }
  await plugin.setup(ctx as never)
  const run = (action: string, effect: "allow" | "ask" | "deny") => evaluate({ sessionID: "s", action, resources: ["x"], effect })
  return { run, shellHooks, data }
}

describe("the sandbox option", () => {
  test("off, the plugin leaves shell commands and the audit log as they were, and clears any stale snapshot for the project", async () => {
    const data = join(dir, String(Math.random()).slice(2))
    writeSnapshot(data, { project: dir, time: 1, active: true, entries: [] })
    const { run, shellHooks } = await load(undefined, {}, data)
    await run("shell", "allow")
    expect(shellHooks).toEqual([])
    expect(readEntries(data)).toMatchObject([{ action: "shell", by: "config" }])
    expect(readEntries(data)[0]).not.toHaveProperty("sandboxed")
    expect(readSnapshots(data)).toEqual([])
  })

  test.skipIf(!works)("on, a file tool call that reaches a protected path is refused and logged as the sandbox's, in its session", async () => {
    const secret = join(dir, "secret.txt")
    const ran: unknown[] = []
    const read: Tool = { execute: async (input: unknown, _context?: unknown) => void ran.push(input) }
    const { data } = await load({ enabled: true, filesystem: { [secret]: "deny" } }, { read })
    await expect(read.execute({ path: secret }, { sessionID: "ses_1" })).rejects.toThrow("is protected")
    await read.execute({ path: join(dir, "other.txt") }, { sessionID: "ses_1" })
    expect(ran).toEqual([{ path: join(dir, "other.txt") }])
    expect(readEntries(data)).toMatchObject([{ by: "sandbox", action: "read", resources: [secret], effect: "deny", sessionID: "ses_1", directory: dir }])
  })

  test.skipIf(!works)("on, shell commands are wrapped and the audit entries of those that ran, whoever allowed them, say so", async () => {
    const { run, shellHooks, data } = await load({ enabled: true })
    const event = { shell: "/bin/zsh" }
    shellHooks[0]!(event)
    expect(event.shell).not.toBe("/bin/zsh")

    await run("shell", "allow")
    await run("shell", "ask")
    await run("webfetch", "allow")
    await run("shell", "deny")
    expect(readEntries(data).map((e) => [e.action, e.by, e.effect, e.sandboxed])).toEqual([
      ["shell", "config", "allow", true],
      ["shell", "judge", "allow", true],
      ["webfetch", "config", "allow", undefined],
      ["shell", "config", "deny", undefined],
    ])
  })
})
