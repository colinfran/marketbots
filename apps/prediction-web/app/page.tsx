import type { Metadata } from "next"
import Link from "next/link"
import { AgentStatusCard } from "@mb/ui/agent"
import { ActivityFeed, StreamBadge } from "@mb/ui/live"
import { ModelFeed } from "@mb/ui/model-feed"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@mb/ui/components/card"
import { Delta, Empty, Stat } from "@/components/bits"
import { EngineCard } from "@/components/engine-card"
import { agentStatusView, getEpisodeTimes } from "@/lib/agent"
import { getViewer } from "@/lib/auth"
import { clock, usd } from "@/lib/format"
import { getAiCallTimes, getEngine, getLiveAccount, getSettings } from "@/lib/queries"
import { pageMetadata, site } from "@/lib/site"

export const metadata: Metadata = {
  ...pageMetadata({ title: site.title, description: site.description, path: "/" }),
  title: { absolute: site.title },
}

/** Live: the account at a glance, and everything the agent and the local model are doing as they do it. */
export default async function LivePage() {
  const [viewer, live, engine, settings, aiCallTimes, episodeTimes] = await Promise.all([getViewer(), getLiveAccount(), getEngine(), getSettings(), getAiCallTimes(), getEpisodeTimes()])
  const status = agentStatusView(engine.status)
  const textShown = viewer.owner || settings.agent.public_thinking
  const n = live?.positions.length ?? 0

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Live</h1>
          <p className="text-muted-foreground mt-1 max-w-3xl text-sm">
            The bot trades Kalshi&apos;s Yes/No questions with a {usd(settings.account.starting_capital, { whole: true })} paper account. An edge core prices games from the
            sportsbooks, temperatures from weather ensembles and price levels from a volatility model; an AI agent on the bot&apos;s own server reads the news and states its own
            probability. Code sizes every trade from that probability and checks it against the risk rules. Everything the model writes shows here as it writes it.
          </p>
        </div>
        <StreamBadge />
      </div>

      <div className="space-y-4">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-sm">
          {live && <span className="text-muted-foreground">Account as of {clock(live.asOf)}</span>}
          {engine.status && !engine.status.broker.configured && <span className="text-muted-foreground">Alpaca keys not set yet: everything runs except trading.</span>}
          {!engine.online && <span className="text-loss">The engine is offline.</span>}
        </div>
        {!live ? (
          <Empty>No account data yet. It appears once the engine has started and synced with Alpaca.</Empty>
        ) : (
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <Stat
              label="Equity"
              value={usd(live.equity)}
              sub={
                <span className="inline-flex flex-wrap items-center gap-x-2">
                  <Delta value={live.totalPnl} percent={live.totalPnlPct} />
                  <span className="text-muted-foreground">vs {usd(live.startingCapital, { whole: true })} start</span>
                </span>
              }
            />
            <Stat label="Today" value={<Delta value={live.dayPnl} className="text-2xl" />} sub={<Delta percent={live.dayPnlPct} />} />
            <Stat label="Cash" value={usd(live.cash)} sub={<span className="text-muted-foreground">event contracts are cash only</span>} />
            <Stat
              label="Open positions"
              value={usd(live.value)}
              sub={
                <Link href="/holdings" className="text-muted-foreground hover:underline">
                  {n} position{n === 1 ? "" : "s"} · pays up to {usd(live.maxPayout, { whole: true })}
                </Link>
              }
            />
          </div>
        )}
      </div>

      <AgentStatusCard status={status} online={engine.online} episodes={episodeTimes} owner={viewer.owner} />

      <div className="grid gap-4 lg:grid-cols-5">
        <Card className="lg:col-span-3">
          <CardHeader>
            <CardTitle className="text-base">The model, live</CardTitle>
            <CardDescription>
              Every call the engine makes to the local model, as it is written, about once a second: the agent&apos;s steps (its thinking, each lookup it asks for, its
              answer), article summaries and research.{textShown ? "" : " The model's own text is shown to the owner."}
            </CardDescription>
          </CardHeader>
          <CardContent>
            <ModelFeed textShown={textShown} />
          </CardContent>
        </Card>
        <div className="space-y-4 lg:col-span-2">
          <EngineCard engine={engine} aiCallTimes={aiCallTimes} />
          <Card>
            <CardHeader>
              <CardTitle className="text-base">Activity</CardTitle>
              <CardDescription>
                Everything the engine does, newest first: the models&apos; edges, wake-ups, lookups, answers, orders, fills and settlements. News shows up here when it
                matters; everything our feeds saw is on News.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <ActivityFeed limit={120} className="max-h-[48rem]" />
            </CardContent>
          </Card>
        </div>
      </div>
    </div>
  )
}
