import { fetchCall, json, mockFetch } from "@mb/engine-kit/testing/fetch"
import type { AlpacaAccount, EventQuote } from "@mb/prediction-core/alpaca"
import { describe, expect, it } from "vitest"
import { alpacaBuyPrice, alpacaSellPrice, AlpacaError, createAlpaca, DATA_URL, isEventContract, quoteFromAlpaca, TRADING_URL } from "../../src/alpaca/client"
import { streamFeedHealth } from "../../src/alpaca/trade-stream"
import account from "../fixtures/alpaca/account.json"
import contracts from "../fixtures/alpaca/contracts-game.json"
import quotes from "../fixtures/alpaca/latest-quotes.json"
import series from "../fixtures/alpaca/series-limit.json"
import snapshots from "../fixtures/alpaca/snapshots.json"
import { alpacaOrder, position } from "../helpers/factories"

const client = (onHealth?: Parameters<typeof createAlpaca>[1]) => createAlpaca({ keyId: "key-id", secret: "secret-key" }, onHealth, { requestsPerMinute: 6_000 })

describe("the Alpaca client", () => {
  it("only ever talks to the paper endpoint, with the bot's keys", async () => {
    expect(TRADING_URL).toBe("https://paper-api.alpaca.markets")
    expect(DATA_URL).toBe("https://data.alpaca.markets")
    const fetch = mockFetch(json(account))
    const a = (await client().getAccount()) as AlpacaAccount
    // The probe's account: $10,000 cash, buying power doubled by the stock margin multiplier.
    expect(a).toMatchObject({ status: "ACTIVE", cash: "10000", equity: "10000", buying_power: "20000" })
    const { url, init } = fetchCall(fetch)
    expect(url.toString()).toBe("https://paper-api.alpaca.markets/v2/account")
    expect(init.headers).toMatchObject({ "APCA-API-KEY-ID": "key-id", "APCA-API-SECRET-KEY": "secret-key" })
  })

  it("reads event-contract positions only", async () => {
    mockFetch(json([position("KXA-1-X", "yes", 10, 0.4), { ...position("AAPL", "yes", 1, 200), asset_class: "us_equity", event_outcome: undefined }]))
    expect((await client().getPositions()).map((p) => p.symbol)).toEqual(["KXA-1-X"])
    expect(isEventContract({ asset_class: "event_contract" })).toBe(true)
  })

  it("sends a limit order with event_outcome, and returns the first attempt when a retry turns out a duplicate", async () => {
    const placed = alpacaOrder({ id: "o1", client_order_id: "pmb-core-abc" })
    const fetch = mockFetch(json({ message: "client_order_id must be unique" }, { status: 422 }), json(placed))
    const order = await client().submitOrder({ symbol: "KXA-1-X", qty: "10", side: "buy", type: "limit", limit_price: "0.47", time_in_force: "ioc", event_outcome: "yes", client_order_id: "pmb-core-abc" })
    expect(order.id).toBe("o1")
    expect(fetchCall(fetch, 0).body).toEqual({ symbol: "KXA-1-X", qty: "10", side: "buy", type: "limit", limit_price: "0.47", time_in_force: "ioc", event_outcome: "yes", client_order_id: "pmb-core-abc" })
    expect(fetchCall(fetch, 1).url.searchParams.get("client_order_id")).toBe("pmb-core-abc")
  })

  it("gives every order a pmb- client id, and keeps Alpaca's refusal verbatim", async () => {
    const fetch = mockFetch(json({ code: 40310000, message: "cannot open no while yes is held for this market" }, { status: 403 }))
    const error = await client()
      .submitOrder({ symbol: "KXA-1-X", qty: "10", side: "buy", type: "limit", limit_price: "0.47", time_in_force: "ioc", event_outcome: "no" })
      .catch((e: unknown) => e)
    expect(error).toBeInstanceOf(AlpacaError)
    expect(error).toMatchObject({ status: 403, reason: "cannot open no while yes is held for this market" })
    expect(fetchCall(fetch).body.client_order_id).toMatch(/^pmb-order-/)
  })

  it("retries 429s and 5xx, and reports its health", async () => {
    const health: boolean[] = []
    mockFetch(new Response("slow down", { status: 429, headers: { "retry-after": "0.01" } }), json([]))
    expect(await client((h) => health.push(h.ok)).listOrders({ status: "open" })).toEqual([])
    expect(health).toEqual([true])
    mockFetch(json({ message: "asset not found" }, { status: 404 }))
    await expect(client((h) => health.push(h.ok)).getOrder("x")).rejects.toThrow("Alpaca GET /v2/orders/x failed (404): asset not found")
    // A 4xx means the API works.
    expect(health).toEqual([true, true])
  })

  it("reads the event-contract data: quotes, contracts, series pages and snapshots as probed", async () => {
    const fetch = mockFetch(json(quotes), json(contracts), json(series), json({ ...series, next_page_token: null }), json(snapshots))
    const c = client()
    const q = await c.latestQuotes(["KXNFLGAME-26DEC03KCLAR-KC", "KXNFLGAME-26DEC03KCLAR-LAR"])
    expect(fetchCall(fetch, 0).url.toString()).toBe("https://data.alpaca.markets/v1/event_contracts/latest/quotes?symbols=KXNFLGAME-26DEC03KCLAR-KC%2CKXNFLGAME-26DEC03KCLAR-LAR&exchange=kalshi")
    const kc = quoteFromAlpaca(q["KXNFLGAME-26DEC03KCLAR-KC"])
    expect(kc).toMatchObject({ yes_bid: 0.53, yes_ask: 0.54, no_bid: 0.46, no_ask: 0.47, yes_bid_size: 54985.3 })
    expect([alpacaBuyPrice(kc, "yes"), alpacaBuyPrice(kc, "no"), alpacaSellPrice(kc, "yes"), alpacaSellPrice(kc, "no")]).toEqual([0.54, 0.47, 0.53, 0.46])
    const listed = await c.listContracts(["KXNFLGAME-26DEC03KCLAR"])
    expect(listed.map((x) => [x.symbol, x.status])).toEqual([
      ["KXNFLGAME-26DEC03KCLAR-LAR", "active"],
      ["KXNFLGAME-26DEC03KCLAR-KC", "active"],
    ])
    expect(fetchCall(fetch, 1).url.searchParams.get("event_symbols")).toBe("KXNFLGAME-26DEC03KCLAR")
    // Two pages of series, following next_page_token.
    expect((await c.listSeries()).map((s) => s.symbol)).toHaveLength(10)
    expect(fetchCall(fetch, 3).url.searchParams.get("page_token")).toBe(series.next_page_token)
    const snaps = await c.snapshots(["KXNFLGAME-26DEC03KCLAR-LAR"])
    expect(snaps["KXNFLGAME-26DEC03KCLAR-LAR"]!.latestQuote).toMatchObject({ yap: "0.47" })
  })

  it("reads a quote without a side as none", () => {
    const q = quoteFromAlpaca({ ybp: "0", ybs: "0", yap: "0.05", yas: "10", nbp: "0.95", nbs: "10", nap: "0", nas: "0", t: "2026-12-03T07:25:15Z", x: "kalshi" } satisfies EventQuote)
    expect([alpacaSellPrice(q, "yes"), alpacaBuyPrice(q, "no")]).toEqual([null, null])
    expect(quoteFromAlpaca(undefined)).toBeNull()
  })

  it("shows the trade stream's state in the heartbeat; without keys it is disabled", () => {
    expect(streamFeedHealth(null)).toMatchObject({ state: "disabled", detail: "no Alpaca keys" })
    expect(streamFeedHealth({ state: "connected", last_message_at: null, last_error: null }).state).toBe("ok")
  })
})
