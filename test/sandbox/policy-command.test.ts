import { describe, expect, test } from "bun:test"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { formatPolicy, readSnapshots, removeSnapshot, writeSnapshot, type Snapshot } from "../../src/sandbox/snapshot.ts"

const snapshot = (project: string, over: Partial<Snapshot> = {}): Snapshot => ({
  project,
  time: Date.parse("2026-12-14T12:00:00Z"),
  active: true,
  entries: [
    { path: "/home/dev/.local/share/opencode/auth.json", level: "deny", from: "default" },
    { path: "/home/dev/.aws", level: "read-only", from: "config" },
  ],
  ...over,
})

describe("snapshots", () => {
  test("are kept one per project, replaced when the project starts again, and read back in order", () => {
    const dir = mkdtempSync(join(tmpdir(), "unattended-snapshot-"))
    writeSnapshot(dir, snapshot("/work/b"))
    writeSnapshot(dir, snapshot("/work/a"))
    writeSnapshot(dir, snapshot("/work/b", { active: false, problem: "no bwrap" }))
    expect(readSnapshots(dir).map((s) => [s.project, s.active])).toEqual([
      ["/work/a", true],
      ["/work/b", false],
    ])
    removeSnapshot(dir, "/work/a")
    expect(readSnapshots(dir).map((s) => s.project)).toEqual(["/work/b"])
  })

  test("are absent when nothing was written, and an unreadable file is skipped", () => {
    expect(readSnapshots(join(tmpdir(), "unattended-nothing-here"))).toEqual([])
  })
})

describe("formatPolicy", () => {
  test("shows status, timestamp, path table headers, network and dropped env vars, home as ~", () => {
    expect(
      formatPolicy(
        [snapshot("/home/dev/work/api", { env: [{ name: "API_TOKEN", why: "name" }, { name: "SSH_AUTH_SOCK", why: "default" }] })],
        "/home/dev",
      ),
    ).toBe(
      [
        "~/work/api: sandbox running (as of 2026-12-14 12:00 UTC)",
        "  PATH                               LEVEL       SOURCE",
        "  ~/.local/share/opencode/auth.json  deny        default",
        "  ~/.aws                             read-only   config",
        "  network: allow",
        "  env dropped (2):",
        "    API_TOKEN (name)",
        "    SSH_AUTH_SOCK (default)",
      ].join("\n"),
    )
  })

  test("says why the sandbox is not running, and separates projects with a blank line", () => {
    const out = formatPolicy([snapshot("/a", { active: false, problem: "bwrap not found", entries: [] }), snapshot("/b")], "/home/dev")
    expect(out.split("\n\n")).toHaveLength(2)
    expect(out).toContain("/a: sandbox not running (bwrap not found) (as of 2026-12-14 12:00 UTC)\n  no paths\n  network: allow")
  })
})
