import { NextResponse } from "next/server"
import { listTrades } from "@/lib/queries"

/** GET /api/trades?limit=100: fills with the P&L each sale realized (first in, first out, fees counted) and the decision behind it, newest first. */
export async function GET(request: Request) {
  const limit = Math.min(Math.max(Math.floor(Number(new URL(request.url).searchParams.get("limit")) || 100), 1), 1000)
  return NextResponse.json(await listTrades(limit))
}
