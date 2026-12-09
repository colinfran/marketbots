import type { Metadata } from "next"
import { redirect } from "next/navigation"
import { WakeAgentForm } from "@mb/ui/agent"
import { StreamBadge } from "@mb/ui/live"
import { Badge } from "@mb/ui/components/badge"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@mb/ui/components/card"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@mb/ui/components/table"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@mb/ui/components/tabs"
import { BannedAddresses } from "@mb/ui/bans"
import { SettingsForm } from "@mb/ui/settings-form"
import { Empty, PageHeader, SectionTitle, StatusBadge } from "@/components/bits"
import { CommandButton } from "@/components/command"
import { getViewer } from "@/lib/auth"
import { listBans } from "@/lib/bans"
import { ago, dayClock, titleCase, usd } from "@/lib/format"
import { getAiCallTimes, getAudit, getCommands, getDatabaseStorage, getEngine, getEngineState, getLiveAccount, getNotifications, getRecentEvents, getSettings, getSettingsDoc, getTriggerTimes } from "@/lib/queries"
import { SETTINGS_SECTIONS } from "./settings-sections"
import { SystemHealth } from "./system-health"

export const metadata: Metadata = { title: "Admin", robots: { index: false, follow: false } }

export default async function AdminPage() {
  const viewer = await getViewer()
  if (!viewer.owner) redirect("/login")
  const [doc, settings, state, engine, audit, problems, notifications, commands, live, storage, bans, aiCallTimes, triggerTimes] = await Promise.all([
    getSettingsDoc(),
    getSettings(),
    getEngineState(),
    getEngine(),
    getAudit(60),
    getRecentEvents(viewer, { limit: 40, levels: ["warn", "error"] }),
    getNotifications(20),
    getCommands(20),
    getLiveAccount(),
    getDatabaseStorage(),
    listBans(),
    getAiCallTimes(),
    getTriggerTimes(),
  ])
  const ks = state?.kill_switch
  const running = state?.status === "running" && !ks?.engaged

  return (
    <div className="space-y-8">
      <PageHeader
        title="Admin"
        description="Owner controls and engine health. Every action goes straight to the engine, signed, is validated again there, and is written to the audit log."
        action={<StreamBadge />}
      />
      {!engine.online && <p className="text-loss text-sm">The engine is offline: commands cannot be sent until it is back.</p>}

      <div className="grid gap-4 lg:grid-cols-3">
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base">
              Trading {ks?.engaged ? <Badge variant="destructive">Kill switch</Badge> : <Badge variant="secondary">{titleCase(state?.status ?? "unknown")}</Badge>}
            </CardTitle>
            <CardDescription>
              {ks?.engaged
                ? `Halted ${dayClock(ks.at!)} by ${ks.by}: ${ks.reason}`
                : state?.status === "paused"
                  ? `Paused${state.pause_reason ? `: ${state.pause_reason}` : ""}. No new entries; exits and settlements carry on.`
                  : "Running: the edge core and the agent enter; exits and settlements are active."}
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-wrap gap-3">
            {running ? (
              <CommandButton command={{ type: "pause", reason: "paused from the dashboard" }} label="Pause" />
            ) : !ks?.engaged ? (
              <CommandButton command={{ type: "resume" }} label="Resume" variant="default" />
            ) : null}
            <CommandButton command={{ type: "broker.sync" }} label="Sync with Alpaca" />
            <CommandButton command={{ type: "universe.refresh" }} label="Refresh markets" />
            <div className="w-full border-t pt-3">
              <p className="text-muted-foreground mb-2 text-xs">
                Wake the agent for a review now: of the markets you name (up to 5 Kalshi tickers), or of its book and the market. It looks things up and may act, inside its
                envelope and the risk rules; doing nothing is a normal answer.
              </p>
              <WakeAgentForm disabled={!running} placeholder="e.g. KXNFLGAME-26DEC03KCLAR-LAR (optional)" />
            </div>
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Kill switch</CardTitle>
            <CardDescription>
              Immediately blocks every new entry. Positions are held to settlement unless you also liquidate (a contract can&apos;t lose more than it cost); the cut-loss rule still sells one its market has all but ruled out. Releasing it leaves the
              engine paused until you resume.
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-wrap gap-3">
            {ks?.engaged ? (
              <CommandButton
                command={{ type: "kill_switch.release", confirm: "RELEASE" }}
                label="Release kill switch"
                confirm={{ title: "Release the kill switch?", description: "The engine stays paused afterwards; resume it separately.", phrase: "RELEASE", action: "Release" }}
              />
            ) : (
              <>
                <CommandButton
                  command={{ type: "kill_switch.engage", reason: "engaged from the dashboard", liquidate: false }}
                  label="Halt trading"
                  variant="destructive"
                  confirm={{ title: "Engage the kill switch?", description: "No new orders of any kind until you release it. Positions keep their exits.", action: "Halt" }}
                />
                <CommandButton
                  command={{ type: "kill_switch.engage", reason: "engaged with liquidation from the dashboard", liquidate: true }}
                  label="Halt & liquidate"
                  variant="destructive"
                  confirm={{ title: "Halt and sell everything?", description: "Engages the kill switch and sells every position at its bid.", phrase: "LIQUIDATE", action: "Halt and sell" }}
                />
              </>
            )}
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Paper account</CardTitle>
            <CardDescription>
              {live ? `Equity ${usd(live.equity)} · cash ${usd(live.cash)} · ${live.positions.length} open position${live.positions.length === 1 ? "" : "s"}.` : "No account snapshot yet."}{" "}
              {engine.status && !engine.status.broker.configured ? "The Alpaca keys aren't set: everything runs except trading. " : ""}Event contracts are cash only.
              To start over, reset the paper account to {usd(settings.account.starting_capital, { whole: true })} in the Alpaca dashboard (the API can&apos;t reset it).
            </CardDescription>
          </CardHeader>
        </Card>
      </div>

      <Tabs defaultValue="system">
        <TabsList>
          <TabsTrigger value="system">System</TabsTrigger>
          <TabsTrigger value="settings">Settings</TabsTrigger>
          <TabsTrigger value="logs">Logs</TabsTrigger>
        </TabsList>
        <TabsContent value="system" className="mt-4 space-y-8">
          <SystemHealth engine={engine} problems={problems} storage={storage} aiCallTimes={aiCallTimes} triggerTimes={triggerTimes} />
          <BannedAddresses bans={bans} dateTime={dayClock} />
        </TabsContent>
        {/* Kept mounted so unsaved edits survive switching tabs. */}
        <TabsContent value="settings" forceMount className="mt-4 data-[state=inactive]:hidden">
          <Card>
            <CardContent>{doc ? <SettingsForm sections={SETTINGS_SECTIONS} settings={settings} version={doc.version} /> : <Empty>Settings are created when the engine first starts.</Empty>}</CardContent>
          </Card>
        </TabsContent>
        <TabsContent value="logs" className="mt-4 space-y-8">
          <div className="grid gap-6 lg:grid-cols-2">
            <section>
              <SectionTitle>Notifications</SectionTitle>
              {notifications.length === 0 ? (
                <Empty>None.</Empty>
              ) : (
                <ul className="space-y-2 text-sm">
                  {notifications.map((n) => (
                    <li key={n._id}>
                      <p className="flex items-center gap-2">
                        <StatusBadge status={n.level === "info" ? "done" : n.level === "warning" ? "rejected" : "failed"} label={titleCase(n.level)} />
                        <span className="font-medium">{n.title}</span>
                        <span className="text-muted-foreground text-xs">{ago(n.at)}</span>
                      </p>
                      <p className="text-muted-foreground mt-0.5 line-clamp-3 text-xs whitespace-pre-wrap">{n.message}</p>
                    </li>
                  ))}
                </ul>
              )}
            </section>
            <section>
              <SectionTitle>Commands</SectionTitle>
              {commands.length === 0 ? (
                <Empty>None sent yet.</Empty>
              ) : (
                <ul className="space-y-1.5 text-sm">
                  {commands.map((c) => (
                    <li key={c._id} className="flex items-center gap-2">
                      <StatusBadge status={c.status} />
                      <span className="font-mono text-xs">{c.type}</span>
                      <span className="text-muted-foreground line-clamp-1 text-xs">{c.error ?? c.result}</span>
                      <span className="text-muted-foreground ml-auto shrink-0 text-xs">{ago(c.created_at)}</span>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </div>
          <section>
            <SectionTitle>Audit log</SectionTitle>
            {audit.length === 0 ? (
              <Empty>Nothing yet.</Empty>
            ) : (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Time</TableHead>
                    <TableHead>Actor</TableHead>
                    <TableHead>Action</TableHead>
                    <TableHead>Details</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {audit.map((a) => (
                    <TableRow key={a._id}>
                      <TableCell className="text-muted-foreground text-xs whitespace-nowrap">{dayClock(a.at)}</TableCell>
                      <TableCell className="text-sm">{a.actor}</TableCell>
                      <TableCell className="font-mono text-xs">{a.action}</TableCell>
                      <TableCell className="text-muted-foreground max-w-xl truncate font-mono text-xs" title={JSON.stringify(a.details)}>
                        {JSON.stringify(a.details)}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </section>
        </TabsContent>
      </Tabs>
    </div>
  )
}
