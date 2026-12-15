import { describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createWriter } from "../../src/audit/audit.ts"
import { writeSnapshot } from "../../src/sandbox/snapshot.ts"

const index = join(import.meta.dir, "..", "..", "cli", "index.ts")

const scratch = () => mkdtempSync(join(tmpdir(), "unattended-cli-"))

function run(args: string[], cwd = scratch()) {
  const home = scratch()
  const result = Bun.spawnSync(["bun", index, ...args], { cwd, env: { PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: join(home, "config") }, stdout: "pipe", stderr: "pipe" })
  return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() }
}

describe("the command line", () => {
  test("names its commands, prints version, and refuses unknown commands", () => {
    expect(run(["--help"]).out).toContain("policy")
    const { version } = JSON.parse(readFileSync(join(import.meta.dir, "..", "..", "package.json"), "utf8")) as { version: string }
    expect(run(["--version"])).toEqual({ code: 0, out: `${version}\n`, err: "" })
    expect(run(["-v"])).toEqual({ code: 0, out: `${version}\n`, err: "" })
    const unknown = run(["nope"])
    expect(unknown.code).toBe(1)
    expect(unknown.err).toContain('unknown command "nope"')
  })

  test.each(["stats", "suggest", "policy"])("%s refuses an option it does not have, and one with no value, with a message and a failing exit", (command) => {
    const unknown = run([command, "--bogus"])
    expect([unknown.code, unknown.err]).toEqual([1, "unknown option --bogus\n"])
    const missing = run([command, "--data-dir"])
    expect([missing.code, missing.err]).toEqual([1, "--data-dir needs a value\n"])
  })

  test("stats says when there is nothing to report, names --project, validates inverted ranges, and takes --name=value", () => {
    const dir = scratch()
    const result = run(["stats", `--data-dir=${dir}`, "--limit=3"])
    expect(result.code).toBe(0)
    expect(result.out).toContain("no audit entries")
    const filtered = run(["stats", `--data-dir=${dir}`, "--project", "api"])
    expect(filtered.out).toContain('matching project "api"')
    const inverted = run(["stats", `--data-dir=${dir}`, "--since", "2026-12-01", "--until", "2026-11-01"])
    expect(inverted.code).toBe(1)
    expect(inverted.err).toContain("--since must be earlier than --until")
  })

  test("stats --top respects --limit and prints --project without a date range header", () => {
    const dir = scratch()
    const write = createWriter(dir)
    const now = Date.now()
    for (const cmd of ["a", "b", "c"]) {
      write({ time: now, sessionID: "s", directory: "/work/api", action: "shell", resources: [cmd], effect: "deny", by: "judge", judge: "m", latency: 100 })
    }
    const result = run(["stats", "--data-dir", dir, "--top", "deny", "--limit", "2", "--project", "api"])
    expect(result.code).toBe(0)
    expect(result.out).toStartWith("project: api\n")
    expect(result.out).not.toMatch(/\d{4}-\d{2}-\d{2} to \d{4}-\d{2}-\d{2}/)
    const topLines = result.out.split("top deny:\n")[1]!.trim().split("\n")
    expect(topLines).toHaveLength(2)
  })

  test("policy says when no sandbox has started, and distinguishes an unmatched --project", () => {
    const dir = scratch()
    const empty = run(["policy", "--data-dir", dir])
    expect(empty.code).toBe(0)
    expect(empty.out).toContain("no policy found")
    writeSnapshot(dir, { project: "/work/api", time: Date.now(), active: true, entries: [] })
    const missed = run(["policy", "--data-dir", dir, "--project", "web"])
    expect(missed.code).toBe(0)
    expect(missed.out).toContain('no policy matches project "web"')
  })

  test("suggest runs for someone with no global config, rather than failing to read one", () => {
    const result = run(["suggest", "--data-dir", scratch(), "--no-history"])
    expect(result.err).toBe("")
    expect(result.code).toBe(0)
  })

  test("suggest still fails for a config that was named and is not there", () => {
    const result = run(["suggest", "--data-dir", scratch(), "--no-history", "--config", "/no/such/opencode.jsonc"])
    expect(result.code).toBe(1)
    expect(result.err).toContain("cannot read /no/such/opencode.jsonc")
  })
})
