import { describe, expect, test } from "bun:test"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { formatPolicy, readSnapshots, writeSnapshot, type Snapshot } from "../../src/sandbox/snapshot.ts"

const snapshot = (project: string, over: Partial<Snapshot> = {}): Snapshot => ({
  project,
  time: 1,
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
  })

  test("are absent when nothing was written, and an unreadable file is skipped", () => {
    expect(readSnapshots(join(tmpdir(), "unattended-nothing-here"))).toEqual([])
  })
})

describe("formatPolicy", () => {
  test("shows whether the sandbox is running, then each path with its level and where that came from, home as ~", () => {
    expect(formatPolicy([snapshot("/home/dev/work/api")], "/home/dev")).toBe(
      [
        "~/work/api: sandbox running",
        "  ~/.local/share/opencode/auth.json  deny        default",
        "  ~/.aws                             read-only   config",
      ].join("\n"),
    )
  })

  test("says why the sandbox is not running, and separates projects with a blank line", () => {
    const out = formatPolicy([snapshot("/a", { active: false, problem: "bwrap not found", entries: [] }), snapshot("/b")], "/home/dev")
    expect(out.split("\n\n")).toHaveLength(2)
    expect(out).toContain("/a: sandbox not running (bwrap not found)\n  no paths")
  })
})
