import type { Logger } from "@mb/engine-kit/log"
import { StreamServer as StreamServerOf, type StreamServerOptions } from "@mb/engine-kit/stream"
import { OWNER_ONLY_EVENTS, type EventDataMap } from "@mb/prediction-core/events"
import { verifyEngineRequest, verifyStreamToken } from "@mb/prediction-core/stream-token"
import type { EventBus } from "../bus/event-bus"

/**
 * The engine's stream server (@mb/engine-kit/stream) for the prediction bot: it accepts only its
 * stream tokens and signed commands (`pmb-stream.`, `pmb-request.` HMAC prefixes) and hides its
 * owner-only events from public viewers.
 */
export class StreamServer extends StreamServerOf<EventDataMap> {
  constructor(bus: EventBus, log: Logger, opts: StreamServerOptions) {
    super(bus, log, opts, { verifyToken: verifyStreamToken, verifyRequest: verifyEngineRequest, ownerOnly: OWNER_ONLY_EVENTS })
  }
}
