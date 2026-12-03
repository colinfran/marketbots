import { NextResponse } from "next/server"
import { getStatus } from "@/lib/queries"

/** GET /api/status: the account and its open positions, the engine's state (Alpaca and Kalshi) and the agent's. */
export async function GET() {
  return NextResponse.json(await getStatus())
}
