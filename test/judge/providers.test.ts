import { describe, expect, test } from "bun:test"
import { JudgeNotConfigured, createJudge } from "../../src/judge/judge.ts"
import "../../src/judge/providers.ts"

describe("providers", () => {
  test("openrouter supplies its own baseURL, so only the model is needed", () => {
    expect(createJudge("openrouter", { model: "a/b" })).toMatchObject({ id: "a/b", provider: "openrouter.ai" })
    expect(() => createJudge("openrouter", {})).toThrow("missing required options: judge.model")
  })

  test("a baseURL given in the config replaces the provider's", () => {
    expect(createJudge("openrouter", { model: "a/b", baseURL: "http://localhost:8080/v1" }).provider).toBe("localhost:8080")
  })

  test("openai-compatible has no default, so it needs a baseURL", () => {
    expect(() => createJudge("openai-compatible", { model: "a/b" })).toThrow("missing required options: judge.baseURL")
    expect(createJudge("openai-compatible", { model: "a/b", baseURL: "http://localhost:11434/v1" }).provider).toBe("localhost:11434")
  })

  test("openrouter without a key is not configured, so a review fails at once and says so, instead of sending a request that is refused", async () => {
    const decide = (judge: ReturnType<typeof createJudge>) => judge.decide({ action: "shell", resources: ["ls"] }, { recent: [], messages: [] })
    const previous = process.env.OPENCODE_UNATTENDED_API_KEY
    delete process.env.OPENCODE_UNATTENDED_API_KEY
    try {
      for (const modality of ["completion", "decision"]) {
        const error = await decide(createJudge("openrouter", { model: "a/b", modality })).catch((e: unknown) => e)
        expect(error).toBeInstanceOf(JudgeNotConfigured)
        expect((error as Error).message).toContain("OPENCODE_UNATTENDED_API_KEY is not set")
      }
    } finally {
      if (previous !== undefined) process.env.OPENCODE_UNATTENDED_API_KEY = previous
    }
  })

  test("modality defaults to completion, and a modality the provider lacks is refused", () => {
    expect(createJudge("openrouter", { model: "a/b", modality: "completion" }).id).toBe("a/b")
    const local = { model: "a/b", baseURL: "http://localhost:8080/v1" }
    expect(() => createJudge("openai-compatible", { ...local, modality: "decision" })).toThrow(
      'judge.modality "decision" is not supported by openai-compatible. Supported: completion',
    )
    expect(() => createJudge("openrouter", { model: "a/b", modality: "scores" })).toThrow('judge.modality "scores" is not supported by openrouter')
  })

  test("the decision modality has its own default baseURL, and takes no promptCache", () => {
    expect(createJudge("openrouter", { model: "a/b", modality: "decision" })).toMatchObject({ id: "a/b", provider: "openrouter.ai" })
    expect(() => createJudge("openrouter", { model: "a/b", modality: "decision", promptCache: { ttl: "1h" } })).toThrow("not supported by the decision modality")
  })
})
