import {
  agentAskCommand,
  agentResumeEntriesCommand,
  BASE_COMMAND_LABEL,
  killSwitchEngageCommand,
  killSwitchReleaseCommand,
  pauseCommand,
  resumeCommand,
  settingsUpdateCommand,
  wireReplayCommand,
} from "@mb/core/commands"
import { z } from "zod"
import { MARKET_TICKER_PATTERN, OUTCOMES } from "./markets"

/**
 * Dashboard → engine commands, sent signed to the engine's POST /v1/commands, validated again there
 * and audited. The commands every bot accepts come from @mb/core/commands; the rest are this bot's.
 * `agent.review` is its own: Kalshi tickers are longer than the shared command's 20 characters.
 */

const ticker = z.string().regex(MARKET_TICKER_PATTERN, "Expected a market ticker like KXNFLGAME-26DEC03KCLAR-LAR")

export const commandSchema = z.discriminatedUnion("type", [
  pauseCommand,
  resumeCommand,
  killSwitchEngageCommand,
  killSwitchReleaseCommand,
  settingsUpdateCommand,
  /** Sells a held position at the bid (a limit at the bid, immediate or cancel). */
  z.object({ type: z.literal("position.close"), symbol: ticker, outcome: z.enum(OUTCOMES) }),
  /** Cancels one of the bot's open orders. */
  z.object({ type: z.literal("order.cancel"), order_id: z.string().min(8).max(64) }),
  /** Re-reads orders, positions, activities and the account from Alpaca right away. */
  z.object({ type: z.literal("broker.sync") }),
  /** Re-reads Kalshi's open markets right away. */
  z.object({ type: z.literal("universe.refresh") }),
  wireReplayCommand,
  agentAskCommand,
  /** Wakes the agent for a review it may act on: of the markets named (at most 5), or of its book. */
  z.object({ type: z.literal("agent.review"), symbols: z.array(ticker).max(5).optional() }),
  agentResumeEntriesCommand,
])

export type Command = z.infer<typeof commandSchema>
export type CommandType = Command["type"]

const base = BASE_COMMAND_LABEL

export const COMMAND_LABEL: Record<CommandType, string> = {
  pause: base.pause,
  resume: base.resume,
  "kill_switch.engage": base["kill_switch.engage"],
  "kill_switch.release": base["kill_switch.release"],
  "settings.update": base["settings.update"],
  "position.close": "Sell position",
  "order.cancel": "Cancel order",
  "broker.sync": "Sync with Alpaca",
  "universe.refresh": "Refresh markets",
  "wire.replay": base["wire.replay"],
  "agent.ask": base["agent.ask"],
  "agent.review": base["agent.review"],
  "agent.resume_entries": base["agent.resume_entries"],
}
