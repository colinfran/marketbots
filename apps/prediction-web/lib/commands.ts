import "server-only"
import { commandSchema } from "@mb/prediction-core/commands"
import { applySettingsPatch, settingsSchema, type SettingsPatch } from "@mb/prediction-core/settings"
import { signEngineRequest } from "@mb/prediction-core/stream-token"
import { createCommands } from "@mb/web-kit/commands"
import { collections } from "./db"
import { env } from "./env"

/** Sends an owner command to the engine (@mb/web-kit/commands), validated against PredictionMarketBot's commands and settings. */
export const { submitCommand, getEngineCommand } = createCommands({
  collections,
  commandSchema,
  settingsSchema,
  applySettingsPatch: (base, patch) => applySettingsPatch(base, patch as SettingsPatch),
  engine: { streamUrl: env.engineStreamUrl, url: env.engineUrl, secret: env.streamTokenSecret, sign: signEngineRequest },
})
