import { expect, test } from "bun:test";
import { createRealtimeClient } from "./realtime-client.ts";

class ThrowingSendWebSocket {
  static readonly OPEN = 1;
  readyState = ThrowingSendWebSocket.OPEN;
  onopen: (() => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;

  constructor(readonly url: string) {}

  send(): void {
    throw new DOMException("Socket is closing", "InvalidStateError");
  }

  close(): void {
    this.readyState = 3;
  }
}

test("realtime client swallows send failures during onopen and ping frames", async () => {
  const originalWebSocket = globalThis.WebSocket;
  const originalFetch = globalThis.fetch;
  const originalLocation = globalThis.location;
  let lastSocket: ThrowingSendWebSocket | null = null;

  class CapturingSocket extends ThrowingSendWebSocket {
    constructor(url: string) {
      super(url);
      lastSocket = this;
    }
  }

  globalThis.WebSocket = CapturingSocket as unknown as typeof WebSocket;
  globalThis.location = {
    origin: "https://test.local",
  } as unknown as Location;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input.toString();
    if (url.includes("/api/realtime/config")) {
      return new Response(JSON.stringify({ available: true }), { status: 200 });
    }
    if (url.includes("/api/realtime/ticket")) {
      return new Response(
        JSON.stringify({
          ticket: "ticket-1",
          actor_ap_id: "https://test.local/ap/users/alice",
        }),
        { status: 200 },
      );
    }
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;

  const client = createRealtimeClient();

  try {
    client.start();
    for (let i = 0; i < 40 && !lastSocket; i++) {
      await Promise.resolve();
    }
    expect(lastSocket).not.toBeNull();
    expect(() => lastSocket!.onopen?.()).not.toThrow();
    expect(() =>
      lastSocket!.onmessage?.({
        data: JSON.stringify({ t: "ping" }),
      } as MessageEvent),
    ).not.toThrow();
  } finally {
    client.stop();
    globalThis.WebSocket = originalWebSocket;
    globalThis.fetch = originalFetch;
    globalThis.location = originalLocation;
  }
});
