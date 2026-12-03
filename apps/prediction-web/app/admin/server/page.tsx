import type { Metadata } from "next"
import { redirect } from "next/navigation"
import { HostDashboard } from "@mb/ui/host"
import { PageHeader } from "@/components/bits"
import { getViewer } from "@/lib/auth"
import { getHostStatus } from "@/lib/host"
import { TIME_ZONE } from "@/lib/format"

export const metadata: Metadata = { title: "Server", robots: { index: false, follow: false } }

/** Admin → Server: the server all three bots run on, from the host agent (docs/SERVER.md §11). */
export default async function ServerPage() {
  const viewer = await getViewer()
  if (!viewer.owner) redirect("/login")
  const status = await getHostStatus()
  return (
    <div className="space-y-2">
      <PageHeader
        title="Server"
        description="The server all three bots run on, as the host agent reads it every few seconds: processor, graphics cards, memory, fans, disks and power at the outlet, with 30 days of history. The fan and agent settings apply to the whole machine, from any of the three dashboards."
      />
      <HostDashboard initial={status} timeZone={TIME_ZONE} />
    </div>
  )
}
