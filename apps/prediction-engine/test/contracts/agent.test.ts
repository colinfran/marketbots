import { toolProtocol } from "@mb/agent/episode"
import { jsonSchemaOf } from "@mb/agent/tools"
import { AGENT_LIMITS, PRIORITY_LABEL, WATCH_KINDS, WATCH_PRIORITY } from "@mb/core/agent"
import { predictionAgentAnswerSchema } from "@mb/prediction-core/agent"
import { DEFAULT_SETTINGS } from "@mb/prediction-core/settings"
import { describe, it } from "vitest"
import type { PredictionAgentDeps } from "../../src/agent/book"
import { PREDICTION_AGENT_PROMPT_VERSION, predictionAgentSystemPrompt } from "../../src/agent/prompts"
import { predictionAgentTools } from "../../src/agent/tools"
import { checkNoOrphans, matchContract, matchJson } from "./snapshot"

/**
 * The agent's contract: its system message as the model gets it (the prompt, the tool list and the
 * turn protocol, at the P1 step limit), the tools' argument schemas and the answer schema the
 * grammar enforces, and the agent's fixed limits.
 */

// Building the tools runs nothing; they only read their deps when called.
const TOOLS = predictionAgentTools({} as PredictionAgentDeps)

describe("contracts: the agent", () => {
  it("system message", () => matchContract("agent/system.txt", `${predictionAgentSystemPrompt()}\n\n${toolProtocol(TOOLS, DEFAULT_SETTINGS.agent.limits.p1.steps)}\n`))

  it("tool and answer schemas", () =>
    matchJson("agent/schemas.json", {
      tools: TOOLS.map((t) => ({ name: t.name, description: t.description, args: jsonSchemaOf(t.args) })),
      answer: jsonSchemaOf(predictionAgentAnswerSchema),
    }))

  it("prompt version and limits", () =>
    matchJson("agent/meta.json", { prompt_version: PREDICTION_AGENT_PROMPT_VERSION, limits: AGENT_LIMITS, watch_kinds: WATCH_KINDS, watch_priority: WATCH_PRIORITY, priority_label: PRIORITY_LABEL }))

  it("no stale snapshots", () => checkNoOrphans("agent", ["system.txt", "schemas.json", "meta.json"]))
})
