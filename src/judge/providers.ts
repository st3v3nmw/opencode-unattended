import { createCompletionJudge, judgeConfig } from "./completion.ts"
import { createDecisionJudge } from "./decision.ts"
import { registerJudge, type Judge, type JudgeOptions } from "./judge.ts"

type Modality = "completion" | "decision"
type Factory = (options: JudgeOptions, requireKey: boolean) => Judge

const FACTORIES: Record<Modality, Factory> = {
  completion: (options, requireKey) => createCompletionJudge({ ...judgeConfig(options), requireKey }),
  decision: (options, requireKey) => {
    const config = judgeConfig(options)
    if (config.promptCache) throw new Error("judge.promptCache is not supported by the decision modality")
    return createDecisionJudge({ ...config, requireKey })
  },
}

/** A provider names where the judge runs and gives the default `baseURL` for each modality it offers. A hosted one needs a key, unless the config sends the judge somewhere else. */
function provider(name: string, offers: Partial<Record<Modality, string | null>>, { hosted = false }: { hosted?: boolean } = {}) {
  registerJudge(name, ({ modality = "completion", ...options }: JudgeOptions) => {
    if (typeof modality !== "string" || !(modality in offers)) {
      throw new Error(`judge.modality ${JSON.stringify(modality)} is not supported by ${name}. Supported: ${Object.keys(offers).join(", ")}`)
    }
    const baseURL = offers[modality as Modality]
    return FACTORIES[modality as Modality]({ ...(baseURL ? { baseURL } : {}), ...options }, hosted && options.baseURL === undefined)
  })
}

provider("openrouter", { completion: "https://openrouter.ai/api/v1", decision: "https://openrouter.ai/api/alpha" }, { hosted: true })
provider("openai-compatible", { completion: null })
