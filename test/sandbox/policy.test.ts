import { describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { split, dirs } from "../../src/sandbox/paths.ts"
import { canonical, compare, covers, defaults, effective, holdsDenied, levelOf, resolve, within, type Entry, type Layers } from "../../src/sandbox/policy.ts"

// A real directory, because paths are compared as the kernel sees them, and a made-up /home is not the same everywhere.
const root = realpathSync(mkdtempSync(join(tmpdir(), "unattended-policy-")))
const home = join(root, "home")
const project = join(root, "work", "app")
mkdirSync(project, { recursive: true })
mkdirSync(home)
const where = dirs(project, { env: {}, home, temp: join(root, "tmp") })
const dataDir = join(home, ".local", "state", "opencode-unattended")

const entry = (path: string, level: Entry["level"], from: Entry["from"] = "config"): Entry => ({ path, level, from })
const levels = (entries: Entry[]) => Object.fromEntries(entries.map((e) => [e.path, e.level]))

describe("defaults", () => {
  test("hold the providers' keys, and what runs your session, out of reach", () => {
    const files = defaults()
    expect(files["${data}/opencode"]).toBe("deny")
    expect(files["${data}/opencode/tool-output"]).toBe("read-only")
    expect(files["${config}/opencode"]).toBe("read-only")
    expect(files["${project}/opencode.jsonc"]).toBe("read-only")
    expect(files["${project}/.opencode"]).toBe("read-only")
    expect(files["${cache}/opencode/bin"]).toBe("read-only")
    expect(files["${plugin}"]).toBe("read-only")
  })

  test("open nothing but what programs need to run, and write in the project and the places commands keep scratch files", () => {
    const files = defaults({ platform: "linux" })
    expect(files["/"]).toBe("deny")
    for (const path of ["/usr", "/bin", "/etc"]) expect(files[path]).toBe("read-only")
    expect(defaults({ platform: "darwin" })["/System"]).toBe("read-only")
    expect(defaults({ platform: "darwin" })["/Applications/Xcode.app"]).toBe("read-only")
    expect(defaults({ platform: "darwin" })["/dev/ttys*"]).toBe("read-write")
    expect(files["/dev/ttys*"]).toBeUndefined()
    expect(files["/dev/urandom"]).toBe("read-only")
    expect(files["/proc"]).toBeUndefined()
    for (const path of ["${project}", "${temp}", "/tmp", "${cache}", "/dev/null", "/dev/tty"]) expect(files[path]).toBe("read-write")
    expect(files["/dev"]).toBeUndefined()
    expect(files["${home}/Library/Caches"]).toBeUndefined()
    expect(defaults({ platform: "darwin" })["${home}/Library/Caches"]).toBe("read-write")
  })

  test("deny .env and .env.local anywhere in the project, and open the files that hold placeholders and local values", () => {
    const entries = effective(resolve({ defaults: defaults() }, where))
    const at = (name: string) => levelOf(join(project, name), entries)
    for (const name of [".env", ".env.local", ".env.production", "api/.env", "api/.env.local"]) expect(at(name)).toBe("deny")
    for (const name of [".env.example", ".env.sample", ".env.template", ".env.test", "api/.env.test"]) expect(at(name)).toBe("read-write")
  })

  test("deny the home directory, where credentials live, and open what the programs there need", () => {
    const files = defaults({ bin: ["/h/.local/bin"], gitFiles: ["/h/.gitconfig-extra"] })
    expect(files["${home}"]).toBe("deny")
    expect(files["${home}/.cargo/registry"]).toBe("read-write")
    expect(files["${home}/.cargo"]).toBeUndefined()
    expect(files["/h/.local/bin"]).toBe("read-only")
    expect(files["/h/.gitconfig-extra"]).toBe("read-only")
  })

  test("open the git directories for a commit, and keep hooks and config, which make git run programs, read-only", () => {
    const files = defaults({ git: ["/main/.git/worktrees/wt", "/main/.git"] })
    expect(files["/main/.git/worktrees/wt"]).toBe("read-write")
    expect(files["/main/.git"]).toBe("read-write")
    for (const dir of ["/main/.git/worktrees/wt", "/main/.git"]) {
      for (const name of ["hooks", "config", "config.worktree"]) expect(files[`${dir}/${name}`]).toBe("read-only")
    }
  })
})

describe("within", () => {
  test("is true for the root itself and anything below it, and not for a sibling with a longer name", () => {
    expect(within("/a/b", "/a/b")).toBe(true)
    expect(within("/a/b/c", "/a/b")).toBe(true)
    expect(within("/a/bc", "/a/b")).toBe(false)
    expect(within("/a", "/a/b")).toBe(false)
    expect(within("/a/b", "/")).toBe(true)
  })
})

describe("within, on macOS", () => {
  test("ignores case when told to, and still stops at a name that only starts the same", () => {
    expect(within("/Users/Dev/.AWS/config", "/users/dev/.aws", true)).toBe(true)
    expect(within("/USERS/DEV/.AWS", "/users/dev/.aws", true)).toBe(true)
    expect(within("/Users/Dev/.AWSX", "/users/dev/.aws", true)).toBe(false)
    expect(within("/Users/Dev/.AWS/config", "/users/dev/.aws")).toBe(false)
  })

  test("entries made for macOS apply whatever the case of the path asked about, and others do not", () => {
    const layers = { defaults: { "${project}/opencode.json": "read-only", "${home}/.aws": "deny" } as const }
    const mac = resolve(layers, where, { platform: "darwin" })
    expect(levelOf(join(project, "OPENCODE.JSON"), mac)).toBe("read-only")
    expect(levelOf(join(home, ".AWS", "config"), mac)).toBe("deny")
    const linux = resolve(layers, where, { platform: "linux" })
    expect(levelOf(join(project, "OPENCODE.JSON"), linux)).toBe("read-write")
  })
})

describe("canonical", () => {
  test("follows symbolic links, including through a path that does not exist yet", () => {
    mkdirSync(join(root, "keys"), { recursive: true })
    writeFileSync(join(root, "keys", "a"), "")
    symlinkSync(join(root, "keys"), join(root, "keys-link"))
    expect(canonical(join(root, "keys-link", "a"))).toBe(join(root, "keys", "a"))
    expect(canonical(join(root, "keys-link", "new", "deep"))).toBe(join(root, "keys", "new", "deep"))
    expect(canonical("/nonexistent/deep/path")).toBe("/nonexistent/deep/path")
  })
})

describe("resolve", () => {
  const base = { defaults: { "${data}/opencode/auth.json": "deny", "~/.aws": "deny" } as const }

  test("starts from the defaults, with each key as a path", () => {
    expect(resolve(base, where, { platform: "linux" })).toEqual([
      entry(join(home, ".local/share/opencode/auth.json"), "deny", "default"),
      entry(join(home, ".aws"), "deny", "default"),
    ])
  })

  test("your config adds to them, and a path named again takes the later level and says where it came from", () => {
    const entries = resolve({ ...base, config: { "~/.aws": "read-only", "~/.ssh": "deny" } }, where, { platform: "linux" })
    expect(entries).toContainEqual(entry(join(home, ".aws"), "read-only", "config"))
    expect(entries).toContainEqual(entry(join(home, ".ssh"), "deny", "config"))
    expect(entries).toContainEqual(entry(join(home, ".local/share/opencode/auth.json"), "deny", "default"))
  })

  test("${project} is the project, and a relative path is taken from it", () => {
    const entries = resolve({ defaults: {}, config: { "${project}/.env": "deny", ".git/hooks": "read-only" } }, where)
    expect(levels(entries)).toEqual({ [join(project, ".env")]: "deny", [join(project, ".git/hooks")]: "read-only" })
  })

  test("the project entry that names the deepest directory holding the project goes last", () => {
    const layers: Layers = {
      defaults: {},
      config: { "${project}/.env": "deny" },
      projects: {
        [join(root, "work")]: { "${project}/.env": "read-only", "${project}/a": "deny" },
        [join(root, "work", "app")]: { "${project}/.env": "read-write" },
        [join(root, "elsewhere")]: { "${project}/z": "deny" },
      },
    }
    const entries = resolve(layers, where, { platform: "linux" })
    expect(entries).toEqual([entry(join(project, ".env"), "read-write", "project")])
  })

  test("no project entry applies when none names a directory around the project", () => {
    const entries = resolve({ defaults: {}, config: { "~/x": "deny" }, projects: { [join(root, "else")]: { "~/y": "deny" } } }, where)
    expect(levels(entries)).toEqual({ [join(home, "x")]: "deny" })
  })

  test("a variable that does not exist fails with its name", () => {
    expect(() => resolve({ defaults: {}, config: { "${nope}/x": "deny" } }, where)).toThrow("unknown variable ${nope}")
  })
})

describe("effective", () => {
  test("lists the shallowest entry first, so a deeper one is applied after the one around it", () => {
    const entries = [entry("/a/b/c", "read-write"), entry("/a/b", "deny"), entry("/a", "read-only"), entry("/z", "deny")]
    expect(effective(entries).map((e) => e.path)).toEqual(["/a", "/z", "/a/b", "/a/b/c"])
  })

  test("leaves out a read-write entry with nothing restricted around it, which says only what is already so", () => {
    expect(effective([entry("/a/b", "read-write"), entry("/a", "read-write"), entry("/x", "deny")]).map((e) => e.path)).toEqual(["/x"])
    expect(effective([entry("/a/b", "read-write"), entry("/a", "deny")]).map((e) => e.path)).toEqual(["/a", "/a/b"])
  })
})

describe("levelOf", () => {
  const entries = [entry("/a", "deny"), entry("/a/b", "read-only"), entry("/a/b/c", "read-write"), entry("/ab", "read-only")]

  test("is the level of the deepest entry around the path", () => {
    expect(levelOf("/a/x", entries)).toBe("deny")
    expect(levelOf("/a/b", entries)).toBe("read-only")
    expect(levelOf("/a/b/x", entries)).toBe("read-only")
    expect(levelOf("/a/b/c/d", entries)).toBe("read-write")
    expect(levelOf("/ab/x", entries)).toBe("read-only")
  })
})

describe("holdsDenied", () => {
  const entries = [entry("/a/keys", "deny"), entry("/b/docs", "read-only")]

  test("is true for a directory with a denied entry inside it, and not for the entry itself or anything else", () => {
    expect(holdsDenied("/a", entries)).toBe(true)
    expect(holdsDenied("/", entries)).toBe(true)
    expect(holdsDenied("/a/keys", entries)).toBe(false)
    expect(holdsDenied("/b", entries)).toBe(false)
    expect(holdsDenied("/c", entries)).toBe(false)
  })
})

describe("patterns", () => {
  const pattern = (text: string, level: Entry["level"], from: Entry["from"] = "config"): Entry => {
    const { prefix, rest } = split(text)
    return { path: text, level, from, glob: { prefix, rest, insensitive: false } }
  }

  test("a key with a wildcard becomes a pattern with its fixed part as the kernel sees it, and without one stays a path", () => {
    const entries = resolve({ defaults: {}, config: { "${project}/**/.env": "deny", "~/.ssh/id_*": "deny", "~/.aws": "deny" } }, where)
    expect(entries.find((e) => e.path === join(project, "**/.env"))).toMatchObject({ level: "deny", glob: { prefix: project, rest: ["**", ".env"] } })
    expect(entries.find((e) => e.path === join(home, ".ssh/id_*"))?.glob).toMatchObject({ prefix: join(home, ".ssh"), rest: ["id_*"] })
    expect(entries.find((e) => e.path === join(home, ".aws"))?.glob).toBeUndefined()
  })

  test("a path written through a symbolic link gets an entry for the link too, because opening the link is a use of it", () => {
    mkdirSync(join(root, "dotfiles"), { recursive: true })
    writeFileSync(join(root, "dotfiles", "gitconfig"), "")
    symlinkSync(join(root, "dotfiles", "gitconfig"), join(home, ".gitconfig"))
    const entries = resolve({ defaults: {}, config: { "~/.gitconfig": "read-only", "~/.aws": "deny" } }, where)
    expect(entries.map((e) => [e.path, e.level])).toEqual([
      [join(root, "dotfiles", "gitconfig"), "read-only"],
      [join(home, ".gitconfig"), "read-only"],
      [join(home, ".aws"), "deny"],
    ])
  })

  test("the entry that names more segments is the more specific one, and then the one with fewer wildcards", () => {
    const everywhere = pattern(`${project}/**/.env`, "deny")
    expect(compare(everywhere, entry(project, "read-write"))).toBeGreaterThan(0)
    expect(compare(entry(join(project, "examples/.env"), "read-write"), everywhere)).toBeGreaterThan(0)
    expect(compare(entry(join(project, "a", "b", "c"), "read-write"), everywhere)).toBeGreaterThan(0)
    expect(compare(pattern(`${home}/.ssh/id_ed25519.pub`, "read-write"), pattern(`${home}/.ssh/id_*`, "deny"))).toBeGreaterThan(0)
  })

  test("at equal specificity the later layer wins, and then the stricter level", () => {
    expect(compare(pattern("/a/*/x", "read-write", "project"), pattern("/a/*/x", "deny", "config"))).toBeGreaterThan(0)
    expect(compare(pattern("/a/*/x", "deny"), pattern("/a/*/x", "read-only"))).toBeGreaterThan(0)
    const clash = [pattern("/a/*/x", "read-write"), pattern("/a/y*/x", "read-only"), pattern("/a/y?/x", "deny")]
    expect(levelOf("/a/yy/x", clash)).toBe("deny")
  })

  test("a path takes the level of the most specific entry that covers it, patterns and paths together", () => {
    const entries = [entry(project, "read-write"), pattern(`${project}/**/.env`, "deny"), entry(join(project, "examples/.env"), "read-write"), pattern(`${project}/**/*.pem`, "read-only")]
    expect(levelOf(join(project, ".env"), entries)).toBe("deny")
    expect(levelOf(join(project, "a/b/.env"), entries)).toBe("deny")
    expect(levelOf(join(project, "a/b/.env/inside"), entries)).toBe("deny")
    expect(levelOf(join(project, "examples/.env"), entries)).toBe("read-write")
    expect(levelOf(join(project, "a/k.pem"), entries)).toBe("read-only")
    expect(levelOf(join(project, "a/.envx"), entries)).toBe("read-write")
    expect(covers(entries[1]!, join(project, "x/.env"))).toBe(true)
  })

  test("a path written at the root of the project beats a ** pattern for the same name, from a later layer or the same one", () => {
    const entries = [pattern(`${project}/**/.env`, "deny", "default"), entry(join(project, ".env"), "read-write")]
    expect(levelOf(join(project, ".env"), entries)).toBe("read-write")
    expect(levelOf(join(project, "sub/.env"), entries)).toBe("deny")
    const resolved = resolve({ defaults: { "${project}/**/.env": "deny" }, config: { "${project}/.env": "read-write" } }, where)
    expect(levelOf(join(project, ".env"), resolved)).toBe("read-write")
  })

  test("effective keeps every pattern and orders the entries least specific first", () => {
    const entries = [pattern(`${project}/**/.env`, "deny"), entry(project, "read-write"), entry("/", "read-only"), entry(join(project, "examples/.env"), "read-write")]
    expect(effective(entries).map((e) => e.path)).toEqual(["/", project, `${project}/**/.env`, join(project, "examples/.env")])
  })

  test("a search of a directory is held up by a denied path the pattern matches in it now, and not by one a more specific entry opens", () => {
    const found = (paths: string[]) => () => paths
    const entries = [entry(project, "read-write"), pattern(`${project}/**/.env`, "deny"), entry(join(project, "examples/.env"), "read-write")]
    expect(holdsDenied(project, entries, found([join(project, "sub/.env")]))).toBe(true)
    expect(holdsDenied(join(project, "sub"), entries, found([join(project, "sub/.env")]))).toBe(true)
    expect(holdsDenied(join(project, "other"), entries, found([join(project, "sub/.env")]))).toBe(false)
    expect(holdsDenied(join(project, "examples"), entries, found([join(project, "examples/.env")]))).toBe(false)
    expect(holdsDenied(project, entries, found([]))).toBe(false)
  })

  test("a pattern that cannot be listed is taken to match something", () => {
    expect(holdsDenied(project, [pattern(`${project}/**/.env`, "deny")], () => undefined)).toBe(true)
  })
})
