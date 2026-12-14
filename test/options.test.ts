import { describe, expect, test } from "bun:test"
import { DEFAULT_DATA_DIR } from "../src/audit/audit.ts"
import { parseOptions } from "../src/options.ts"

const JUDGE = { provider: "openrouter", model: "a/b" }

describe("parseOptions defaults", () => {
  test("only the judge options are needed; everything else has a default", () => {
    expect(parseOptions({ judge: JUDGE })).toEqual({
      provider: "openrouter",
      judge: { model: "a/b" },
      stopAfter: 5,
      dataDir: DEFAULT_DATA_DIR,
      auditLog: { enabled: true },
      sandbox: { enabled: false, filesystem: {}, env: [], network: "allow" },
      projects: {},
    })
  })

  test("provider and stopAfter are taken out of the options handed to the provider", () => {
    const settings = parseOptions({ judge: { ...JUDGE, modality: "completion", stopAfter: 5 } })
    expect(settings.provider).toBe("openrouter")
    expect(settings.judge).toEqual({ model: "a/b", modality: "completion" })
  })

  test("apiStyle from earlier versions names a provider: openai became openai-compatible", () => {
    const old = { model: "a/b", baseURL: "http://localhost:8080/v1" }
    expect(parseOptions({ judge: { ...old, apiStyle: "openai" } })).toMatchObject({ provider: "openai-compatible", judge: old })
    expect(parseOptions({ judge: { ...old, apiStyle: "other" } }).provider).toBe("other")
  })
})

describe("parseOptions overrides", () => {
  test("every option can be set", () => {
    expect(
      parseOptions({ judge: { ...JUDGE, stopAfter: 7 }, dataDir: "/tmp/data", auditLog: { enabled: false } }),
    ).toMatchObject({ stopAfter: 7, dataDir: "/tmp/data", auditLog: { enabled: false } })
  })

  test("the options of earlier versions still work", () => {
    expect(parseOptions({ judge: JUDGE, escalateAfter: 7 }).stopAfter).toBe(7)
    expect(parseOptions({ judge: JUDGE, auditDir: "/tmp/audit" })).toMatchObject({ dataDir: "/tmp/audit", auditLog: { enabled: true } })
    expect(parseOptions({ judge: JUDGE, auditDir: false }).auditLog.enabled).toBe(false)
  })

  test("the newer options win over the earlier ones", () => {
    const settings = parseOptions({
      judge: { ...JUDGE, stopAfter: 4 },
      escalateAfter: 9,
      dataDir: "/tmp/data",
      auditDir: "/tmp/audit",
      auditLog: { enabled: true },
    })
    expect(settings).toMatchObject({ stopAfter: 4, dataDir: "/tmp/data", auditLog: { enabled: true } })
    expect(parseOptions({ judge: JUDGE, auditDir: false, auditLog: { enabled: true } }).auditLog.enabled).toBe(true)
  })

  test("stopAfter is set under judge, and escalateAfter, its old name, still works in both places", () => {
    expect(parseOptions({ judge: { ...JUDGE, stopAfter: 7 } }).stopAfter).toBe(7)
    expect(parseOptions({ judge: { ...JUDGE, escalateAfter: 6 } }).stopAfter).toBe(6)
    expect(parseOptions({ judge: JUDGE, escalateAfter: 4 }).stopAfter).toBe(4)
    expect(parseOptions({ judge: { ...JUDGE, stopAfter: 2, escalateAfter: 9 } }).stopAfter).toBe(2)
    expect(parseOptions({ judge: { ...JUDGE, stopAfter: 2 } }).judge).toEqual({ model: "a/b" })
    expect(() => parseOptions({ judge: { ...JUDGE, stopAfter: 0 } })).toThrow("judge.stopAfter must be an integer of at least 1")
  })

  test("sandbox.env takes names and patterns, with ! to keep one, and refuses anything else", () => {
    expect(parseOptions({ judge: JUDGE, sandbox: { env: ["AWS_*", "!SSH_AUTH_SOCK"] } }).sandbox.env).toEqual(["AWS_*", "!SSH_AUTH_SOCK"])
    for (const env of ["AWS_*", ["A=B"], [""], ["!"], [1]]) expect(() => parseOptions({ judge: JUDGE, sandbox: { env } })).toThrow("sandbox.env")
  })

  test("sandbox.network is allow, deny or loopback, and allow when not set", () => {
    expect(parseOptions({ judge: JUDGE, sandbox: {} }).sandbox.network).toBe("allow")
    for (const network of ["allow", "deny", "loopback"] as const) expect(parseOptions({ judge: JUDGE, sandbox: { network } }).sandbox.network).toBe(network)
    for (const network of ["local", "off", true, ""]) expect(() => parseOptions({ judge: JUDGE, sandbox: { network } })).toThrow("sandbox.network must be one of allow, deny, loopback")
  })

  test("the sandbox can be switched on, and given a level for each path", () => {
    const filesystem = { "~/.aws": "deny", "${project}/.git/hooks": "read-only", "~/.aws/config": "read-write" } as const
    expect(parseOptions({ judge: JUDGE, sandbox: { enabled: true, filesystem } }).sandbox).toEqual({ enabled: true, filesystem, env: [], network: "allow" })
    expect(parseOptions({ judge: JUDGE, sandbox: { enabled: true } }).sandbox).toEqual({ enabled: true, filesystem: {}, env: [], network: "allow" })
  })

  test("projects override the sandbox of the directories they name", () => {
    const projects = { "~/work/api": { sandbox: { filesystem: { "${project}/.env": "read-write" } } }, "/srv": {} } as const
    expect(parseOptions({ judge: JUDGE, projects }).projects).toEqual({ "~/work/api": { filesystem: { "${project}/.env": "read-write" }, env: [] }, "/srv": { filesystem: {}, env: [] } })
  })

  test("a project can also keep or drop environment variables, with the same entries as the sandbox", () => {
    const projects = { "/srv": { sandbox: { env: ["!PROJECT_TOKEN", "AWS_*"] } } }
    expect(parseOptions({ judge: JUDGE, projects }).projects).toEqual({ "/srv": { filesystem: {}, env: ["!PROJECT_TOKEN", "AWS_*"] } })
    expect(() => parseOptions({ judge: JUDGE, projects: { "/srv": { sandbox: { env: "X" } } } })).toThrow('projects["/srv"].sandbox.env must be a list')
    expect(() => parseOptions({ judge: JUDGE, projects: { "/srv": { sandbox: { env: ["a b"] } } } })).toThrow('projects["/srv"].sandbox.env has "a b"')
  })

  test("a sandbox option of the wrong shape is refused, naming it", () => {
    const bad = (sandbox: unknown) => () => parseOptions({ judge: JUDGE, sandbox: sandbox as never })
    expect(bad(true)).toThrow("sandbox must be an object")
    expect(bad({ enabled: "yes" })).toThrow("sandbox.enabled must be true or false")
    expect(bad({ filesystem: [] })).toThrow("sandbox.filesystem must be an object from a path to deny, read-only, read-write")
    expect(bad({ filesystem: { "~/.aws": "none" } })).toThrow('sandbox.filesystem["~/.aws"] must be one of deny, read-only, read-write')
    expect(bad({ filesystem: { " ": "deny" } })).toThrow("sandbox.filesystem has an empty path")
  })

  test("a key the sandbox does not have is refused, because a misspelled one protects nothing", () => {
    const bad = (sandbox: unknown) => () => parseOptions({ judge: JUDGE, sandbox: sandbox as never })
    expect(bad({ enable: true })).toThrow("sandbox.enable is not an option. The options are enabled, filesystem")
    expect(bad({ files: { "~/.aws": "deny" } })).toThrow("sandbox.files is not an option (files is now filesystem")
    expect(bad({ required: true })).toThrow("sandbox.required is not an option (there is no such option")
  })

  test("a variable that does not exist is refused, naming it", () => {
    expect(() => parseOptions({ judge: JUDGE, sandbox: { filesystem: { "${nope}/x": "deny" } } })).toThrow('unknown variable ${nope} in "${nope}/x"')
    expect(() => parseOptions({ judge: JUDGE, projects: { "${nope}": {} } })).toThrow("unknown variable ${nope}")
    expect(() => parseOptions({ judge: JUDGE, dataDir: "${nope}/x" })).toThrow("unknown variable ${nope}")
  })

  test("${project} is for paths in the sandbox, and not for what picks the project or where the plugin keeps its files", () => {
    expect(() => parseOptions({ judge: JUDGE, projects: { "${project}": {} } })).toThrow("cannot use ${project}")
    expect(() => parseOptions({ judge: JUDGE, dataDir: "${project}/.data" })).toThrow("dataDir cannot use ${project}")
    expect(() => parseOptions({ judge: JUDGE, dataDir: "${plugin}/x" })).toThrow("dataDir cannot use ${plugin}")
  })

  test("a pattern may use * and ?, and ** only as a whole segment", () => {
    const sandbox = (path: string) => () => parseOptions({ judge: JUDGE, sandbox: { filesystem: { [path]: "deny" } } })
    expect(sandbox("${project}/**/.env")).not.toThrow()
    expect(sandbox("~/.ssh/id_*")).not.toThrow()
    expect(sandbox("${project}/a**b")).toThrow("** must be a whole segment")
    expect(sandbox("${project}/**x/.env")).toThrow("** must be a whole segment")
  })

  test("a project is named by a directory, which has no wildcard", () => {
    expect(() => parseOptions({ judge: JUDGE, projects: { "~/work/*": {} } })).toThrow("names a directory, so it cannot hold * or ?")
  })

  test("projects of the wrong shape are refused, with the keys they may have", () => {
    const bad = (projects: unknown) => () => parseOptions({ judge: JUDGE, projects: projects as never })
    expect(bad([])).toThrow("projects must be an object")
    expect(bad({ "/a": true })).toThrow('projects["/a"] must be an object')
    expect(bad({ "/a": { sandbx: {} } })).toThrow('projects["/a"].sandbx is not an option. The options are sandbox')
    expect(bad({ "/a": { sandbox: { file: {} } } })).toThrow('projects["/a"].sandbox.file is not an option. The options are filesystem')
    expect(bad({ "/a": { sandbox: { filesystem: { "/x": "all" } } } })).toThrow('projects["/a"].sandbox.filesystem["/x"] must be one of')
  })

  test("a relative dataDir is taken from the directory OpenCode is in, not from where the process happens to be", () => {
    expect(parseOptions({ judge: JUDGE, dataDir: "logs" }, "/work/app").dataDir).toBe("/work/app/logs")
    expect(parseOptions({ judge: JUDGE, dataDir: "/abs/logs" }, "/work/app").dataDir).toBe("/abs/logs")
  })

  test("dataDir takes variables and ~", () => {
    expect(parseOptions({ judge: JUDGE, dataDir: "~/logs" }).dataDir).toBe(`${process.env.HOME}/logs`)
    expect(parseOptions({ judge: JUDGE, dataDir: "${state}/mine" }).dataDir).toMatch(/\/mine$/)
  })

  test("unknown options from earlier versions are ignored, while misspelled keys are refused", () => {
    expect(parseOptions({ judge: JUDGE, context: { maxUserMessages: 2 } })).toEqual(parseOptions({ judge: JUDGE }))
    expect(() => parseOptions({ judge: JUDGE, sandbx: { enabled: true } })).toThrow("options.sandbx is not an option")
    expect(() => parseOptions({ judge: JUDGE, auditLog: { enable: false } })).toThrow("auditLog.enable is not an option")
  })
})

describe("parseOptions rejections, for blank paths", () => {
  test("a dataDir or auditDir of only spaces is refused", () => {
    expect(() => parseOptions({ judge: JUDGE, dataDir: "   " })).toThrow("dataDir must be a directory path")
    expect(() => parseOptions({ judge: JUDGE, auditDir: "  " })).toThrow("auditDir must be a directory path or false")
  })
})

describe("parseOptions rejections", () => {
  const fails = (options: Record<string, unknown>, message: string) =>
    expect(() => parseOptions(options)).toThrow(message)

  test("a string judge from the old format gets a clear message", () => {
    fails({ judge: "openai" }, "judge must be an object")
  })

  test.each([[0], [1.5], ["3"]])("stopAfter rejects %p, and so does its old name", (value) => {
    fails({ judge: { ...JUDGE, stopAfter: value } }, "judge.stopAfter must be an integer of at least 1")
    fails({ judge: { ...JUDGE, escalateAfter: value } }, "judge.stopAfter must be an integer of at least 1")
    fails({ judge: JUDGE, escalateAfter: value }, "judge.stopAfter must be an integer of at least 1")
  })

  test.each([[true], [""], [5]])("dataDir rejects %p", (value) => {
    fails({ judge: JUDGE, dataDir: value }, "dataDir must be a directory path")
  })

  test.each([[true], [""]])("auditDir rejects %p", (value) => {
    fails({ judge: JUDGE, auditDir: value }, "auditDir must be a directory path or false")
  })

  test.each([[true], ["off"], [[]]])("auditLog rejects %p", (value) => {
    fails({ judge: JUDGE, auditLog: value }, "auditLog must be an object")
  })

  test.each([["yes"], [1], [null]])("auditLog.enabled rejects %p", (value) => {
    fails({ judge: JUDGE, auditLog: { enabled: value } }, "auditLog.enabled must be true or false")
  })

  test("a provider is required, and a config from before providers says what to add", () => {
    fails({}, "judge.provider is required")
    fails({ judge: { model: "a/b", baseURL: "https://x.example/v1" } }, 'judge.provider is required, for example "openrouter"')
  })

  test("provider must be a non-empty string", () => {
    fails({ judge: { ...JUDGE, provider: "" } }, "judge.provider must be a non-empty string")
    fails({ judge: { ...JUDGE, provider: 1 } }, "judge.provider must be a non-empty string")
  })
})
