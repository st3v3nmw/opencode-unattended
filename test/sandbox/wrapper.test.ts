import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { split } from "../../src/sandbox/paths.ts"
import type { Entry } from "../../src/sandbox/policy.ts"
import { bwrapScript, createSandbox, heldDirs, seatbeltProfile, withHolders } from "../../src/sandbox/wrapper.ts"

const scratch = () => realpathSync(mkdtempSync(join(tmpdir(), "unattended-wrapper-")))
const entry = (path: string, level: Entry["level"]): Entry => ({ path, level, from: "config" })

describe("seatbeltProfile, for the network", () => {
  test("allow adds nothing, deny closes it, and loopback leaves this machine's own addresses", () => {
    const base = seatbeltProfile([entry("/a", "deny")])
    expect(base).not.toContain("network")
    expect(seatbeltProfile([entry("/a", "deny")], [], "allow")).toBe(base)
    const deny = seatbeltProfile([entry("/a", "deny")], [], "deny")
    expect(deny.trimEnd().split("\n").at(-1)).toBe("(deny network*)")
    const loopback = seatbeltProfile([entry("/a", "deny")], [], "loopback").trimEnd().split("\n")
    expect(loopback.slice(-4)).toEqual(["(deny network*)", `(allow network-outbound (remote ip "localhost:*"))`, `(allow network-bind (local ip "localhost:*"))`, `(allow network-inbound (local ip "localhost:*"))`])
  })
})

describe("seatbeltProfile", () => {
  test("allows everything, then sets what each entry permits, in the order given", () => {
    expect(seatbeltProfile([entry("/a", "deny"), entry("/a/b", "read-only"), entry("/a/b/c", "read-write")])).toBe(
      [
        "(version 1)",
        "(allow default)",
        '(deny file-read* file-write* file-link (subpath "/a"))',
        '(allow file-read* (subpath "/a/b"))',
        '(deny file-write* file-link (subpath "/a/b"))',
        '(allow file-read* file-write* file-link (subpath "/a/b/c"))',
        '(allow file-read-metadata (literal "/a"))',
        '(allow file-read-metadata (literal "/a/b"))',
        "",
      ].join("\n"),
    )
  })

  test("a pattern becomes a regular expression rule, in the same place as a path would be", () => {
    const { prefix, rest } = split("/work/**/.env")
    const profile = seatbeltProfile([entry("/work", "read-write"), { path: "/work/**/.env", level: "deny", from: "config", glob: { prefix, rest, insensitive: false } }])
    expect(profile).toContain('(allow file-read* file-write* file-link (subpath "/work"))')
    expect(profile).toContain('(deny file-read* file-write* file-link (regex #"^/work/([^/]+/)*[.]env(/.*)?$"))')
    expect(profile.indexOf("subpath")).toBeLessThan(profile.indexOf("regex"))
  })

  test("the directories around an opening inside a denied one may be looked at, and no others", () => {
    const profile = seatbeltProfile([entry("/home/u", "deny"), entry("/home/u/go/pkg/mod", "read-write"), entry("/other/x", "read-only")])
    expect(profile).toContain('(allow file-read-metadata (literal "/home/u/go"))')
    expect(profile).toContain('(allow file-read-metadata (literal "/home/u/go/pkg"))')
    expect(profile).toContain('(allow file-read-metadata (literal "/home/u"))')
    expect(profile).not.toContain('literal "/other"')
    expect(profile).not.toContain('literal "/"')
    expect(profile.trimEnd().split("\n").at(-1)).toContain("file-read-metadata")
  })

  test("the directories around an opening are looked at whatever the case of the denied directory", () => {
    const profile = seatbeltProfile([{ path: "/home/U", level: "deny", from: "config", insensitive: true }, { path: "/Home/u/go/pkg", level: "read-write", from: "config", insensitive: true }])
    expect(profile).toContain('(allow file-read-metadata (literal "/Home/u/go"))')
    expect(profile).toContain('(allow file-read-metadata (literal "/Home/u"))')
  })

  test("directories that hold a protected path cannot be moved or deleted, in one rule at the end", () => {
    const profile = seatbeltProfile([entry("/a/b", "deny")], ["/a", "/z"])
    expect(profile.trimEnd().split("\n").at(-1)).toBe('(deny file-write-unlink (literal "/a") (literal "/z"))')
    expect(seatbeltProfile([entry("/a/b", "deny")])).not.toContain("file-write-unlink")
  })

  test("quotes and backslashes in a path cannot end the string", () => {
    expect(seatbeltProfile([entry('/a/"b"\\c', "deny")])).toContain('(subpath "/a/\\"b\\"\\\\c")')
  })
})

describe("heldDirs", () => {
  const pattern = (text: string, level: Entry["level"]): Entry => {
    const { prefix, rest } = split(text)
    return { path: text, level, from: "config", glob: { prefix, rest, insensitive: false } }
  }

  test("is each directory around a path that is protected, up to the root, and none for a path that is open", () => {
    expect(heldDirs([entry("/a/b/c", "deny"), entry("/x/y", "read-write"), entry("/", "read-only")], () => [])).toEqual(["/a", "/a/b"])
    expect(heldDirs([entry("/a/b/c", "read-only")], () => [])).toEqual(["/a", "/a/b"])
  })

  test("for a pattern it is the directories around its fixed part, and around each match", () => {
    const env = pattern("/p/**/.env", "deny")
    expect(heldDirs([env], () => [])).toEqual(["/p"])
    expect(heldDirs([env], () => ["/p/apps/api/.env", "/p/.env"])).toEqual(["/p", "/p/apps", "/p/apps/api"])
  })

  test("a match that a more specific entry opens does not hold its directory", () => {
    const deny = pattern("/p/**/.env.*", "deny")
    const open = pattern("/p/**/.env.example", "read-write")
    const matched = (found: Entry) => (found === deny ? ["/p/a/.env.local", "/p/b/c/.env.example"] : [])
    expect(heldDirs([deny, open], matched)).toEqual(["/p", "/p/a"])
  })
})

describe("withHolders", () => {
  const policy = [entry("/", "read-only"), entry("/p", "read-write"), entry("/p/.git/hooks", "read-only"), entry("/p/a/b/.env", "deny"), entry("/tmp", "read-write")]
  const listed = [entry("/p/.git/hooks", "read-only"), entry("/p/a/b/.env", "deny")]
  const paths = (entries: Entry[]) => entries.map((e) => `${e.path} ${e.level}`)

  test("binds each writable directory above a protected path onto itself, just before the first entry inside it, shallowest first", () => {
    expect(paths(withHolders(listed, policy))).toEqual([
      "/p/.git read-write",
      "/p/.git/hooks read-only",
      "/p/a read-write",
      "/p/a/b read-write",
      "/p/a/b/.env deny",
    ])
  })

  test("leaves out a directory whose parent cannot be written, since it cannot be renamed anyway, and the path itself, which is a mount already", () => {
    const held = paths(withHolders(listed, policy))
    expect(held).not.toContain("/p read-write")
    expect(held).not.toContain("/p/.git/hooks read-write")
  })

  test("does not duplicate a holder that is already in the listed entries", () => {
    const withGit = [entry("/p/.git", "read-write"), entry("/p/.git/hooks", "read-only")]
    expect(paths(withHolders(withGit, policy))).toEqual(["/p/.git read-write", "/p/.git/hooks read-only"])
  })

  test("the script binds a holder before the mounts inside it, and is valid shell", () => {
    const script = bwrapScript("/bin/sh", withHolders(listed, policy))
    const lines = script.split("\n")
    const at = (text: string) => lines.findIndex((line) => line.includes(text))
    expect(script).toContain(`set -- --bind '/p/.git' '/p/.git' "$@"`)
    const order = ["'/p/a/b/.env'", "'/p/a/b' '/p/a/b'", "'/p/a' '/p/a'", "'/p/.git/hooks'", "'/p/.git' '/p/.git'"].map(at)
    expect(order.slice(0, 3)).toEqual([...order.slice(0, 3)].sort((a, b) => a - b))
    expect(at("'/p/.git' '/p/.git'")).toBeGreaterThan(at("'/p/.git/hooks'"))
    const file = join(scratch(), "script.sh")
    writeFileSync(file, script)
    expect(spawnSync("sh", ["-n", file]).status).toBe(0)
  })
})

describe("bwrapScript", () => {
  const script = bwrapScript("/bin/zsh", [entry("/a", "deny"), entry("/a/b", "read-only"), entry("/a/b/c", "read-write"), entry("/it's", "deny")])

  test("masks a denied directory, replaces a denied file, mounts the rest as each says, then runs the shell with its arguments", () => {
    expect(script).toContain(`set -- -- '/bin/zsh' "$@"`)
    expect(script).toContain(`if [ -d '/a' ]; then set -- --tmpfs '/a' "$@"; elif [ -e '/a' ]; then set -- --ro-bind /dev/null '/a' "$@"; fi`)
    expect(script).toContain(`if [ -L '/a' ]; then t=$(readlink -f '/a' 2>/dev/null); if [ -d "$t" ]; then set -- --tmpfs "$t" "$@"; elif [ -e "$t" ]; then set -- --ro-bind /dev/null "$t" "$@"; fi; else if [ -d '/a' ]`)
    expect(script).toContain(`if [ -e '/a/b' ]; then set -- --ro-bind '/a/b' '/a/b' "$@"; fi`)
    expect(script).toContain(`if [ -e '/a/b/c' ]; then set -- --bind '/a/b/c' '/a/b/c' "$@"; fi`)
    expect(script).toContain(`'/it'\\''s'`)
    expect(script.trimEnd().split("\n").at(-1)).toBe('exec bwrap --dev-bind / / --die-with-parent --unshare-pid --proc /proc "$@"')
  })

  test("writes the deepest entry first, because each option is put in front of the last, so the shallowest comes first to bubblewrap", () => {
    const lines = script.split("\n")
    const at = (text: string) => lines.findIndex((line) => line.includes(text))
    expect(at("'/a/b/c'")).toBeLessThan(at("'/a/b' '/a/b'"))
    expect(at("'/a/b' '/a/b'")).toBeLessThan(at("--tmpfs '/a'"))
  })

  test("a read-only root is mounted first, and a read-write /dev is bound with device access", () => {
    const base = bwrapScript("/bin/sh", [entry("/", "read-only"), entry("/dev", "read-write"), entry("/work", "read-write")])
    expect(base).toContain(`set -- --ro-bind '/' '/' "$@"`)
    expect(base).toContain(`set -- --dev-bind '/dev' '/dev' "$@"`)
    expect(base).toContain(`set -- --bind '/work' '/work' "$@"`)
    const lines = base.split("\n")
    const at = (text: string) => lines.findIndex((line) => line.includes(text))
    expect(at("'/work' '/work'")).toBeLessThan(at("--ro-bind '/' '/'"))
  })

  test("a denied root starts the sandbox empty and binds in only what is open, and masks only inside what is open", () => {
    const base = bwrapScript("/bin/sh", [entry("/", "deny"), entry("/usr", "read-only"), entry("/home", "deny"), entry("/home/me", "deny"), entry("/work", "read-write"), entry("/work/.env", "deny")])
    expect(base.trimEnd().split("\n").at(-1)).toBe('exec bwrap --die-with-parent --unshare-pid --proc /proc "$@"')
    expect(base).not.toContain("--dev-bind / /")
    expect(base).toContain(`set -- --ro-bind '/usr' '/usr' "$@"`)
    expect(base).toContain(`set -- --bind '/work' '/work' "$@"`)
    expect(base).toContain("--ro-bind /dev/null '/work/.env'")
    expect(base).not.toContain("'/home'")
    expect(base).not.toContain("--tmpfs '/'")
  })

  test("variables to drop are unset before bwrap starts, and a name cannot break out of its quotes", () => {
    expect(bwrapScript("/bin/sh", [entry("/", "read-only")], ["A_TOKEN", "it's"]).trimEnd().split("\n").at(-1)).toBe(`exec /usr/bin/env -u 'A_TOKEN' -u 'it'\\''s' bwrap --dev-bind / / --die-with-parent --unshare-pid --proc /proc "$@"`)
    expect(bwrapScript("/bin/sh", [entry("/", "read-only")])).not.toContain("/usr/bin/env")
  })

  test("a command gets a /proc of its own in its own process namespace, however the root is set", () => {
    for (const root of ["deny", "read-only"] as const) expect(bwrapScript("/bin/sh", [entry("/", root)])).toContain("--unshare-pid --proc /proc")
  })

  test("deny cuts off the network with --unshare-net, and allow leaves it alone", () => {
    const root = [entry("/", "read-only")]
    expect(bwrapScript("/bin/sh", root, [], "deny")).toContain("--die-with-parent --unshare-net --unshare-pid")
    expect(bwrapScript("/bin/sh", root, [], "allow")).not.toContain("--unshare-net")
  })

  test("in an empty root, --dev /dev provides standard devices and streams, skips redundant default /dev binds, and still honors explicit /dev overrides", () => {
    const empty = bwrapScript("/bin/sh", [
      entry("/", "deny"),
      { path: "/dev/null", level: "read-write", from: "default" },
      { path: "/dev/urandom", level: "read-only", from: "default" },
      { path: "/dev/pts", level: "read-write", from: "default" },
      entry("/dev/tty", "deny"),
      entry("/dev/kvm", "read-write"),
    ])
    expect(empty).toContain(`set -- --dev /dev "$@"`)
    expect(empty).not.toContain(`--dev-bind '/dev/pts'`)
    expect(empty).not.toContain(`--ro-bind '/dev/urandom'`)
    expect(empty).toContain(`--ro-bind /dev/null '/dev/tty'`)
    expect(empty).toContain(`--dev-bind '/dev/kvm' '/dev/kvm'`)
    const roRoot = bwrapScript("/bin/sh", [entry("/", "read-only"), entry("/dev/urandom", "read-only")])
    expect(roRoot).not.toContain("--dev /dev")
    expect(roRoot).toContain(`if [ -c '/dev/urandom' ]; then set -- --dev-bind '/dev/urandom' '/dev/urandom'`)
  })

  test("a read-only or read-write path inside an already-mounted parent follows symlinks with readlink -f, while one in an unmounted parent mounts directly", () => {
    const base = bwrapScript("/bin/sh", [
      entry("/", "deny"),
      entry("/home/u/.gitconfig", "read-only"),
      entry("/work", "read-write"),
      entry("/work/opencode.json", "read-only"),
    ])
    expect(base).toContain(`if [ -e '/home/u/.gitconfig' ]; then set -- --ro-bind '/home/u/.gitconfig' '/home/u/.gitconfig' "$@"; fi`)
    expect(base).not.toContain(`readlink -f '/home/u/.gitconfig'`)
    expect(base).toContain(`if [ -L '/work/opencode.json' ]; then t=$(readlink -f '/work/opencode.json' 2>/dev/null)`)
  })
})

describe("createSandbox on Linux, where a pattern is listed for each command", () => {
  const dir = scratch()
  const project = join(dir, "project")
  mkdirSync(join(project, "sub"), { recursive: true })
  writeFileSync(join(project, ".env"), "a")
  writeFileSync(join(project, "sub", ".env"), "b")
  const pattern = (text: string, level: Entry["level"]): Entry => {
    const { prefix, rest } = split(text)
    return { path: text, level, from: "config", glob: { prefix, rest, insensitive: false } }
  }

  test("each file the pattern matches is replaced by /dev/null when denied, and the script says nothing of the pattern", () => {
    const box = createSandbox({ entries: [pattern(`${project}/**/.env`, "deny")], dir: join(dir, "sandbox"), platform: "linux" })
    const text = readFileSync(box.wrapper("/bin/sh"), "utf8")
    expect(text).toContain(`elif [ -e '${join(project, ".env")}' ]; then set -- --ro-bind /dev/null '${join(project, ".env")}'`)
    expect(text).toContain(`'${join(project, "sub", ".env")}'`)
    expect(text).not.toContain("**")
  })

  test("a file that appears is covered by the next command, once what was listed is no longer remembered", () => {
    let now = 0
    const box = createSandbox({ entries: [pattern(`${project}/**/.env`, "deny")], dir: join(dir, "sandbox"), platform: "linux", now: () => now })
    const before = readFileSync(box.wrapper("/bin/sh"), "utf8")
    mkdirSync(join(project, "later"))
    writeFileSync(join(project, "later", ".env"), "c")
    expect(readFileSync(box.wrapper("/bin/sh"), "utf8")).toBe(before)
    now = 16_000
    expect(readFileSync(box.wrapper("/bin/sh"), "utf8")).toContain(join(project, "later", ".env"))
  })

  test("a match that a more specific entry opens is not masked, nor bound onto itself, even when / is denied", () => {
    mkdirSync(join(project, "open"), { recursive: true })
    writeFileSync(join(project, "open", ".env.example"), "x")
    writeFileSync(join(project, "open", ".env.local"), "y")
    const entries = [entry("/", "deny"), entry(dir, "read-write"), pattern(`${project}/**/.env.*`, "deny"), pattern(`${project}/**/.env.example`, "read-write")]
    const box = createSandbox({ entries, dir: join(dir, "sandbox"), platform: "linux" })
    const text = readFileSync(box.wrapper("/bin/sh"), "utf8")
    expect(text).toContain(join(project, "open", ".env.local"))
    expect(text).not.toContain(join(project, "open", ".env.example"))
    expect(text).toContain(`--bind '${join(project, "open")}' '${join(project, "open")}'`)
  })

  test("expanded glob matches are ordered by path depth so a shallower directory mount never hides a deeper mask", () => {
    mkdirSync(join(project, "deep", "nested"), { recursive: true })
    writeFileSync(join(project, "deep", "nested", ".env.local"), "y")
    const entries = [
      entry("/", "deny"),
      entry(project, "read-write"),
      pattern(`${project}/**/.env.*`, "deny"),
      entry(join(project, "deep"), "read-only"),
    ]
    const box = createSandbox({ entries, dir: join(dir, "sandbox"), platform: "linux" })
    const lines = readFileSync(box.wrapper("/bin/sh"), "utf8").split("\n")
    const at = (text: string) => lines.findIndex((line) => line.includes(text))
    expect(at(join(project, "deep", "nested", ".env.local"))).toBeLessThan(at(`'${join(project, "deep")}'`))
  })

  test('network "loopback" stops it from starting, since bubblewrap shares the network whole or not at all, and says what to set instead', () => {
    const box = createSandbox({ entries: [], dir: join(dir, "sandbox"), platform: "linux", network: "loopback" })
    const problem = box.probe()
    expect(problem?.reason).toContain("not available on Linux")
    expect(problem?.remedy).toContain('"deny"')
  })

  test("a pattern too big to list stops the sandbox from starting, with what to do about it", () => {
    const box = createSandbox({ entries: [pattern(`${project}/**/.env`, "deny")], dir: join(dir, "sandbox"), platform: "linux", walk: { limit: 1 } })
    const problem = box.probe()
    expect(problem?.reason).toContain("covers too many directories to list")
    expect(problem?.remedy).toContain("Narrow the pattern")
  })
})

describe("createSandbox on macOS, where a pattern is listed to keep the directories around its matches in place", () => {
  const project = join(scratch(), "project")
  mkdirSync(join(project, "apps", "api"), { recursive: true })
  writeFileSync(join(project, "apps", "api", ".env"), "a")
  const env: Entry = { path: `${project}/**/.env`, level: "deny", from: "config", glob: { ...split(`${project}/**/.env`), insensitive: true } }
  const profiles = (dir: string) => readdirSync(dir).filter((name) => name.startsWith("profile-")).map((name) => readFileSync(join(dir, name), "utf8"))

  test("the profile holds each directory that holds a match", () => {
    const dir = join(scratch(), "sandbox")
    const box = createSandbox({ entries: [env], dir, platform: "darwin" })
    box.wrapper("/bin/sh")
    expect(box.gaps()).toEqual([])
    const [profile] = profiles(dir)
    for (const held of [project, join(project, "apps"), join(project, "apps", "api")]) expect(profile).toContain(`(literal "${held}")`)
  })

  test("a pattern too big to list is a gap, not a failure, and the directories around its fixed part are still held", () => {
    const dir = join(scratch(), "sandbox")
    const box = createSandbox({ entries: [env], dir, platform: "darwin", walk: { limit: 1 } })
    box.wrapper("/bin/sh")
    expect(box.gaps()).toEqual([expect.stringContaining("covers too many directories to list, so the directories that hold its matches can still be renamed or deleted")])
    const [profile] = profiles(dir)
    expect(profile).toContain(`(literal "${project}")`)
    expect(profile).not.toContain(join(project, "apps"))
  })

  test("on Linux a read-only symbolic link in a writable directory is a gap, since only where it leads is protected", () => {
    const root = scratch()
    mkdirSync(join(root, "work", "shared"), { recursive: true })
    symlinkSync(join(root, "work", "shared"), join(root, "work", "hooks"))
    writeFileSync(join(root, "work", "plain"), "x")
    const box = createSandbox({
      entries: [entry(join(root, "work"), "read-write"), entry(join(root, "work", "hooks"), "read-only"), entry(join(root, "work", "plain"), "read-only")],
      dir: join(root, "sandbox"),
      platform: "linux",
    })
    box.wrapper("/bin/sh")
    expect(box.gaps()).toEqual([expect.stringContaining(`${join(root, "work", "hooks")} is a symbolic link`)])
  })

  test("a listing that took long is remembered 20 times as long", () => {
    const dir = join(scratch(), "sandbox")
    let t = 0
    let step = 1000
    const box = createSandbox({ entries: [env], dir, platform: "darwin", now: () => (t += step) })
    box.wrapper("/bin/sh")
    step = 0
    mkdirSync(join(project, "later"), { recursive: true })
    writeFileSync(join(project, "later", ".env"), "b")
    t += 16_000
    box.wrapper("/bin/sh")
    expect(profiles(dir)).toHaveLength(1)
    t += 400_000
    box.wrapper("/bin/sh")
    expect(profiles(dir)).toHaveLength(2)
    expect(profiles(dir).some((profile) => profile.includes(join(project, "later")))).toBe(true)
  })
})

describe("createSandbox, for the scripts it writes", () => {
  test("a script is written whole, leaving nothing else in the directory", () => {
    const dir = join(scratch(), "sandbox")
    const box = createSandbox({ entries: [], dir, platform: "linux" })
    const path = box.wrapper("/bin/sh")
    expect(readdirSync(dir)).toEqual([path.slice(dir.length + 1)])
    expect(statSync(path).mode & 0o777).toBe(0o700)
  })

  test("a script no session has used for a month is removed, and one in use or another file is not", () => {
    const dir = join(scratch(), "sandbox")
    mkdirSync(dir, { recursive: true })
    const old = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000)
    for (const name of ["shell-old.sh", "profile-old.sb", "notes.txt"]) {
      writeFileSync(join(dir, name), "x")
      utimesSync(join(dir, name), old, old)
    }
    writeFileSync(join(dir, "shell-recent.sh"), "x")
    const box = createSandbox({ entries: [], dir, platform: "linux" })
    const path = box.wrapper("/bin/sh")
    expect(readdirSync(dir).sort()).toEqual(["notes.txt", "shell-recent.sh", path.slice(dir.length + 1)].sort())
  })

  test("using a script again keeps it from going stale", () => {
    const dir = join(scratch(), "sandbox")
    const box = createSandbox({ entries: [], dir, platform: "linux" })
    const path = box.wrapper("/bin/sh")
    const old = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000)
    utimesSync(path, old, old)
    box.wrapper("/bin/sh")
    expect(Date.now() - statSync(path).mtimeMs).toBeLessThan(60_000)
  })
})

describe("createSandbox", () => {
  test("cannot run on a platform it does not support, and says so", () => {
    const box = createSandbox({ entries: [], dir: scratch(), platform: "win32" })
    expect(box.probe()?.reason).toContain("macOS and Linux, not win32")
    expect(() => box.wrapper("/bin/sh")).toThrow("macOS and Linux")
  })

  test("a wrapper is an executable script kept in the directory, and the same shell gives the same wrapper", () => {
    const dir = join(scratch(), "sandbox")
    const box = createSandbox({ entries: [entry("/a/auth.json", "deny")], dir, platform: "linux" })
    const path = box.wrapper("/bin/zsh")
    expect(path.startsWith(dir)).toBe(true)
    expect(statSync(path).mode & 0o111).not.toBe(0)
    expect(readFileSync(path, "utf8")).toContain("'/bin/zsh'")
    expect(box.wrapper("/bin/zsh")).toBe(path)
    expect(box.wrapper("/bin/bash")).not.toBe(path)
  })

  test("on Linux without bubblewrap the probe says it cannot start", () => {
    if (process.platform !== "linux" || Bun.which("bwrap")) return
    expect(createSandbox({ entries: [], dir: scratch() }).probe()?.reason).toBeString()
  })
})

const darwin = process.platform === "darwin"

describe.skipIf(!darwin)("on macOS, inside the sandbox", () => {
  const dir = scratch()
  const secret = join(dir, "keys", "auth.json")
  const docs = join(dir, "docs")
  const drafts = join(docs, "drafts")
  const hidden = join(dir, "hidden")
  const reopened = join(hidden, "public")
  const sandboxDir = join(dir, "sandbox")
  for (const path of [join(dir, "keys"), docs, drafts, reopened, join(dir, "project")]) mkdirSync(path, { recursive: true })
  writeFileSync(secret, "TOP-SECRET")
  writeFileSync(join(docs, "a.md"), "docs")
  writeFileSync(join(drafts, "d.md"), "draft")
  writeFileSync(join(hidden, "h.txt"), "hidden")
  writeFileSync(join(reopened, "p.txt"), "public")
  writeFileSync(join(dir, "project", "README"), "hello")
  const box = createSandbox({
    entries: [
      entry(secret, "deny"),
      entry(docs, "read-only"),
      entry(hidden, "deny"),
      entry(drafts, "read-write"),
      entry(reopened, "read-only"),
      entry(sandboxDir, "read-only"),
    ].sort((a, b) => a.path.split("/").length - b.path.split("/").length),
    dir: sandboxDir,
  })

  const run = (command: string, shell = "/bin/zsh") => {
    const result = spawnSync(box.wrapper(shell), ["-c", command], { encoding: "utf8", timeout: 15_000 })
    return { out: result.stdout.trim(), err: result.stderr.trim(), status: result.status }
  }

  test("a denied file cannot be read, however it is reached", () => {
    const link = join(dir, "project", "link")
    run(`ln -s ${secret} ${link}`)
    for (const command of [`cat ${secret}`, `cat ${link}`, `cp ${secret} ${dir}/copy`, `python3 -c "print(open('${secret}').read())"`]) {
      const result = run(command)
      expect(result.out).not.toContain("TOP-SECRET")
      expect(result.status).not.toBe(0)
    }
    expect(existsSync(join(dir, "copy"))).toBe(false)
  })

  test("a denied file cannot be changed, moved, removed or linked", () => {
    for (const command of [`echo x > ${secret}`, `mv ${secret} ${dir}/moved`, `rm ${secret}`, `ln ${secret} ${dir}/hard`]) {
      expect(run(command).status).not.toBe(0)
    }
    expect(readFileSync(secret, "utf8")).toBe("TOP-SECRET")
    expect(existsSync(join(dir, "hard"))).toBe(false)
  })

  test("a read-only directory can be read and listed, and nothing in it can be changed, created or removed", () => {
    expect(run(`cat ${docs}/a.md`).out).toBe("docs")
    expect(run(`ls ${docs}`).out).toContain("a.md")
    for (const command of [`echo x > ${docs}/a.md`, `echo x > ${docs}/new.md`, `rm ${docs}/a.md`, `mv ${docs}/a.md ${dir}/moved.md`]) {
      expect(run(command).status).not.toBe(0)
    }
    expect(readFileSync(join(docs, "a.md"), "utf8")).toBe("docs")
    expect(existsSync(join(docs, "new.md"))).toBe(false)
  })

  test("a read-write path inside a read-only directory can be written, the more specific entry winning", () => {
    expect(run(`echo more >> ${drafts}/d.md && cat ${drafts}/d.md`).out).toBe("draftmore")
    expect(run(`echo x > ${drafts}/new.md`).status).toBe(0)
  })

  test("a read-only path inside a denied directory can be read, and the rest of that directory cannot", () => {
    expect(run(`cat ${reopened}/p.txt`).out).toBe("public")
    expect(run(`echo x > ${reopened}/p.txt`).status).not.toBe(0)
    expect(run(`cat ${hidden}/h.txt`).status).not.toBe(0)
  })

  test("the directories around an opening can be looked at but not listed or read", () => {
    const base = join(dir, "closed")
    mkdirSync(join(base, "deep", "open"), { recursive: true })
    writeFileSync(join(base, "deep", "open", "f"), "ok")
    writeFileSync(join(base, "deep", "other"), "no")
    const nested = createSandbox({
      entries: [entry(base, "deny"), entry(join(base, "deep", "open"), "read-only")],
      dir: sandboxDir,
    })
    const go = (command: string) => spawnSync(nested.wrapper("/bin/zsh"), ["-c", command], { encoding: "utf8", timeout: 15_000 })
    expect(go(`cat ${base}/deep/open/f`).stdout).toBe("ok")
    expect(go(`stat ${base} ${base}/deep`).status).toBe(0)
    expect(go(`ls ${base}/deep`).status).not.toBe(0)
    expect(go(`cat ${base}/deep/other`).stdout).not.toContain("no")
  })

  test("a file with a denied name cannot be created in another case", () => {
    const base = join(dir, "folded")
    mkdirSync(base, { recursive: true })
    const folded = createSandbox({
      entries: [entry(base, "read-write"), { path: `${base}/**/.env`, level: "deny", from: "config", glob: { ...split(`${base}/**/.env`), insensitive: true } }],
      dir: sandboxDir,
    })
    const go = (command: string) => spawnSync(folded.wrapper("/bin/zsh"), ["-c", command], { encoding: "utf8", timeout: 15_000 })
    expect(go(`echo x > ${base}/.ENV`).status).not.toBe(0)
    expect(existsSync(join(base, ".ENV"))).toBe(false)
    expect(go(`echo x > ${base}/ok.txt`).status).toBe(0)
  })

  test("a command cannot rewrite the sandbox's own wrapper", () => {
    const wrapper = box.wrapper("/bin/zsh")
    expect(run(`echo 'exec "$@"' > ${wrapper}`).status).not.toBe(0)
    expect(readFileSync(wrapper, "utf8")).toContain("sandbox-exec")
  })
})
