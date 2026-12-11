import { describe, expect, test } from "bun:test"
import { parseArgs, wantsHelp } from "../../cli/args.ts"

const spec = { flags: ["--json"], values: ["--since", "--limit"], many: ["--config"] }

describe("parseArgs", () => {
  test("reads a value after a space or after =, a flag, and an option given more than once", () => {
    const parsed = parseArgs(["--since", "7d", "--limit=0", "--json", "--config", "a", "--config=b"], spec)
    expect(parsed.value("--since")).toBe("7d")
    expect(parsed.value("--limit")).toBe("0")
    expect(parsed.flag("--json")).toBe(true)
    expect(parsed.all("--config")).toEqual(["a", "b"])
    expect(parsed.value("--nothing")).toBeUndefined()
    expect(parsed.flag("--nothing")).toBe(false)
  })

  test("an option the command does not have is an error, so a typo does not change the report unseen", () => {
    expect(() => parseArgs(["--sinse", "7d"], spec)).toThrow("unknown option --sinse")
    expect(() => parseArgs(["stray"], spec)).toThrow('unexpected argument "stray"')
  })

  test("a value left out is an error, and the next option is not taken for it", () => {
    expect(() => parseArgs(["--since"], spec)).toThrow("--since needs a value")
    expect(() => parseArgs(["--since", "--json"], spec)).toThrow("--since needs a value")
    expect(() => parseArgs(["--since="], spec).value("--since")).not.toThrow()
  })

  test("a flag takes no value, and an option that is not repeatable is given once", () => {
    expect(() => parseArgs(["--json=1"], spec)).toThrow("--json takes no value")
    expect(() => parseArgs(["--since", "1d", "--since", "2d"], spec)).toThrow("--since was given twice")
  })

  test("wantsHelp sees either spelling", () => {
    expect(wantsHelp(["--since", "-h"])).toBe(true)
    expect(wantsHelp(["--help"])).toBe(true)
    expect(wantsHelp(["--since"])).toBe(false)
  })
})
