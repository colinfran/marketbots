import type { Metadata } from "next"
import { PageHeader } from "@/components/bits"
import { DayRows } from "@/components/tables"
import { listDays } from "@/lib/queries"
import { pageMetadata } from "@/lib/site"

export const metadata: Metadata = pageMetadata({
  title: "Trading journal",
  description: "Day-by-day results of PredictionMarketBot, an AI prediction-market bot by Colin Franceschini: daily profit and loss, settlements won and lost, every episode of the AI agent, decision and trade.",
  path: "/journal",
})

export default async function JournalPage() {
  return (
    <>
      <PageHeader title="Trading journal" description="One entry per day, New York time (when Kalshi's daily markets settle): the result, every episode of the agent, decision, fill and settlement." />
      <DayRows days={await listDays()} />
    </>
  )
}
