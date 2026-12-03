import { statSync } from "node:fs"
import { PatternError, expand, type Glob, plainPath, type Dirs } from "./paths.ts"
import { canonical, holdsDenied, levelOf, type Entry } from "./policy.ts"

/** File tools run inside OpenCode, where the shell sandbox does not reach. */
export const READS = ["read", "glob", "grep"]
export const WRITES = ["write", "edit", "patch"]
export const GUARDED = [...READS, ...WRITES]

const MAX_PATH_CHARS = 4096

const REMEMBER_MS = 15_000
const known = new WeakMap<Glob, { at: number; paths: string[] | undefined }>()

function matched(glob: Glob): string[] | undefined {
  const hit = known.get(glob)
  if (hit && Date.now() - hit.at < REMEMBER_MS) return hit.paths
  let paths: string[] | undefined
  try {
    paths = expand(glob)
  } catch (error) {
    if (!(error instanceof PatternError)) throw error
  }
  known.set(glob, { at: Date.now(), paths })
  return paths
}

const isDirectory = (path: string) => {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

interface Editor {
  get(id: string): unknown
  update(id: string, update: (tool: { execute: (input: any, context: any) => Promise<unknown> }) => void): void
}

function strings(value: unknown): string[] {
  if (typeof value === "string") return [value]
  if (value && typeof value === "object") return Object.values(value).flatMap(strings)
  return []
}

function reaches(tool: string, path: string, entries: readonly Entry[], where: Dirs): boolean {
  const real = canonical(plainPath(path, where))
  const level = levelOf(real, entries)
  if (level === "deny") return true
  if (level === "read-only" && WRITES.includes(tool)) return true
  // A search reads everything under its directory. Any input string is taken for a path, so only an existing directory counts.
  return tool === "grep" && isDirectory(real) && holdsDenied(real, entries, matched)
}

const PATCH_HEADERS = [/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm, /^\*\*\* Move to: (.+)$/gm, /^(?:---|\+\+\+) (.+?)(?:\t.*)?$/gm]

/** The paths a patch changes, from the headers of its formats. A diff may prefix them with a/ or b/, so both spellings are given. */
function patched(text: string): string[] {
  const paths = PATCH_HEADERS.flatMap((header) => [...text.matchAll(header)].map((match) => match[1]!.trim()))
  return paths.flatMap((path) => (/^[ab]\//.test(path) ? [path, path.slice(2)] : [path])).filter((path) => path && path !== "/dev/null")
}

export function find(tool: string, input: unknown, entries: readonly Entry[], where: Dirs): string | undefined {
  for (const text of strings(input)) {
    if (tool === "patch") {
      const hit = patched(text).find((path) => reaches(tool, path, entries, where))
      if (hit !== undefined) return hit
      if (entries.some((entry) => entry.level !== "read-write" && text.includes(entry.path))) return text
    }
    if (text.length > MAX_PATH_CHARS || text.includes("\n")) continue
    if (reaches(tool, text, entries, where)) return text
  }
  const named = typeof input === "object" && input !== null && typeof (input as { path?: unknown }).path === "string"
  if (tool === "grep" && !named && reaches(tool, where.project, entries, where)) return where.project
}

export type Refused = (tool: string, hit: string, sessionID: string) => void

/** Fails a call that reaches a forbidden path before OpenCode checks permissions. With `broken`, every call fails with that message. Returns the tools that were missing. */
export function guard(editor: Editor, entries: readonly Entry[], where: Dirs, refused?: Refused, broken?: string): string[] {
  const missing: string[] = []
  for (const id of GUARDED) {
    if (!editor.get(id)) {
      missing.push(id)
      continue
    }
    editor.update(id, (tool) => {
      const run = tool.execute
      tool.execute = async (input, context) => {
        if (broken !== undefined) throw new Error(broken)
        const hit = find(id, input, entries, where)
        if (hit !== undefined) {
          refused?.(id, hit, String(context?.sessionID ?? ""))
          const shown = hit.length > 200 ? hit.slice(0, 200) + "…" : hit
          if (id === "grep" && levelOf(canonical(plainPath(hit, where)), entries) !== "deny") {
            throw new Error(`${shown} holds protected files, which this tool would read. Search it with the shell instead, for example with rg, which skips what it may not read. Do not use the shell to read the protected files themselves.`)
          }
          throw new Error(`${shown} is protected. Do not reach it another way. If it is essential, stop and tell the user what you need and why.`)
        }
        return run(input, context)
      }
    })
  }
  return missing
}
