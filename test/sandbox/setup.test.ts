import { describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, realpathSync, mkdirSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { binDirs, gitFiles, startSandbox, gitDirs, unusable } from "../../src/sandbox/setup.ts"
import { createSandbox } from "../../src/sandbox/wrapper.ts"
import { GUARDED } from "../../src/sandbox/guard.ts"
import { readSnapshots } from "../../src/sandbox/snapshot.ts"

const SANDBOX = { enabled: true, filesystem: {}, env: [], network: "allow" as const }
const settings = (extra: Partial<Parameters<typeof startSandbox>[1]> = {}, dir = dataDir()) => ({ sandbox: SANDBOX, projects: {}, dataDir: dir, ...extra })

function host(tools: string[] = GUARDED) {
  const hooks: ((event: { shell: string }) => void)[] = []
  const disposed: string[] = []
  const editor = {
    get: (id: string) => (tools.includes(id) ? {} : undefined),
    update: () => {},
  }
  return {
    hooks,
    disposed,
    ctx: {
      location: { directory: "/work/app" },
      shell: {
        hook: async (_name: "create.before", callback: (event: { shell: string }) => void) => {
          hooks.push(callback)
          return { dispose: async () => void disposed.push("shell") }
        },
      },
      tool: {
        transform: async (callback: (editor: any) => void) => {
          callback(editor)
          return { dispose: async () => void disposed.push("tool") }
        },
      },
    },
  }
}

const dataDir = () => realpathSync(mkdtempSync(join(tmpdir(), "unattended-setup-")))

describe("when the sandbox cannot start", () => {
  const broken = async (tools?: string[]) => {
    const { ctx, hooks } = host(tools)
    const warnings: string[] = []
    const executed: Record<string, { execute: (input: unknown, context: unknown) => Promise<unknown> }> = {}
    ctx.tool.transform = async (callback: (editor: any) => void) => {
      callback({
        get: (id: string) => (tools ?? GUARDED).includes(id) ? {} : undefined,
        update: (id: string, update: (tool: any) => void) => {
          const tool = { execute: async () => "ran" }
          update(tool)
          executed[id] = tool
        },
      })
      return { dispose: async () => {} }
    }
    const started = await startSandbox(ctx, settings(), { warn: (m) => warnings.push(m), platform: "win32" })
    return { started, hooks, warnings, executed }
  }

  test("warns once with the cause, and says that nothing runs until it can", async () => {
    const { started, warnings } = await broken()
    expect(started.active).toBe(false)
    expect(warnings).toEqual([expect.stringContaining("the sandbox cannot start (the sandbox supports macOS and Linux, not win32). Shell commands and file tools are refused until it can.")])
  })

  test("every shell command is refused, with a message that tells the agent to stop, say why to the user and propose a fix", async () => {
    const { hooks } = await broken()
    expect(() => hooks[0]!({ shell: "/bin/zsh" })).toThrow(/Stop working now.*propose this fix.*sandbox\.enabled to false/s)
  })

  test("every file tool call is refused the same way, even for a path nobody protected", async () => {
    const { executed } = await broken()
    for (const id of GUARDED) await expect(executed[id]!.execute({ path: "/work/app/a.txt" }, {})).rejects.toThrow("Stop working now")
  })

  test("a project that is your home directory, or contains it, stops everything, because a policy for it would cover all of it", async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "unattended-home-")))
    for (const directory of [home, dirname(home), "/"]) {
      const { ctx, hooks } = host()
      ctx.location.directory = directory
      const warnings: string[] = []
      const started = await startSandbox(ctx, settings(), { warn: (m) => warnings.push(m), platform: process.platform, home })
      expect(started.active).toBe(false)
      expect(warnings[0]).toContain("which is your home directory or contains it")
      expect(() => hooks[0]!({ shell: "/bin/zsh" })).toThrow("Start OpenCode inside a project directory")
    }
  })
})

const works = (process.platform === "darwin" || process.platform === "linux") && createSandbox({ entries: [], dir: dataDir() }).probe() === undefined

describe("when it starts", () => {
  const dir = dataDir()

  test.skipIf(!works)("each shell command gets the wrapper for its own shell, and the registrations can be disposed", async () => {
    const { ctx, hooks, disposed } = host()
    const warnings: string[] = []
    const started = await startSandbox(ctx, settings({}, dir), { warn: (m) => warnings.push(m) })
    expect(started.active).toBe(true)
    expect(warnings).toEqual([])
    const zsh = { shell: "/bin/zsh" }
    const bash = { shell: "/bin/bash" }
    hooks[0]!(zsh)
    hooks[0]!(bash)
    expect(zsh.shell.startsWith(join(dir, "sandbox"))).toBe(true)
    expect(readFileSync(zsh.shell, "utf8")).toContain("/bin/zsh")
    expect(bash.shell).not.toBe(zsh.shell)
    await Promise.all(started.registrations.map((r) => r.dispose()))
    expect(disposed.sort()).toEqual(["shell", "tool"])
  })
})

describe("the environment commands get", () => {
  test("names of what is dropped, with why, go to the snapshot and out of each command's env, and no value is written anywhere", async () => {
    const dir = dataDir()
    const { ctx } = host()
    const env = { PATH: "/usr/bin:/bin", MY_TOKEN: "hunter2-value", FOO_ID: "1", PLAIN: "sk-abcdefghijklmnopqrstuv" }
    await startSandbox(ctx, settings({ sandbox: { ...SANDBOX, env: ["FOO_*"] } }, dir), { warn: () => {}, platform: "win32", env })
    expect(readSnapshots(dir)[0]!.env).toEqual([{ name: "FOO_ID", why: "config" }, { name: "MY_TOKEN", why: "name" }, { name: "PLAIN", why: "value" }])
    expect(JSON.stringify(readSnapshots(dir))).not.toContain("hunter2")
  })

  test.skipIf(!works)("the hook removes them from the env OpenCode hands it, and the wrapper unsets them", async () => {
    const dir = dataDir()
    const { ctx, hooks } = host()
    await startSandbox(ctx, settings({}, dir), { warn: () => {}, env: { PATH: process.env.PATH, MY_TOKEN: "x" } })
    const event = { shell: "/bin/sh", env: { KEEP: "1", OTHER_SECRET: "2" } as Record<string, string | undefined> }
    hooks[0]!(event)
    expect(event.env).toEqual({ KEEP: "1" })
    expect(readFileSync(event.shell, "utf8")).toContain("-u 'MY_TOKEN'")
  })

  test.skipIf(!works)("a credential that appears after the sandbox started is unset by the wrapper too", async () => {
    const dir = dataDir()
    const { ctx, hooks } = host()
    await startSandbox(ctx, settings({}, dir), { warn: () => {}, env: { PATH: process.env.PATH } })
    const event = { shell: "/bin/sh", env: { LATE_TOKEN: "x" } as Record<string, string | undefined> }
    hooks[0]!(event)
    expect(readFileSync(event.shell, "utf8")).toContain("-u 'LATE_TOKEN'")
  })

  test("the project's own entries keep or drop variables on top of the sandbox's", async () => {
    const dir = dataDir()
    const { ctx } = host()
    const env = { PATH: "/usr/bin", PROJECT_TOKEN: "a", OTHER_TOKEN: "b", CUSTOM_ID: "c" }
    const projects = { "/work": { filesystem: {}, env: ["!PROJECT_TOKEN", "CUSTOM_*"] }, "/elsewhere": { filesystem: {}, env: ["!OTHER_TOKEN"] } }
    await startSandbox(ctx, settings({ projects }, dir), { warn: () => {}, platform: "win32", env })
    expect(readSnapshots(dir)[0]!.env).toEqual([{ name: "CUSTOM_ID", why: "config" }, { name: "OTHER_TOKEN", why: "name" }])
  })
})

describe("the policy it starts with", () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "unattended-home-")))
  const started = async (extra: Parameters<typeof settings>[0], dir = dataDir(), platform: NodeJS.Platform = "win32") => {
    const { ctx } = host()
    await startSandbox(ctx, settings(extra, dir), { warn: () => {}, platform, home, env: {} })
    return readSnapshots(dir)
  }

  test("is written where the command line can read it, with each path, its level and where the level came from, and why the sandbox is not running", async () => {
    const dir = dataDir()
    const [snapshot] = await started({ sandbox: { ...SANDBOX, filesystem: { "~/.aws": "deny" } } }, dir)
    expect(snapshot).toMatchObject({ project: "/work/app", active: false, problem: expect.stringContaining("macOS and Linux") })
    expect(snapshot!.entries).toContainEqual({ path: join(home, ".aws"), level: "deny", from: "config" })
    expect(snapshot!.entries).toContainEqual({ path: join(home, ".local/share/opencode"), level: "deny", from: "default" })
    expect(snapshot!.entries).toContainEqual({ path: dir, level: "read-only", from: "default" })
    const rootIndex = snapshot!.entries.findIndex((e) => e.path === "/")
    const awsIndex = snapshot!.entries.findIndex((e) => e.path === join(home, ".aws"))
    expect(rootIndex).toBe(0)
    expect(awsIndex).toBeGreaterThan(rootIndex)
  })

  test("takes the entry of the project it is in, and no other", async () => {
    const [snapshot] = await started({
      projects: { "/work": { filesystem: { "${project}/.env": "deny" }, env: [] }, "/elsewhere": { filesystem: { "~/x": "deny" }, env: [] } },
    })
    expect(snapshot!.entries).toContainEqual({ path: "/work/app/.env", level: "deny", from: "project" })
    expect(snapshot!.entries.some((e) => e.path === join(home, "x"))).toBe(false)
  })

  test("a variable that does not exist stops it from starting, naming the variable", async () => {
    const { ctx } = host()
    await expect(startSandbox(ctx, settings({ sandbox: { ...SANDBOX, filesystem: { "${nope}/x": "deny" } } }), { warn: () => {}, platform: "win32" })).rejects.toThrow("unknown variable ${nope}")
  })

  test.skipIf(!works)("the guard is given the same policy, so a path the config makes read-only is refused to the tools that write", async () => {
    const edited: any = {}
    const { ctx } = host()
    ctx.tool.transform = async (callback: (editor: any) => void) => {
      callback({
        get: () => ({}),
        update: (id: string, update: (tool: any) => void) => {
          const tool = { execute: async () => "ran" }
          update(tool)
          edited[id] = tool
        },
      })
      return { dispose: async () => {} }
    }
    await startSandbox(ctx, settings({ sandbox: { ...SANDBOX, filesystem: { "/docs": "read-only" } } }), { warn: () => {} })
    expect(await edited.read.execute({ path: "/docs/a.md" }, {})).toBe("ran")
    await expect(edited.write.execute({ path: "/docs/a.md" }, {})).rejects.toThrow("is protected")
  })
})

const root = realpathSync(mkdtempSync(join(tmpdir(), "unattended-git-")))
const make = (...parts: string[]) => {
  const path = join(root, ...parts)
  mkdirSync(path, { recursive: true })
  return path
}

describe("binDirs", () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "unattended-bin-")))
  const project = join(home, "work", "app")
  for (const dir of [".local/bin", "work/app/node_modules/.bin", "elsewhere"]) mkdirSync(join(home, dir), { recursive: true })

  test("are the PATH directories, so the programs on them can run", () => {
    expect(binDirs(["/usr/bin", join(home, ".local/bin"), join(home, "elsewhere")].join(":"), home, project)).toEqual(["/usr/bin", join(home, ".local/bin"), join(home, "elsewhere")])
  })

  test("leave out the project's own, which stay writable, relative entries, the home directory itself and anything above it", () => {
    expect(binDirs([join(project, "node_modules/.bin"), "bin", home, dirname(home), "/", ""].join(":"), home, project)).toEqual([])
    expect(binDirs(undefined, home, project)).toEqual([])
  })
})

describe("gitFiles", () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "unattended-gitfiles-")))
  mkdirSync(join(home, "dots"))
  writeFileSync(join(home, "dots", "extra"), "[user]\n\tname = x\n")
  writeFileSync(join(home, ".gitconfig"), `[include]\n\tpath = ${join(home, "dots", "extra")}\n[core]\n\texcludesfile = ${join(home, "ignore")}\n`)

  test("are the global configuration, the files it includes, and the global ignore file", () => {
    expect(gitFiles(home, {}).sort()).toEqual([join(home, ".gitconfig"), join(home, "dots", "extra"), join(home, "ignore")].sort())
  })

  test("are empty when git has no global configuration", () => {
    expect(gitFiles(realpathSync(mkdtempSync(join(tmpdir(), "unattended-nogit-"))), {})).toEqual([])
  })
})

describe("gitDirs", () => {
  test("is the .git directory of a repository", () => {
    const repo = make("plain")
    make("plain", ".git")
    expect(gitDirs(repo)).toEqual([join(repo, ".git")])
  })

  test("finds the repository above a project that is a folder inside it", () => {
    const repo = make("outer")
    make("outer", ".git")
    expect(gitDirs(make("outer", "packages", "app"))).toEqual([join(repo, ".git")])
  })

  test("in a linked worktree, is the worktree's own directory and then the main repository's", () => {
    const main = make("main", ".git")
    const own = make("main", ".git", "worktrees", "wt")
    writeFileSync(join(own, "commondir"), "../..\n")
    const worktree = make("wt")
    writeFileSync(join(worktree, ".git"), `gitdir: ${own}\n`)
    expect(gitDirs(worktree)).toEqual([own, main])
  })

  test("in a submodule, is the directory its .git file names, which may be relative", () => {
    const modules = make("super", ".git", "modules", "lib")
    const sub = make("super", "lib")
    writeFileSync(join(sub, ".git"), "gitdir: ../.git/modules/lib\n")
    expect(gitDirs(sub)).toEqual([modules])
  })

  test("under the home directory, the search stops before it, so a repository in the home directory is not every project's", () => {
    const home = make("home")
    make("home", ".git")
    const project = make("home", "scratch", "app")
    expect(gitDirs(project, home)).toEqual([])
    expect(gitDirs(project)).toEqual([join(home, ".git")])
    make("home", "scratch", "app", ".git")
    expect(gitDirs(project, home)).toEqual([join(project, ".git")])
    expect(gitDirs(home, home)).toEqual([join(home, ".git")])
  })

  test("is empty outside a repository, and for a .git file that names nothing", () => {
    expect(gitDirs(make("none"))).toEqual([])
    const odd = make("odd")
    writeFileSync(join(odd, ".git"), "not a link")
    expect(gitDirs(odd)).toEqual([])
  })
})

describe("unusable", () => {
  test("tells the agent to stop, to tell the user what is wrong and to propose a fix, and says the user may turn the sandbox off", () => {
    const message = unusable("boom", "linux")
    expect(message).toContain("cannot run (boom)")
    expect(message).toContain("Stop working now")
    expect(message).toContain("propose this fix")
    expect(message).toContain("set sandbox.enabled to false")
    expect(message).toContain("the user's decision, not yours")
  })

  test("suggests the fix its cause calls for: install bubblewrap, allow user namespaces, or leave the sandbox OpenCode is already in", () => {
    expect(unusable("exec: bwrap: not found", "linux")).toContain("sudo apt install bubblewrap")
    expect(unusable("bwrap: No permissions to create new namespace", "linux")).toContain("apparmor_restrict_unprivileged_userns")
    expect(unusable("sandbox-exec: sandbox_apply: Operation not permitted", "darwin")).toContain("Start OpenCode outside it")
  })

  test("elsewhere it says where the sandbox runs, and an unknown Linux error says how to see more", () => {
    expect(unusable("x", "win32")).toContain("macOS and Linux only")
    expect(unusable("odd", "linux")).toContain("bwrap --dev-bind / / true")
  })
})
