import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { find } from "../../src/sandbox/guard.ts"
import { canonical, defaults, effective, levelOf, resolve, type Files } from "../../src/sandbox/policy.ts"
import { dirs } from "../../src/sandbox/paths.ts"
import { createSandbox } from "../../src/sandbox/wrapper.ts"

describe.skipIf(process.platform !== "darwin")("on macOS, a pattern in the policy", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "unattended-patterns-")))
  const project = join(root, "work", "app")
  const names = ["sub", "sub/deep", "examples", "a.b+c(d)", "we ird^$|{}]", 'q"uote', "back\\slash", "é", "keys"]
  for (const name of names) mkdirSync(join(project, name), { recursive: true })
  const files = [".env", ".envx", "x.env.example", "y.env", "plain.txt", "keys/a.pem", "keys/b.txt"]
  for (const dir of ["", ...names]) for (const file of files) writeFileSync(join(project, dir, file.replace(/^keys\//, "").replace("/", "_")), `data ${dir}/${file}`)
  symlinkSync(join(project, ".env"), join(project, "link-to-env"))
  symlinkSync(join(project, ".envx"), join(project, "x.env"))

  const filesystem: Files = {
    "${project}/**/.env": "deny",
    "${project}/examples/.env": "read-write",
    "${project}/**/*.pem": "read-only",
    "${project}/**/*.env": "read-only",
  }
  const where = dirs(project, { env: {}, home: join(root, "home"), temp: join(root, "scratch"), plugin: join(root, "plugin") })
  const entries = effective(resolve({ defaults: defaults({ git: [] }), config: filesystem }, where, { platform: "darwin" }))
  const box = createSandbox({ entries, dir: join(root, "plugin", "sandbox") })

  const sh = (script: string, ...args: string[]) => spawnSync(box.wrapper("/bin/sh"), ["-c", script, "sh", ...args], { encoding: "utf8", timeout: 15_000 })
  const readable = (path: string) => sh('cat "$1"', path).status === 0
  const writable = (path: string) => sh('printf x >> "$1"', path).status === 0

  const all = ["", ...names].flatMap((dir) => readdirOf(join(project, dir)))
  function readdirOf(dir: string): string[] {
    return (require("node:fs").readdirSync(dir, { withFileTypes: true }) as { name: string; isFile(): boolean; isSymbolicLink(): boolean }[])
      .filter((entry) => entry.isFile() || entry.isSymbolicLink())
      .map((entry) => join(dir, entry.name))
  }

  test("starts", () => {
    expect(box.probe()).toBeUndefined()
  })

  test("the kernel and the guard agree on every file in the tree, for reading and for writing", () => {
    expect(all.length).toBeGreaterThan(50)
    for (const path of all) {
      const level = levelOf(canonical(path), entries)
      expect([path, readable(path)]).toEqual([path, level !== "deny"])
      expect([path, writable(path)]).toEqual([path, level === "read-write"])
    }
  })

  test("the cases the policy was written for come out as it says", () => {
    const level = (path: string) => levelOf(canonical(path), entries)
    expect(level(join(project, ".env"))).toBe("deny")
    expect(level(join(project, "sub/deep/.env"))).toBe("deny")
    expect(level(join(project, "we ird^$|{}]/.env"))).toBe("deny")
    expect(level(join(project, "link-to-env"))).toBe("deny")
    expect(level(join(project, "examples/.env"))).toBe("read-write")
    expect(level(join(project, "sub/y.env"))).toBe("read-only")
    expect(level(join(project, ".envx"))).toBe("read-write")
    expect(level(join(project, "x.env"))).toBe("read-write")
    expect(level(join(project, "keys/a.pem"))).toBe("read-only")
  })

  test("a file that does not exist yet is covered, and so is the same name in another case", () => {
    expect(sh('mkdir -p "$1" && printf x > "$1/.env"', join(project, "fresh")).status).not.toBe(0)
    expect(sh('printf x > "$1"', join(project, "sub", ".ENV")).status).not.toBe(0)
    expect(sh('printf x > "$1"', join(project, "sub", "new.txt")).status).toBe(0)
  })

  test("the guard refuses what the kernel would, however the path is spelled, and a search of a directory that holds one", () => {
    expect(find("read", { path: ".env" }, entries, where)).toBe(".env")
    expect(find("read", { path: "sub/../sub/deep/.env" }, entries, where)).toBeString()
    expect(find("read", { path: "link-to-env" }, entries, where)).toBeString()
    expect(find("write", { path: "sub/y.env" }, entries, where)).toBeString()
    expect(find("read", { path: "sub/y.env" }, entries, where)).toBeUndefined()
    expect(find("write", { path: "examples/.env" }, entries, where)).toBeUndefined()
    expect(find("grep", { pattern: "x", path: "." }, entries, where)).toBe(".")
    expect(find("grep", { pattern: "x", path: "sub" }, entries, where)).toBe("sub")
    expect(find("grep", { pattern: "x", path: "examples" }, entries, where)).toBeUndefined()
    expect(find("grep", { pattern: "TODO" }, entries, where)).toBe(project)
  })

  test("a directory that holds a protected file cannot be moved or deleted, and the rest of the tree is not held", () => {
    const out = join(root, "out")
    mkdirSync(out, { recursive: true })
    expect(sh('mv "$1" "$2"', join(project, "sub"), join(out, "sub")).status).not.toBe(0)
    expect(sh('mv "$1" "$2"', join(project, "sub", "deep"), join(out, "deep")).status).not.toBe(0)
    expect(sh('mv "$1" "$2"', join(project, "sub"), join(project, "sub2")).status).not.toBe(0)
    expect(sh('rmdir "$1"', join(project, "sub", "deep")).status).not.toBe(0)
    expect(existsSync(join(project, "sub", ".env"))).toBe(true)
    expect(sh('mkdir "$1" && mv "$1" "$2"', join(project, "fresh2"), join(project, "fresh3")).status).toBe(0)
    expect(sh('mv "$1" "$2"', join(project, "sub", "plain.txt"), join(project, "sub", "renamed.txt")).status).toBe(0)
    expect(sh('printf x > "$1"', join(project, "sub", "new.txt")).status).toBe(0)
  })

  test("the denied files are still there, and unchanged", () => {
    expect(readFileSync(join(project, ".env"), "utf8")).toBe("data /.env")
  })
})
