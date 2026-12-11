import { describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { GUARDED, READS, WRITES, find, guard } from "../../src/sandbox/guard.ts"
import { defaults, effective, resolve, type Entry } from "../../src/sandbox/policy.ts"
import { dirs } from "../../src/sandbox/paths.ts"

const root = realpathSync(mkdtempSync(join(tmpdir(), "unattended-guard-")))
const secret = join(root, "keys", "auth.json")
const docs = join(root, "docs")
mkdirSync(join(root, "keys"))
mkdirSync(join(root, "project"))
mkdirSync(docs)
writeFileSync(secret, "secret")
symlinkSync(secret, join(root, "project", "link"))
symlinkSync(docs, join(root, "project", "docs-link"))
const where = dirs(join(root, "project"), { env: {}, home: join(root, "home"), temp: root })
const real = dirs(join(root, "project"), { env: {}, home: join(root, "home"), temp: join(root, "temp"), plugin: join(root, "plugin") })
const entries: Entry[] = [
  { path: secret, level: "deny", from: "config" },
  { path: docs, level: "read-only", from: "config" },
  { path: join(docs, "drafts"), level: "read-write", from: "config" },
]

describe("which tools", () => {
  test("search and read tools do not write, and the rest do", () => {
    expect(READS).toEqual(["read", "glob", "grep"])
    expect(WRITES).toEqual(["write", "edit", "patch"])
    expect(GUARDED).toEqual([...READS, ...WRITES])
  })
})

describe("find", () => {
  test("finds a denied path in any field of the input, nested ones too, for every tool", () => {
    for (const tool of GUARDED) expect(find(tool, { path: secret }, entries, where)).toBe(secret)
    expect(find("read", { path: "link" }, entries, where)).toBe("link")
    expect(find("edit", { path: "a.ts", edits: [{ file: "../keys/auth.json" }] }, entries, where)).toBe("../keys/auth.json")
  })

  test("leaves ordinary input alone, including search patterns and file contents that name no path", () => {
    expect(find("grep", { pattern: "TODO", path: "src" }, entries, where)).toBeUndefined()
    expect(find("write", { path: "a.ts", content: `line one\nsee ${secret}\nline three` }, entries, where)).toBeUndefined()
    expect(find("read", { path: "README.md", limit: 10 }, entries, where)).toBeUndefined()
  })

  test("text that looks like a template variable is not an error, because an agent wrote it", () => {
    expect(find("grep", { pattern: "${name}", path: "src" }, entries, where)).toBeUndefined()
  })

  test("a search of a directory that holds a protected path is refused with the advice to search with the shell, and the path itself is just protected", async () => {
    const calls: unknown[] = []
    const tools: Record<string, { execute: (input: any, context: any) => Promise<unknown> }> = { grep: { execute: async (input) => void calls.push(input) } }
    guard({ get: (id) => tools[id], update: (id, update) => update(tools[id]!) }, entries, where)
    await expect(tools.grep!.execute({ pattern: "x", path: join(root, "keys") }, {})).rejects.toThrow("holds protected files")
    await expect(tools.grep!.execute({ pattern: "x", path: join(root, "keys") }, {})).rejects.toThrow("Search it with the shell")
    await expect(tools.grep!.execute({ pattern: "x", path: secret }, {})).rejects.toThrow("is protected")
    expect(calls).toEqual([])
  })

  test("a read-only path can be read, searched and listed, and not written, through a link too", () => {
    for (const tool of READS) expect(find(tool, { path: join(docs, "a.md") }, entries, where)).toBeUndefined()
    for (const tool of WRITES) expect(find(tool, { path: join(docs, "a.md") }, entries, where)).toBe(join(docs, "a.md"))
    expect(find("write", { path: "docs-link/a.md" }, entries, where)).toBe("docs-link/a.md")
    expect(find("read", { path: "docs-link/a.md" }, entries, where)).toBeUndefined()
  })

  test("a read-write path inside a read-only one can be written", () => {
    expect(find("write", { path: join(docs, "drafts", "a.md") }, entries, where)).toBeUndefined()
  })

  test("a patch is searched for the path of a restricted entry inside its text", () => {
    const patch = (path: string) => `*** Begin Patch\n*** Update File: ${path}\n@@\n-a\n+b\n*** End Patch`
    expect(find("patch", { patch: patch(secret) }, entries, where)).toBe(secret)
    expect(find("patch", { patch: patch(join(docs, "a.md")) }, entries, where)).toBe(join(docs, "a.md"))
    expect(find("patch", { patch: patch("a.ts") }, entries, where)).toBeUndefined()
  })

  test("a patch is refused for a protected path however its header spells it, relative, with ./ or .., or through a link", () => {
    const patch = (header: string) => `*** Begin Patch\n${header}\n@@\n-a\n+b\n*** End Patch`
    for (const path of ["../docs/a.md", "./../docs/a.md", "../project/../docs/a.md", "docs-link/a.md"]) {
      expect(find("patch", { patch: patch(`*** Update File: ${path}`) }, entries, where)).toBeString()
    }
    for (const header of [`*** Add File: ../docs/new.md`, `*** Delete File: ../docs/a.md`, `*** Move to: ../docs/b.md`]) {
      expect(find("patch", { patch: patch(header) }, entries, where)).toBeString()
    }
    expect(find("patch", { patch: patch("*** Update File: ../docs/drafts/a.md") }, entries, where)).toBeUndefined()
    expect(find("patch", { patch: patch("*** Update File: src/a.ts") }, entries, where)).toBeUndefined()
  })

  test("a unified diff is read the same way, with or without the a/ and b/ prefixes", () => {
    const diff = (from: string, to: string) => `diff --git a/${from} b/${to}\n--- a/${from}\n+++ b/${to}\n@@ -1 +1 @@\n-a\n+b\n`
    expect(find("patch", { patch: diff("../docs/a.md", "../docs/a.md") }, entries, where)).toBeString()
    expect(find("patch", { patch: "--- ../docs/a.md\n+++ ../docs/a.md\n@@ -1 +1 @@\n-a\n+b\n" }, entries, where)).toBeString()
    expect(find("patch", { patch: diff("src/a.ts", "src/a.ts") }, entries, where)).toBeUndefined()
    expect(find("patch", { patch: "--- /dev/null\n+++ b/src/new.ts\n@@ -0,0 +1 @@\n+x\n" }, entries, where)).toBeUndefined()
  })

  test("a patch of an ordinary file passes under the default policy, where / is denied and a slash is in every diff header", () => {
    const base = effective(resolve({ defaults: defaults({ platform: "linux" }) }, real))
    const diff = "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-x / y\n+x / z\n"
    expect(find("patch", { patch: diff }, base, real)).toBeUndefined()
    expect(find("patch", { patch: "*** Begin Patch\n*** Update File: src/a.ts\n@@\n-a\n+b\n*** End Patch" }, base, real)).toBeUndefined()
    expect(find("patch", { patch: "--- a/opencode.json\n+++ b/opencode.json\n@@ -1 +1 @@\n-a\n+b\n" }, base, real)).toBeString()
  })

  test("what a tool is given to match or write is not taken for a path", () => {
    const base = effective(resolve({ defaults: defaults({ platform: "linux" }) }, real))
    expect(find("grep", { pattern: ".env", path: "src" }, base, real)).toBeUndefined()
    expect(find("grep", { pattern: "/", path: "src", include: "opencode.json" }, base, real)).toBeUndefined()
    expect(find("grep", { pattern: "~", path: "src" }, base, real)).toBeUndefined()
    expect(find("edit", { filePath: "README.md", oldString: "opencode.json", newString: "opencode.jsonc" }, base, real)).toBeUndefined()
    expect(find("edit", { filePath: "a.ts", oldString: "/", newString: "-" }, base, real)).toBeUndefined()
    expect(find("write", { filePath: "notes.txt", content: ".env" }, base, real)).toBeUndefined()
    expect(find("edit", { filePath: "opencode.json", oldString: "a", newString: "b" }, base, real)).toBe("opencode.json")
    expect(find("write", { filePath: ".env", content: "a" }, base, real)).toBe(".env")
  })

  test("a diff is read when its paths are quoted, renamed or copied, or followed by a timestamp", () => {
    const base = effective(resolve({ defaults: defaults({ platform: "linux" }) }, real))
    const hit = (patch: string) => find("patch", { patch }, base, real)
    expect(hit('--- "a/opencode.json"\n+++ "b/opencode.json"\n@@ -1 +1 @@\n-a\n+b\n')).toBeString()
    expect(hit('--- a/x\n+++ "b/.env"\n@@ -1 +1 @@\n-a\n+b\n')).toBeString()
    expect(hit('--- "a/caf\\303\\251/.env"\n+++ "b/caf\\303\\251/.env"\n@@ -1 +1 @@\n-a\n+b\n')).toBeString()
    expect(hit("diff --git a/x.ts b/opencode.json\nsimilarity index 100%\nrename from x.ts\nrename to opencode.json\n")).toBeString()
    expect(hit("diff --git a/opencode.json b/y.json\nsimilarity index 100%\ncopy from opencode.json\ncopy to y.json\n")).toBeString()
    expect(hit("diff --git a/y.json b/opencode.json\nsimilarity index 100%\ncopy from y.json\ncopy to opencode.json\n")).toBeString()
    expect(hit("--- a/opencode.json 2026-01-01 00:00:00.000000000 +0000\n+++ b/opencode.json 2026-01-02 00:00:00 +0000\n@@ -1 +1 @@\n-a\n+b\n")).toBeString()
    expect(hit("--- a/src/ok.ts 2026-01-01 00:00:00\n+++ b/src/ok.ts 2026-01-02 00:00:00\n@@ -1 +1 @@\n-a\n+b\n")).toBeUndefined()
  })

  test("a grep over a directory that holds a denied file is blocked, and a read or write of that directory is not", () => {
    expect(find("grep", { pattern: "x", path: join(root, "keys") }, entries, where)).toBe(join(root, "keys"))
    expect(find("grep", { pattern: "x", path: root }, entries, where)).toBe(root)
    expect(find("read", { path: join(root, "keys") }, entries, where)).toBeUndefined()
    expect(find("glob", { pattern: "*", path: join(root, "keys") }, entries, where)).toBeUndefined()
  })
})

function editor(ids: string[]) {
  const runs: unknown[] = []
  const tools = new Map(
    ids.map((id) => [id, { execute: async (input: unknown, _context?: unknown) => (runs.push([id, input]), `ran ${id}`) }]),
  )
  return {
    runs,
    tools,
    get: (id: string) => tools.get(id),
    update: (id: string, update: (tool: any) => void) => {
      const tool = tools.get(id)
      if (tool) update(tool)
    },
  }
}

describe("guard", () => {
  test("wraps each file tool: a path out of reach fails with a message and never runs, anything else runs as before", async () => {
    const fake = editor([...GUARDED, "shell"])
    expect(guard(fake, entries, where)).toEqual([])
    await expect(fake.tools.get("read")!.execute({ path: secret }, {})).rejects.toThrow(`${secret} is protected. Do not reach it another way.`)
    await expect(fake.tools.get("write")!.execute({ path: join(docs, "a.md") }, {})).rejects.toThrow("is protected")
    expect(fake.runs).toEqual([])
    expect(await fake.tools.get("read")!.execute({ path: join(docs, "a.md") }, {})).toBe("ran read")
    expect(await fake.tools.get("write")!.execute({ path: "a.ts" }, {})).toBe("ran write")
    expect(fake.runs).toEqual([["read", { path: join(docs, "a.md") }], ["write", { path: "a.ts" }]])
  })

  test("tells whoever asked which tool, what path and which session, for each refusal and no other call", async () => {
    const fake = editor(GUARDED)
    const refused: unknown[] = []
    guard(fake, entries, where, (tool, hit, sessionID) => refused.push([tool, hit, sessionID]))
    await fake.tools.get("read")!.execute({ path: "a.ts" }, { sessionID: "s1" })
    await expect(fake.tools.get("grep")!.execute({ pattern: "x", path: join(root, "keys") }, { sessionID: "s2" })).rejects.toThrow()
    await expect(fake.tools.get("read")!.execute({ path: secret }, undefined)).rejects.toThrow()
    expect(refused).toEqual([
      ["grep", join(root, "keys"), "s2"],
      ["read", secret, ""],
    ])
  })

  test("names the tools that are missing", () => {
    expect(guard(editor(["read", "grep"]), entries, where)).toEqual(["glob", "write", "edit", "patch"])
  })
})
