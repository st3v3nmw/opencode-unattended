export interface Spec {
  /** Options that stand alone. */
  flags?: readonly string[]
  /** Options that take a value. */
  values?: readonly string[]
  /** The values options that may be given more than once. */
  many?: readonly string[]
}

export interface Parsed {
  flag(name: string): boolean
  value(name: string): string | undefined
  all(name: string): string[]
}

export const wantsHelp = (args: readonly string[]) => args.includes("--help") || args.includes("-h")

/** Reads `--name value` and `--name=value`. Anything the command does not know, a value left out, and a stray word are errors, since an option that is ignored changes what the report says without a sign of it. */
export function parseArgs(args: readonly string[], { flags = [], values = [], many = [] }: Spec): Parsed {
  const takes = new Set([...values, ...many])
  const found = new Map<string, string[]>()
  const set = new Set<string>()
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (!arg.startsWith("--")) throw new Error(`unexpected argument "${arg}"`)
    const equals = arg.indexOf("=")
    const name = equals === -1 ? arg : arg.slice(0, equals)
    if (flags.includes(name)) {
      if (equals !== -1) throw new Error(`${name} takes no value`)
      set.add(name)
      continue
    }
    if (!takes.has(name)) throw new Error(`unknown option ${name}`)
    const value: string | undefined = equals === -1 ? args[++i] : arg.slice(equals + 1)
    if (value === undefined || (equals === -1 && value.startsWith("--"))) throw new Error(`${name} needs a value`)
    const earlier = found.get(name) ?? []
    if (earlier.length && !many.includes(name)) throw new Error(`${name} was given twice`)
    found.set(name, [...earlier, value])
  }
  return {
    flag: (name) => set.has(name),
    value: (name) => found.get(name)?.[0],
    all: (name) => found.get(name) ?? [],
  }
}
