import { describe, expect, test } from "bun:test"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const index = join(import.meta.dir, "..", "..", "cli", "index.ts")

const scratch = () => mkdtempSync(join(tmpdir(), "unattended-cli-"))

function run(args: string[], cwd = scratch()) {
  const home = scratch()
  const result = Bun.spawnSync(["bun", index, ...args], { cwd, env: { PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: join(home, "config") }, stdout: "pipe", stderr: "pipe" })
  return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() }
}

describe("the command line", () => {
  test("names its commands, and refuses one it does not have", () => {
    expect(run(["--help"]).out).toContain("policy")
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

  test("stats says when there is nothing to report, and takes --name=value", () => {
    const dir = scratch()
    const result = run(["stats", `--data-dir=${dir}`, "--limit=3"])
    expect(result.code).toBe(0)
    expect(result.out).toContain("no audit entries")
  })

  test("policy says when no sandbox has started", () => {
    const result = run(["policy", "--data-dir", scratch()])
    expect(result.code).toBe(0)
    expect(result.out).toContain("no policy found")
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
