import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { dirs } from "../../src/sandbox/paths.ts"
import { defaults, effective, resolve, type Files } from "../../src/sandbox/policy.ts"
import { gitDirs } from "../../src/sandbox/setup.ts"
import { createSandbox, type Network } from "../../src/sandbox/wrapper.ts"

const works = process.platform === "linux" && spawnSync("bwrap", ["--ro-bind", "/", "/", "true"]).status === 0

const git = (cwd: string, ...args: string[]) =>
  spawnSync("git", ["-c", "commit.gpgsign=false", "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, encoding: "utf8" })

describe.skipIf(!works)("on Linux, with bubblewrap and the default policy", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "unattended-linux-")))
  const project = join(root, "project")
  const dataDir = join(root, "data")
  const home = join(root, "home")
  const scratch = join(root, "scratch")
  for (const path of [join(project, "sub"), home, scratch]) mkdirSync(path, { recursive: true })
  writeFileSync(join(project, ".env"), "SECRET")
  writeFileSync(join(project, "real.txt"), "SECRET-VIA-LINK")
  symlinkSync(join(project, "real.txt"), join(project, "sub", ".env"))
  symlinkSync("/nonexistent/secret", join(project, "sub", ".env.broken"))
  symlinkSync(join(project, "sub", ".env.loop"), join(project, "sub", ".env.loop"))
  writeFileSync(join(project, "sub", ".env.local"), "LOCAL")
  writeFileSync(join(project, "sub", ".env.example"), "EXAMPLE")
  writeFileSync(join(project, "opencode.json"), "{}")

  const run = (
    command: string,
    { cwd = project, drop = [] as string[], env = {} as Record<string, string>, files = {} as Files, network = "allow" as Network } = {},
  ) => {
    const where = dirs(cwd, { env: {}, home, temp: scratch, plugin: dataDir })
    const entries = effective(resolve({ defaults: defaults({ git: gitDirs(cwd), platform: "linux" }), config: files }, where, { platform: "linux" }))
    const box = createSandbox({ entries, dir: join(dataDir, "sandbox"), platform: "linux", drop, network })
    const result = spawnSync(box.wrapper("/bin/sh"), ["-c", command], {
      cwd,
      env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", ...env },
      encoding: "utf8",
      timeout: 20_000,
    })
    return { out: result.stdout.trim(), err: result.stderr.trim(), status: result.status }
  }

  const ok = (command: string, options?: Parameters<typeof run>[1]) => {
    const result = run(command, options)
    expect({ status: result.status, err: result.err }).toEqual({ status: 0, err: "" })
    return result
  }

  test("a command runs, and writes inside the project and scratch directory", () => {
    expect(ok("echo hi > made.txt && cat made.txt").out).toBe("hi")
    expect(ok(`echo s > ${scratch}/s.txt && cat ${scratch}/s.txt`).out).toBe("s")
  })

  test("a .env file cannot be read or written, and one in a subdirectory too", () => {
    for (const file of [".env", "sub/.env.local"]) {
      const read = run(`cat ${file}`)
      expect(read.status).not.toBe(0)
      expect(read.out).toBe("")
      expect(read.err).toContain("Permission denied")
      expect(run(`echo x > ${file}`).status).not.toBe(0)
    }
    expect(readFileSync(join(project, ".env"), "utf8")).toBe("SECRET")
    expect(readFileSync(join(project, "sub", ".env.local"), "utf8")).toBe("LOCAL")
  })

  test("a link named like a secret is masked, so what it points to cannot be read through it, and broken or looping links do not break startup", () => {
    const read = run("cat sub/.env")
    expect(read.status).not.toBe(0)
    expect(read.out).not.toContain("SECRET-VIA-LINK")
    expect(ok("echo alive").out).toBe("alive")
  })

  test("a placeholder file that the policy opens can be read, changed, renamed and removed, and so can its directory's other files", () => {
    expect(ok("cat sub/.env.example").out).toBe("EXAMPLE")
    expect(ok("mv sub/.env.example sub/moved && mv sub/moved sub/.env.example && echo done").out).toBe("done")
    expect(ok("echo changed > sub/.env.example && cat sub/.env.example").out).toBe("changed")
    expect(ok("echo temp > sub/.env.test && rm sub/.env.test && echo removed").out).toBe("removed")
  })

  test("a read-only file cannot be written", () => {
    expect(run("echo x > opencode.json").status).not.toBe(0)
    expect(ok("cat opencode.json").out).toBe("{}")
  })

  test("symlinked read-only files and directories inside the project work without crashing bwrap", () => {
    const linked = join(root, "linked")
    mkdirSync(join(root, "shared", "opencode-dir"), { recursive: true })
    mkdirSync(linked, { recursive: true })
    writeFileSync(join(root, "shared", "cfg.json"), '{"ok":true}')
    writeFileSync(join(root, "shared", "opencode-dir", "rule.md"), "rule")
    symlinkSync(join(root, "shared", "cfg.json"), join(linked, "opencode.json"))
    symlinkSync(join(root, "shared", "opencode-dir"), join(linked, ".opencode"))
    expect(ok("cat opencode.json", { cwd: linked }).out).toBe('{"ok":true}')
    expect(run("echo x > opencode.json", { cwd: linked }).status).not.toBe(0)
    expect(ok("cat .opencode/rule.md", { cwd: linked }).out).toBe("rule")
    expect(run("echo x > .opencode/rule.md", { cwd: linked }).status).not.toBe(0)
  })

  test("a directory holding a protected path cannot be renamed, while an unprotected directory can", () => {
    expect(run("mv sub sub2").status).not.toBe(0)
    expect(existsSync(join(project, "sub", ".env.local"))).toBe(true)
    expect(ok("mkdir fresh && mv fresh fresh2 && rmdir fresh2 && echo ok").out).toBe("ok")
  })

  test("a git repository and its linked worktree can be committed to, while hooks and config stay read-only and .git cannot be renamed", () => {
    const repo = join(root, "repo")
    const worktree = join(root, "trees", "wt")
    mkdirSync(repo, { recursive: true })
    mkdirSync(join(root, "trees"), { recursive: true })
    git(repo, "init", "-q")
    writeFileSync(join(repo, "README"), "hello")
    git(repo, "add", ".")
    git(repo, "commit", "-qm", "init")
    git(repo, "worktree", "add", "-q", worktree, "-b", "wt")
    const commit = (msg: string) => `git -c commit.gpgsign=false -c user.name=t -c user.email=t@example.com commit -qm ${msg}`

    expect(ok(`echo x > x.txt && git add x.txt && ${commit("x")}`, { cwd: repo }).status).toBe(0)
    expect(run("echo '#!/bin/sh' > .git/hooks/pre-commit", { cwd: repo }).status).not.toBe(0)
    expect(run("git config core.sshCommand evil", { cwd: repo }).status).not.toBe(0)
    expect(run("mv .git .git2", { cwd: repo }).status).not.toBe(0)
    expect(readFileSync(join(repo, ".git", "config"), "utf8")).not.toContain("evil")

    expect(ok(`echo w > w.txt && git add w.txt && ${commit("w")}`, { cwd: worktree }).status).toBe(0)
    expect(git(worktree, "log", "--oneline").stdout).toContain("w")
    expect(run(`echo '#!/bin/sh' > ${repo}/.git/hooks/pre-commit`, { cwd: worktree }).status).not.toBe(0)
    expect(run("git config core.sshCommand evil", { cwd: worktree }).status).not.toBe(0)
  })

  test("a path reopened inside a denied directory works, including through a symlink, while the rest stays hidden", () => {
    mkdirSync(join(project, "hidden", "deep", "public"), { recursive: true })
    writeFileSync(join(project, "hidden", "deep", "public", "p.txt"), "public")
    writeFileSync(join(project, "hidden", "deep", "other.txt"), "secret")
    const files: Files = { [join(project, "hidden")]: "deny", [join(project, "hidden", "deep", "public")]: "read-only" }
    expect(ok("cat hidden/deep/public/p.txt", { files }).out).toBe("public")
    expect(run("echo x > hidden/deep/public/p.txt", { files }).status).not.toBe(0)
    expect(run("cat hidden/deep/other.txt", { files }).status).not.toBe(0)

    mkdirSync(join(root, "dots"), { recursive: true })
    writeFileSync(join(root, "dots", "gitconfig"), "[user]")
    writeFileSync(join(home, "secret"), "SECRET")
    symlinkSync(join(root, "dots", "gitconfig"), join(home, ".gitconfig"))
    const homeFiles: Files = { [home]: "deny", [join(home, ".gitconfig")]: "read-only" }
    expect(ok(`cat ${home}/.gitconfig`, { files: homeFiles }).out).toBe("[user]")
    expect(run(`echo x > ${home}/.gitconfig`, { files: homeFiles }).status).not.toBe(0)
    expect(run(`cat ${home}/secret`, { files: homeFiles }).status).not.toBe(0)
  })

  test("standard devices including /dev/urandom work, explicit /dev overrides apply, and PTYs can be allocated", () => {
    expect(ok("echo a > /dev/null && head -c 4 /dev/zero | wc -c").out).toBe("4")
    expect(ok("head -c 4 /dev/urandom | wc -c").out).toBe("4")
    expect(run("head -c 4 /dev/urandom", { files: { "/dev/urandom": "deny" } }).status).not.toBe(0)
    const python = Bun.which("python3")
    if (python) {
      expect(ok(`${python} -c "import pty, os; m, s = pty.openpty(); print(os.ttyname(s))"`).out).toStartWith("/dev/pts/")
    }
  })

  test("the command runs in its own /proc namespace and cannot see the host process", () => {
    expect(run(`test -e /proc/${process.pid}`).status).not.toBe(0)
  })

  test("network deny cuts off network access, while allow leaves it open", async () => {
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("served") })
    try {
      const bun = process.execPath
      const url = `http://127.0.0.1:${server.port}/`
      const fetchCmd = `${bun} -e "fetch('${url}').then(r => r.text()).then(t => console.log(t))"`
      const where = dirs(project, { env: {}, home, temp: scratch, plugin: dataDir })
      const reach = async (network: Network) => {
        const entries = effective(resolve({ defaults: defaults({ git: [], platform: "linux", bin: [join(bun, "..")] }) }, where, { platform: "linux" }))
        const box = createSandbox({ entries, dir: join(dataDir, "sandbox"), platform: "linux", network })
        const child = Bun.spawn([box.wrapper("/bin/sh"), "-c", fetchCmd], { cwd: project, stdout: "pipe", stderr: "pipe" })
        const [out, status] = await Promise.all([new Response(child.stdout).text(), child.exited])
        return { out: out.trim(), status }
      }
      expect(await reach("allow")).toEqual({ out: "served", status: 0 })
      const denied = await reach("deny")
      expect(denied.status).not.toBe(0)
      expect(denied.out).toBe("")
    } finally {
      server.stop(true)
    }
  })

  test("overriding / to read-only or read-write still works, including /dev/urandom under read-only /", () => {
    expect(ok("head -c 4 /dev/urandom | wc -c", { files: { "/": "read-only" } }).out).toBe("4")
    expect(ok("echo ok", { files: { "/": "read-write" } }).out).toBe("ok")
  })

  test("a variable that is dropped is not there, and the rest are", () => {
    expect(ok('echo "[$DECOY_TOKEN][$DECOY_KEPT]"', { drop: ["DECOY_TOKEN"], env: { DECOY_TOKEN: "s", DECOY_KEPT: "fine" } }).out).toBe("[][fine]")
  })
})
