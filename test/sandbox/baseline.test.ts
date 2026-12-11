import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { gitDirs } from "../../src/sandbox/setup.ts"
import { defaults, effective, resolve } from "../../src/sandbox/policy.ts"
import { dirs } from "../../src/sandbox/paths.ts"
import { createSandbox } from "../../src/sandbox/wrapper.ts"

const git = (cwd: string, ...args: string[]) =>
  spawnSync("git", ["-c", "commit.gpgsign=false", "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, encoding: "utf8" })

describe.skipIf(process.platform !== "darwin")("on macOS, with the default policy", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "unattended-baseline-")))
  const main = join(root, "main")
  const worktree = join(root, "trees", "wt")
  const elsewhere = join(root, "elsewhere")
  const dataDir = join(root, "data")
  for (const path of [main, join(root, "trees"), elsewhere, join(root, "home"), join(root, "scratch")]) mkdirSync(path, { recursive: true })
  git(main, "init", "-q")
  writeFileSync(join(main, "README"), "hello")
  git(main, "add", ".")
  git(main, "commit", "-qm", "init")
  git(main, "worktree", "add", "-q", worktree, "-b", "wt")

  const run = (project: string, command: string, files = {}) => {
    const where = dirs(project, { env: {}, home: join(root, "home"), temp: join(root, "scratch"), plugin: dataDir })
    const entries = effective(resolve({ defaults: defaults({ git: gitDirs(project) }), config: files }, where))
    const box = createSandbox({ entries, dir: join(dataDir, "sandbox") })
    const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" }
    const result = spawnSync(box.wrapper("/bin/zsh"), ["-c", command], { cwd: project, env, encoding: "utf8", timeout: 20_000 })
    return { out: result.stdout.trim(), err: result.stderr.trim(), status: result.status }
  }
  test("a command does not get the variables dropped, and does get the rest", () => {
    const where = dirs(main, { env: {}, home: join(root, "home"), temp: join(root, "scratch"), plugin: dataDir })
    const box = createSandbox({ entries: effective(resolve({ defaults: defaults({ git: gitDirs(main) }) }, where)), dir: join(dataDir, "sandbox"), drop: ["DECOY_TOKEN"] })
    const result = spawnSync(box.wrapper("/bin/zsh"), ["-c", 'echo "[$DECOY_TOKEN][$DECOY_KEPT]"'], { cwd: main, env: { ...process.env, DECOY_TOKEN: "decoy-secret", DECOY_KEPT: "fine" }, encoding: "utf8" })
    expect(result.stdout.trim()).toBe("[][fine]")
  })

  test("deny keeps a command off the network, even this machine's, and loopback leaves only this machine's", async () => {
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("served") })
    try {
      const where = dirs(main, { env: {}, home: join(root, "home"), temp: join(root, "scratch"), plugin: dataDir })
      const entries = effective(resolve({ defaults: defaults({ git: gitDirs(main) }) }, where))
      const reach = async (network: "allow" | "deny" | "loopback", url: string) => {
        const box = createSandbox({ entries, dir: join(dataDir, "sandbox"), network })
        const child = Bun.spawn([box.wrapper("/bin/zsh"), "-c", `/usr/bin/curl -s -m 3 ${url}`], { cwd: main, stdout: "pipe", stderr: "ignore" })
        const [out] = await Promise.all([new Response(child.stdout).text(), child.exited])
        return out
      }
      const local = `http://127.0.0.1:${server.port}/`
      expect(await reach("allow", local)).toBe("served")
      expect(await reach("deny", local)).toBe("")
      expect(await reach("loopback", local)).toBe("served")
      expect(await reach("loopback", "http://example.com/")).toBe("")
    } finally {
      server.stop(true)
    }
  })

  const committing = (message: string) => `git -c commit.gpgsign=false -c user.name=t -c user.email=t@example.com commit -qm ${message}`

  test("the project can be read, and writes land in the project and the scratch directory only", () => {
    expect(run(main, `cat ${elsewhere}/../main/README`).out).toBe("hello")
    expect(run(main, `echo a > ${main}/new.txt && echo b > ${join(root, "scratch")}/s.txt`).status).toBe(0)
    expect(run(main, `echo c > ${elsewhere}/out.txt`).status).not.toBe(0)
    expect(existsSync(join(elsewhere, "out.txt"))).toBe(false)
  })

  test("a directory nobody opened cannot be read, and is not there to list", () => {
    writeFileSync(join(elsewhere, "secret.txt"), "s3cret")
    expect(run(main, `cat ${elsewhere}/secret.txt`).status).not.toBe(0)
    expect(run(main, `ls ${elsewhere}`).status).not.toBe(0)
    expect(run(main, `cat ${elsewhere}/secret.txt`, { [elsewhere]: "read-only" }).out).toBe("s3cret")
  })

  test("the devices commands write to as a matter of course work, and the others cannot be written", () => {
    expect(run(main, "echo a > /dev/null; echo b >&2; echo c > /dev/stderr; echo d | tee /dev/stdout > /dev/null").status).toBe(0)
    expect(run(main, "echo x > /dev/random").status).not.toBe(0)
  })

  test("a repository can be committed to, and its hooks and config cannot be changed", () => {
    expect(run(main, `echo x > x.txt && git add x.txt && ${committing("x")}`).status).toBe(0)
    expect(run(main, `echo '#!/bin/sh' > .git/hooks/pre-commit`).status).not.toBe(0)
    expect(run(main, "git config core.sshCommand evil").status).not.toBe(0)
    expect(readFileSync(join(main, ".git", "config"), "utf8")).not.toContain("evil")
  })

  test("a linked worktree outside the project can be committed to, and the main repository's hooks and config cannot be changed", () => {
    expect(run(worktree, `echo w > w.txt && git add w.txt && ${committing("w")}`).status).toBe(0)
    expect(git(worktree, "log", "--oneline").stdout).toContain("w")
    expect(run(worktree, `echo '#!/bin/sh' > ${main}/.git/hooks/pre-commit`).status).not.toBe(0)
    expect(run(worktree, "git config core.sshCommand evil").status).not.toBe(0)
  })

  test("a path opened in the config can be written, and one denied there cannot be read", () => {
    writeFileSync(join(elsewhere, "key"), "SECRET")
    const files = { [elsewhere]: "read-write", [join(elsewhere, "key")]: "deny" } as const
    expect(run(main, `echo c > ${elsewhere}/out.txt`, files).status).toBe(0)
    expect(run(main, `cat ${elsewhere}/key`, files).out).not.toContain("SECRET")
  })

  test("a symbolic link opened inside a denied directory works, and the rest of the directory still does not", () => {
    const home = join(root, "home")
    mkdirSync(join(root, "dotfiles"), { recursive: true })
    writeFileSync(join(root, "dotfiles", "gitconfig"), "[user]")
    writeFileSync(join(home, "secret"), "SECRET")
    symlinkSync(join(root, "dotfiles", "gitconfig"), join(home, ".gitconfig"))
    const files = { [home]: "deny", [join(home, ".gitconfig")]: "read-only" } as const
    expect(run(main, `cat ${home}/.gitconfig`, files).out).toBe("[user]")
    expect(run(main, `echo x > ${home}/.gitconfig`, files).status).not.toBe(0)
    expect(run(main, `cat ${home}/secret`, files).out).not.toContain("SECRET")
  })

  test("setting / to read-write gives back the old behavior of writing anywhere", () => {
    expect(run(main, `echo d > ${elsewhere}/free.txt`, { "/": "read-write" }).status).toBe(0)
  })
})
