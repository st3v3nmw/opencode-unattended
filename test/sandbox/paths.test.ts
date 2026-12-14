import { describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PatternError, escape, expand, matches, seatbeltPattern, size, split, unescape, wild, type Glob, dirs, expandKey, expandPath, plainPath, unknownVariables } from "../../src/sandbox/paths.ts"

const glob = (text: string, insensitive = false): Glob => ({ ...split(text), insensitive })

describe("escape", () => {
  test("makes a wildcard or a backslash plain, and unescape undoes it", () => {
    expect(escape("a*b?c\\d")).toBe("a\\*b\\?c\\\\d")
    expect(unescape(escape("a*b?c\\d"))).toBe("a*b?c\\d")
  })

  test("wild sees a wildcard only when nothing escapes it", () => {
    expect(wild("*.env")).toBe(true)
    expect(wild("a?b")).toBe(true)
    expect(wild("a\\*b")).toBe(false)
    expect(wild("a\\\\*b")).toBe(true)
    expect(wild("plain")).toBe(false)
  })
})

describe("split", () => {
  test("takes the segments before the first wildcard as the prefix", () => {
    expect(split("/work/app/**/.env")).toEqual({ prefix: "/work/app", rest: ["**", ".env"] })
    expect(split("/work/*/x")).toEqual({ prefix: "/work", rest: ["*", "x"] })
    expect(split("/a/b")).toEqual({ prefix: "/a/b", rest: [] })
    expect(split("/*/x")).toEqual({ prefix: "/", rest: ["*", "x"] })
  })

  test("a ** at the end adds nothing, because a path covers what is inside it, and one ** is as good as two", () => {
    expect(split("/a/**")).toEqual({ prefix: "/a", rest: [] })
    expect(split("/a/*/**")).toEqual({ prefix: "/a", rest: ["*"] })
    expect(split("/a/**/**/b")).toEqual({ prefix: "/a", rest: ["**", "b"] })
  })
})

describe("matches", () => {
  const env = glob("/work/app/**/.env")

  test("** stands for any number of directories, none included", () => {
    for (const path of ["/work/app/.env", "/work/app/a/.env", "/work/app/a/b/c/.env"]) expect(matches(env, path)).toBe(true)
  })

  test("it covers what is inside a match, and not a name that only starts like it, or a path outside the prefix", () => {
    expect(matches(env, "/work/app/a/.env/inside")).toBe(true)
    for (const path of ["/work/app/.envx", "/work/app/x.env", "/work/app/.env.example", "/work/application/.env", "/work/app", "/other/.env"]) {
      expect(matches(env, path)).toBe(false)
    }
  })

  test("* stays inside a segment and ? is one character", () => {
    expect(matches(glob("/a/*.env"), "/a/prod.env")).toBe(true)
    expect(matches(glob("/a/*.env"), "/a/x/prod.env")).toBe(false)
    expect(matches(glob("/a/id_*"), "/a/id_ed25519")).toBe(true)
    expect(matches(glob("/a/id_*"), "/a/id_ed25519.pub")).toBe(true)
    expect(matches(glob("/a/f?le"), "/a/file")).toBe(true)
    expect(matches(glob("/a/f?le"), "/a/fle")).toBe(false)
    expect(matches(glob("/a/*/hooks"), "/a/x/hooks/pre-commit")).toBe(true)
  })

  test("on macOS the fixed part of a pattern matches whatever the case, so a path that does not exist yet is caught too", () => {
    expect(matches(glob("/Work/App/**/.env", true), "/work/app/sub/.ENV")).toBe(true)
    expect(matches(glob("/Work/App/**/.env", true), "/WORK/APP/.env")).toBe(true)
    expect(matches(glob("/Work/App/**/.env", true), "/work/apple/.env")).toBe(false)
    expect(matches(glob("/Work/App/**/.env"), "/work/app/.env")).toBe(false)
  })

  test("case matters unless the glob says it does not", () => {
    expect(matches(glob("/a/**/.env"), "/a/.ENV")).toBe(false)
    expect(matches(glob("/a/**/.env", true), "/a/.ENV")).toBe(true)
  })
})

describe("size", () => {
  test("a ** names no segment, since it matches none as readily as any", () => {
    expect(size(glob("/a/**/.env"))).toEqual({ segments: 2, plain: 2 })
    expect(size(glob("/a/b/**/c/**/d"))).toEqual({ segments: 4, plain: 4 })
  })

  test("a wildcard in a segment still names it, and is not plain", () => {
    expect(size(glob("/a/*/hooks"))).toEqual({ segments: 3, plain: 2 })
    expect(size(glob("/a/id_*"))).toEqual({ segments: 2, plain: 1 })
  })
})

describe("seatbeltPattern", () => {
  test("anchors the prefix and the rest, covers what is inside a match, and puts each odd character in a bracket", () => {
    expect(seatbeltPattern(glob("/work/app/**/.env"))).toBe("^/work/app/([^/]+/)*[.]env(/.*)?$")
    expect(seatbeltPattern(glob("/a/id_*"))).toBe("^/a/id_[^/]*(/.*)?$")
    expect(seatbeltPattern(glob("/a b/x.y+(z)/*"))).toBe("^/a b/x[.]y[+][(]z[)]/[^/]*(/.*)?$")
    expect(seatbeltPattern(glob("/a/x$/y^/*"))).toBe("^/a/x[$]/y[\\^]/[^/]*(/.*)?$")
  })

  test("an insensitive pattern matches each letter in either case, and leaves other characters alone", () => {
    expect(seatbeltPattern({ prefix: "/Work", rest: ["**", ".env"], insensitive: true })).toBe("^/[wW][oO][rR][kK]/([^/]+/)*[.][eE][nN][vV](/.*)?$")
    expect(seatbeltPattern({ prefix: "/a", rest: ["id_*"], insensitive: false })).toBe("^/a/id_[^/]*(/.*)?$")
  })

  test("a quote or a backslash in a name cannot end the string or an escape", () => {
    expect(seatbeltPattern({ prefix: '/a/"b"\\c', rest: ["*"], insensitive: false })).toBe('^/a/[\\"]b[\\"][\\\\]c/[^/]*(/.*)?$')
  })
})

describe("expand", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "unattended-glob-")))
  const make = (path: string, body?: string) => {
    mkdirSync(join(root, path, ".."), { recursive: true })
    if (body !== undefined) writeFileSync(join(root, path), body)
    else mkdirSync(join(root, path), { recursive: true })
  }
  make("proj/.env", "a")
  make("proj/sub/.env", "b")
  make("proj/sub/deep/.env", "c")
  make("proj/sub/y.env", "d")
  make("proj/node_modules/pkg/.env", "e")
  make("proj/modules/one/hooks")
  make("proj/modules/one/modules/two/hooks")
  make("proj/worktrees/a/config.worktree", "x")
  make("proj/worktrees/b/config.worktree", "x")
  symlinkSync(join(root, "proj", "sub"), join(root, "proj", "link"))

  test("lists the paths that exist now and match, however deep a ** goes up to the limit, without following links", () => {
    const at = (text: string) => expand({ ...split(join(root, text)), insensitive: false })
    expect(at("proj/**/.env")).toEqual([join(root, "proj/.env"), join(root, "proj/node_modules/pkg/.env"), join(root, "proj/sub/.env"), join(root, "proj/sub/deep/.env")])
    expect(at("proj/*/y.env")).toEqual([join(root, "proj/sub/y.env")])
    expect(at("proj/**/hooks")).toEqual([join(root, "proj/modules/one/hooks"), join(root, "proj/modules/one/modules/two/hooks")])
    expect(at("proj/worktrees/*/config.worktree")).toEqual([join(root, "proj/worktrees/a/config.worktree"), join(root, "proj/worktrees/b/config.worktree")])
    expect(at("proj/nothing/**/x")).toEqual([])
  })

  test("a link that matches is listed, so what it points to can be masked, and a link to a directory is not entered", () => {
    make("lnk/real/secret", "s")
    make("lnk/dir/.env", "d")
    symlinkSync(join(root, "lnk/real/secret"), join(root, "lnk/.env"))
    symlinkSync(join(root, "lnk/dir"), join(root, "lnk/dirlink"))
    symlinkSync(join(root, "lnk/dir"), join(root, "lnk/dir.env"))
    const at = (text: string) => expand({ ...split(join(root, text)), insensitive: false })
    expect(at("lnk/**/.env")).toEqual([join(root, "lnk/.env"), join(root, "lnk/dir/.env")])
    expect(at("lnk/*.env")).toEqual([join(root, "lnk/.env"), join(root, "lnk/dir.env")])
    expect(at("lnk/.env")).toEqual([join(root, "lnk/.env")])
  })

  test("a ** goes only as deep as the limit says, counted from the fixed part of the pattern", () => {
    const wide = { ...split(join(root, "proj/**/.env")), insensitive: false }
    expect(expand(wide, { depth: 0 })).toEqual([join(root, "proj/.env")])
    expect(expand(wide, { depth: 1 })).toEqual([join(root, "proj/.env"), join(root, "proj/sub/.env")])
    expect(expand(wide, { depth: 2 })).toContain(join(root, "proj/node_modules/pkg/.env"))
    expect(expand(wide, { depth: 2 })).toContain(join(root, "proj/sub/deep/.env"))
  })

  test("a walk that looks inside too many directories fails with what to do about it", () => {
    const wide = { ...split(join(root, "proj/**/.env")), insensitive: false }
    expect(() => expand(wide, { limit: 3 })).toThrow(PatternError)
    try {
      expand(wide, { limit: 3 })
    } catch (error) {
      expect((error as PatternError).message).toContain("covers too many directories to list")
      expect((error as PatternError).remedy).toContain("Narrow the pattern")
    }
  })

  test("a walk that takes too long fails the same way", () => {
    let t = 0
    expect(() => expand({ ...split(join(root, "proj/**/.env")), insensitive: false }, { budget: 100, now: () => (t += 60) })).toThrow(PatternError)
  })
})

const home = "/home/dev"
const where = dirs("/work/app", { env: {}, home, temp: "/tmp", plugin: "/state/plugin" })

describe("dirs", () => {
  test("puts each XDG directory under the home directory unless the environment says otherwise", () => {
    expect(where).toEqual({
      project: "/work/app",
      home,
      config: "/home/dev/.config",
      data: "/home/dev/.local/share",
      state: "/home/dev/.local/state",
      cache: "/home/dev/.cache",
      temp: "/tmp",
      plugin: "/state/plugin",
    })
    const moved = dirs("/p", { env: { XDG_CONFIG_HOME: "/c", XDG_DATA_HOME: "/d", XDG_STATE_HOME: "/s", XDG_CACHE_HOME: "/k" }, home, temp: "/t" })
    expect([moved.config, moved.data, moved.state, moved.cache]).toEqual(["/c", "/d", "/s", "/k"])
    expect(dirs("/p", { env: { XDG_DATA_HOME: "" }, home }).data).toBe("/home/dev/.local/share")
  })
})

describe("unknownVariables", () => {
  test("lists the names that are not ours", () => {
    expect(unknownVariables("${project}/${nope}/${home}/${also}")).toEqual(["nope", "also"])
    expect(unknownVariables("${project}/x")).toEqual([])
    expect(unknownVariables("no variables, $HOME or {project}")).toEqual([])
  })
})

describe("expandPath", () => {
  test("fills in each variable, and a leading ~", () => {
    expect(expandPath("${config}/opencode", where)).toBe("/home/dev/.config/opencode")
    expect(expandPath("${project}/.env", where)).toBe("/work/app/.env")
    expect(expandPath("~/.aws", where)).toBe("/home/dev/.aws")
    expect(expandPath("~", where)).toBe(home)
    expect(expandPath("${temp}/opencode", where)).toBe("/tmp/opencode")
    expect(expandPath("${plugin}/audit", where)).toBe("/state/plugin/audit")
  })

  test("takes a relative path from the project, and makes the path tidy", () => {
    expect(expandPath(".env", where)).toBe("/work/app/.env")
    expect(expandPath("../other/./x", where)).toBe("/work/other/x")
    expect(expandPath("/etc//hosts", where)).toBe("/etc/hosts")
  })

  test("an unknown variable is an error that names it and lists the ones there are", () => {
    expect(() => expandPath("${nope}/x", where)).toThrow('unknown variable ${nope} in "${nope}/x". Use one of ${project}, ${home}')
  })
})

describe("plainPath", () => {
  test("is for what an agent writes, so a variable is left as the text it is", () => {
    expect(plainPath("${project}/x", where)).toBe("/work/app/${project}/x")
    expect(plainPath("~/x", where)).toBe("/home/dev/x")
    expect(plainPath("rel/x", where)).toBe("/work/app/rel/x")
  })
})

describe("expandKey", () => {
  test("is the absolute path of a key, with the variables and ~ filled in and the wildcards left", () => {
    expect(expandKey("${project}/**/.env", where)).toBe("/work/app/**/.env")
    expect(expandKey("~/.ssh/id_*", where)).toBe("/home/dev/.ssh/id_*")
    expect(expandKey("sub/*.env", where)).toBe("/work/app/sub/*.env")
    expect(expandKey("/a/../b/*", where)).toBe("/b/*")
  })

  test("what a variable stands for is made plain, so a * in your project's name is not a wildcard", () => {
    const odd = dirs("/work/a*b", { env: {}, home: "/home/d?v", temp: "/tmp" })
    expect(expandKey("${project}/x", odd)).toBe("/work/a\\*b/x")
    expect(expandKey("~/x", odd)).toBe("/home/d\\?v/x")
    expect(expandKey("rel/*", odd)).toBe("/work/a\\*b/rel/*")
  })
})
