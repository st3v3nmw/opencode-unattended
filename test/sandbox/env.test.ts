import { describe, expect, test } from "bun:test"
import { JUDGE_KEY, scrub } from "../../src/sandbox/env.ts"

const names = (env: Record<string, string>, config: string[] = []) => scrub(env, config).map(({ name, why }) => `${name}:${why}`)

describe("scrub", () => {
  test("drops what is named like a credential, and nothing else", () => {
    expect(names({ GITHUB_TOKEN: "x", AWS_SECRET_ACCESS_KEY: "x", DB_PASSWORD: "x", NPM_CONFIG__AUTH: "x", OPENAI_API_KEY: "x", GPG_PRIVATE_KEY: "x" })).toEqual([
      "AWS_SECRET_ACCESS_KEY:name",
      "DB_PASSWORD:name",
      "GITHUB_TOKEN:name",
      "GPG_PRIVATE_KEY:name",
      "NPM_CONFIG__AUTH:name",
      "OPENAI_API_KEY:name",
    ])
    expect(names({ KEYBOARD_LAYOUT: "us", COOKIE_JAR: "/j", PATH: "/bin", HOME: "/h", GIT_AUTHOR_NAME: "me", GIT_AUTHOR_EMAIL: "a@b", NVM_DIR: "/n", PWD: "/p", TERM: "xterm" })).toEqual([])
  })

  test("drops the ssh agent and the reviewer's key whatever they are named", () => {
    expect(names({ SSH_AUTH_SOCK: "/s", SECURITYSESSIONID: "1", [JUDGE_KEY]: "x" })).toEqual([`${JUDGE_KEY}:judge`, "SECURITYSESSIONID:default", "SSH_AUTH_SOCK:default"])
  })

  test("drops a value shaped like a key under a harmless name", () => {
    const keys = {
      A: "sk-ant-api03-abcdefghijklmnop",
      B: "ghp_" + "a".repeat(36),
      C: "AKIAABCDEFGHIJKLMNOP",
      D: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc-def_ghi",
      E: "-----BEGIN OPENSSH PRIVATE KEY-----",
      F: "postgres://app:hunter2@db.internal/app",
      G: "Bearer sk-abcdefghijklmnopqrstuv",
      H: "xoxb-123456789012-abcdef",
    }
    expect(names(keys)).toEqual(Object.keys(keys).map((name) => `${name}:value`))
  })

  test("keeps values that only resemble keys", () => {
    expect(names({ A: "https://example.com/path", B: "postgres://db.internal/app", C: "a3f9c2d1b4e5f60718293a4b5c6d7e8f", D: "ask-me-anything-about-it", E: "https://pub@o1.ingest.sentry.io/2" })).toEqual([])
  })

  test("sandbox.env adds names and patterns, and ! keeps one the defaults would drop, except the reviewer's key", () => {
    const env = { FOO_ID: "1", AWS_REGION: "x", SSH_AUTH_SOCK: "/s", GITHUB_TOKEN: "t", K: "ghp_" + "a".repeat(36), [JUDGE_KEY]: "x" }
    expect(names(env, ["FOO_*", "AWS_REGION"])).toEqual(["AWS_REGION:config", "FOO_ID:config", "GITHUB_TOKEN:name", "K:value", `${JUDGE_KEY}:judge`, "SSH_AUTH_SOCK:default"])
    expect(names(env, ["!SSH_AUTH_SOCK", "!GITHUB_*", "!K", `!${JUDGE_KEY}`])).toEqual([`${JUDGE_KEY}:judge`])
  })

  test("never returns a value, and skips names a shell cannot hold", () => {
    expect(JSON.stringify(scrub({ TOKEN_A: "hunter2-secret", "BAD-NAME-KEY": "x", UNSET_KEY: undefined }))).not.toContain("hunter2")
    expect(names({ "BAD-NAME-KEY": "x" })).toEqual([])
  })
})
