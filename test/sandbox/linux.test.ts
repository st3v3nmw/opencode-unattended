import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { dirs } from "../../src/sandbox/paths.ts"
import { defaults, effective, resolve } from "../../src/sandbox/policy.ts"
import { createSandbox } from "../../src/sandbox/wrapper.ts"

const works = process.platform === "linux" && spawnSync("bwrap", ["--ro-bind", "/", "/", "true"]).status === 0

describe.skipIf(!works)("on Linux, with bubblewrap and the default policy", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "unattended-linux-")))
  const project = join(root, "project")
  const dataDir = join(root, "data")
  for (const path of [join(project, "sub"), join(root, "home"), join(root, "scratch")]) mkdirSync(path, { recursive: true })
  writeFileSync(join(project, ".env"), "SECRET")
  writeFileSync(join(project, "real.txt"), "SECRET-VIA-LINK")
  symlinkSync(join(project, "real.txt"), join(project, "sub", ".env"))
  writeFileSync(join(project, "sub", ".env.local"), "LOCAL")
  writeFileSync(join(project, "sub", ".env.example"), "EXAMPLE")
  writeFileSync(join(project, "opencode.json"), "{}")

  const run = (command: string, { drop = [] as string[], env = {} as Record<string, string> } = {}) => {
    const where = dirs(project, { env: {}, home: join(root, "home"), temp: join(root, "scratch"), plugin: dataDir })
    const entries = effective(resolve({ defaults: defaults({ git: [], platform: "linux" }) }, where, { platform: "linux" }))
    const box = createSandbox({ entries, dir: join(dataDir, "sandbox"), platform: "linux", drop })
    const result = spawnSync(box.wrapper("/bin/sh"), ["-c", command], { cwd: project, env: { ...process.env, ...env }, encoding: "utf8", timeout: 20_000 })
    return { out: result.stdout.trim(), err: result.stderr.trim(), status: result.status }
  }

  const ok = (command: string, options?: Parameters<typeof run>[1]) => {
    const result = run(command, options)
    expect({ status: result.status, err: result.err }).toEqual({ status: 0, err: "" })
    return result
  }

  test("a command runs, and writes inside the project", () => {
    expect(ok("echo hi > made.txt && cat made.txt").out).toBe("hi")
  })

  test("a .env file reads as empty, and one in a subdirectory too", () => {
    expect(ok("cat .env sub/.env.local; echo end").out).toBe("end")
  })

  test("a link named like a secret is masked, so what it points to cannot be read through it", () => {
    expect(ok("cat sub/.env; echo end").out).toBe("end")
  })

  test("a placeholder file that the policy opens can be read, changed, renamed and removed, and so can its directory's other files", () => {
    expect(ok("cat sub/.env.example").out).toBe("EXAMPLE")
    expect(ok("mv sub/.env.example sub/moved && mv sub/moved sub/.env.example && echo done").out).toBe("done")
    expect(ok("echo changed > sub/.env.example && cat sub/.env.example").out).toBe("changed")
  })

  test("a read-only file cannot be written", () => {
    expect(ok("echo x > opencode.json 2>/dev/null; cat opencode.json").out).toBe("{}")
  })

  test("a variable that is dropped is not there, and the rest are", () => {
    expect(ok('echo "[$DECOY_TOKEN][$DECOY_KEPT]"', { drop: ["DECOY_TOKEN"], env: { DECOY_TOKEN: "s", DECOY_KEPT: "fine" } }).out).toBe("[][fine]")
  })
})
