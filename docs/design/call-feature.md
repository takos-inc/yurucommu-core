<!--
SPDX-License-Identifier: AGPL-3.0-or-later
-->

# Call Feature (WebRTC Voice + Video) — Design & Implementation Status

Status: **Phase 1 (core signaling engine + shared `CallClient`) implemented and unit-tested; Phase 2+ (product UI and deployment wiring) not started** (updated 2026-08-09; Actor candidate notes 2026-09-27)
Owner: `yurucommu-core` (signaling DO / hub / `RtcProvider` / transport / `CallClient`)
Consumers: `yurucommu`, `yurumeet` (call UI and deployment wiring)

Companion design: [`realtime-websocket-fanout.md`](./realtime-websocket-fanout.md) (uses a separate Durable Object; see §11).

---

## 1. Goals & Non-Goals

### Confirmed Requirements

1. **Voice + video** over a single WebRTC pipeline (camera toggled in UI).
2. **Vendor-neutral media**: SFU support must use open protocols with no Cloudflare lock-in.
3. **Shared across both products** (`yurucommu` and `yurumeet`).
4. **Cross-instance first**: Because each user self-hosts their own instance, 1:1 calls are server-to-server across instances.

### Non-Goals (Deferred)

- Group calls via SFU (Phase 3; 1:1 P2P ships first).
- Mobile (Tauri) call integration (Phase 4).
- Talk/notification realtime fanout (covered in [`realtime-websocket-fanout.md`](./realtime-websocket-fanout.md)).

---

## 2. Architecture: Federated Signaling + Open Media

Following MatrixRTC (MSC4143/4195), signaling rides over server-to-server federation while media uses open protocols:

- **1:1 media**: P2P WebRTC (SRTP) with STUN/**TURN** (such as coturn via `iceServers` config). No SFU required.
- **Group media (future)**: Pluggable SFU focus over IETF **WHIP (RFC 9725) / WHEP**, making Cloudflare Realtime one optional adapter among many.
- **Browser push**: Per-user Signaling Durable Object (`CallSignalingDurableObject`) with Hibernatable WebSockets.

### Why Signaling Does Not Use the ActivityPub Inbox

`parseActivity` / `parseActivityObjectFields` in `lib/activitypub-validators.ts` strip non-allowlisted fields (destroying `sdp` and `candidate`), and `claimActivityForDispatch` persists processed activities into `activities`. Ephemeral signaling must neither be stripped nor persisted as activities.

Instead, **`POST /ap/rtc/signal`** bypasses the inbox pipeline, reuses HTTP Signature authentication, and dispatches directly to the Signaling DO.

---

## 3. Three-Plane Topology

```text
  browser A --wss-- /api/rtc/socket --+                        +-- /api/rtc/socket --wss-- browser B
  (caller)                            v                        v                           (callee)
                    CALL_SIGNALING.idFromName(A)   CALL_SIGNALING.idFromName(B)
                    per-user Signaling DO (A)  --> per-user Signaling DO (B)
                              |  signed POST /ap/rtc/signal (s2s, HTTP-Sig)  ^
                              +------------ signaling plane (federation) ----+

  media plane:  A <--------- P2P WebRTC (SRTP) over STUN/TURN ----------> B  (SFU focus for group only)
```

- **DO topology**: Per local user (`idFromName(actorApId)`), hosting the persistent presence socket, call state machine, and cross-instance signal fan-in. A single DO per user allows receiving incoming calls before a call exists and resolves simultaneous-invite glare locally.

---

## 4. Wire Contract

Single source of truth: `packages/api/src/types/call.ts` (DOM-structural types shared by backend validation and browser `CallClient`).

- **`RtcSignalEnvelopeV1`** (s2s): `{ v, callId, from, to, type (offer|answer|candidate|accept|reject|hangup|cancel), media?, sdp?, candidates?, sfuFocus?, reason?, ts, ttlMs }`. `callId` acts as an anti-replay nonce; `ts`/`ttlMs` enforce freshness via `parseRtcSignalEnvelope()` and `isEnvelopeFresh()`.
- **Browser <-> DO frames**: `ClientToHubFrame` (`hello`, `invite`, `offer`, `answer`, `candidates`, `accept`, `reject`, `hangup`, `resume`, `ping`) and `HubToClientFrame` (`ready`, `ringing`, `offer`, `answer`, `candidates`, `peer-accepted`, `peer-rejected`, `peer-hangup`, `ice-servers`, `call-state`, `pong`, `error`).
- **REST**: `StartCallRequest` / `StartCallResponse`, `IceServersResponse`, `CallSessionSummary`.
- **States**: `CallState` (`idle` -> `ringing` -> `connecting` -> `connected` -> `ended`, plus `rejected`, `missed`, `failed`, `cancelled`) and `isTerminalCallState()`.

### Frame & Payload Bounds

- `parseClientToHubFrame()` is shared by the DO and native hub.
- Enforces a **1 MiB** UTF-8 frame limit before JSON decoding and validates required fields/types before any hub mutation, media allocation, persistence, relay, or alarm scheduling. Binary, unknown, malformed, or oversized frames are ignored without side effects.
- `callId` is 1–200 characters (matching s2s). `reason` accepts any string within the frame byte budget.
- Empty ICE candidates, empty candidate arrays, and absent/null optional fields are permitted; `sdpMLineIndex` must be an integer `0..65535`. Unknown extension fields count toward the byte budget and are stripped after validation.
- SDP is capped at **100,000 UTF-8 bytes** on both browser frames and s2s envelopes.

---

## 5. Core Signaling Engine

- **`runtime/call-hub-core.ts` (`CallHub`)**: Runtime-neutral state machine and frame router. Connections are never cached in memory (lost on DO hibernation); the host supplies `HubPort.broadcast`/`hasClients` and rehydrates persisted calls via `hydrate()`.
  - **Peer binding**: Every inbound signal for an existing call must have a signature-bound `from` matching the stored `peerApId` via `isSameActivityPubActor`. Mismatched frames are dropped before state mutation, broadcast, persistence, ringing, or media prep.
  - **Glare resolution**: Peer-based Perfect Negotiation. Comparing the two actor AP IDs lexicographically, the lower (impolite) actor keeps its outgoing call while the higher (polite) actor cancels its outgoing call and accepts the incoming one, converging both peers on the impolite `callId`.
  - **Timeouts**: `tick()` transitions `ringing > 45s` -> `missed` and `connecting > 40s` -> `failed`.
- **`runtime/call-signaling-do.ts` (`CallSignalingDurableObject`)**: Hibernatable WebSocket (`state.acceptWebSocket`/`getWebSockets`), rehydrating call metadata from DO storage. Exposes `/_ws` (upgrade) and `/_ingest` (s2s signal); `alarm()` drives `tick()`.
- **`runtime/signaling-hub.ts` (`ISignalingHub`)**: Seam switching between `CloudflareSignalingHub` (DO stub) and `LocalSignalingHub` (Bun in-process; `attach/message/detach` implemented, `server.ts` wiring pending) via `getSignalingHub(env)` and `isSignalingAvailable(env)`.
- **`runtime/call-hub-port.ts`**: Shared `HubPort` builder (lazy signer load, `RtcProvider`, `call_sessions` persistence).
- **`lib/rtc/signal-transport.ts` (`sendCallSignal`)**: Direct signed POST (`signRequest` + `fetchWithTimeout`), bypassing queued delivery (backoff/circuit breakers are unsuitable for ephemeral SDP). Resolves peer endpoint from `endpoints.rtcSignal`, falling back to `<inbox-origin>/ap/rtc/signal`.
- **`lib/rtc/call-store.ts`**: `call_sessions` upsert/list/get for call history and missed calls.

### Concurrency & Block Gates

- Per local actor limits: at most **16** incoming/ringing calls and **64** active calls (including outgoing calls preparing media and incoming glare reservations, reserved before `await` and released if media prep fails).
- Exceeding incoming limits drops the new call before creation/persistence/ringing. Exceeding browser invite limits replies on the requesting connection only with error `call_capacity` and `call-state: failed` for that `callId` without affecting other calls or broadcasting to other tabs.
- Glare reserves an incoming slot first and re-checks admission after relay; if full, it does not cancel the existing outgoing call. Previously persisted calls above the cap still rehydrate without deletion.
- Both REST call initiation and direct hub invites enforce operator strict blocks and caller personal blocks before and after media preparation; denials or authority read failures leave no persisted call and return a terminal frame for that `callId`.

---

## 5.1 Actor Execution Candidate (Unpublished Source-Only)

**Source-only candidate; not adopted in production.** Because awaiting synchronous peer HTTP delivery inside an Actor event would deadlock under whole-event serialization during bidirectional calls, `CallSignalingActor` (targeting the unpublished `takoform-forms` `actor-execution-contract.md` at `43b31a73`) splits delivery across a private non-public dispatcher Worker `D` and metadata-only callbacks.

- Private Actor SQL (`call_signaling_state`) stores actor ID, SHA-256 ticket records, active call metadata, and bounded relay correlation metadata only — never SDP or ICE. Large records chunk safely across UTF-8 boundaries inside bounded transactions without modifying shared D1 schemas.
- `deferToPeer` persists effect ID, call generation, deadline, and continuation in private SQL before handing off to dispatcher `D` (`202` means accepted, not peer-delivered). `D`'s `waitUntil` sends one signed POST and posts a metadata-only callback (max 2,048 UTF-8 bytes, 64 entries, 10s deadline; 4 MiB per job, 8 concurrent producers, 16 MiB byte-copy budget, 5s callback abort budget). Unacknowledged deliveries are never retried; alarms expire lost effects.
- Inbound glare uses an outer Worker request keeping the original envelope in memory across `Actor prepare -> dispatcher send -> Actor continuation`; `deliverCallSignalThroughActor` returns `204` only after continuation finishes.
- Alarms schedule successor ticks before draining effects without clobbering existing successors. Tickets are burned prior to WebSocket acceptance.
- Focused unit tests verify eviction, ticket burn/replay, SQL rollback, alarm retry, async send failures, byte bounds, concurrent two-actor sends, glare completion ACK, and stale-generation rejection. Native carrier 101 handling, product wiring, and 2-instance E2E remain unqualified.

---

## 6. Media / `RtcProvider`

`lib/rtc/provider.ts` (`RtcProvider`):

- `getIceServers()`: Static STUN/TURN JSON from `YURUCOMMU_RTC_ICE_SERVERS` plus short-lived coturn REST HMAC-SHA1 credentials (`YURUCOMMU_RTC_TURN_URIS`, `YURUCOMMU_RTC_TURN_SECRET`, `YURUCOMMU_RTC_TURN_TTL`). Never distributes static long-lived TURN credentials.
- `getSfuFocus(media)`: Controlled by `YURUCOMMU_RTC_SFU_ADAPTER` (default `p2p` -> `null`). Supports `whip`, `livekit`, and `cloudflare-realtime` WHIP/WHEP focus adapters. 1:1 calls require no SFU configuration; group token minting is deferred to Phase 3.

---

## 7. Server Routes & Middleware (`core`)

- `routes/rtc/index.ts` (mounted in `mountCoreRoutes`):
  - `POST /ap/rtc/signal`: s2s ingest (`verifyHttpSignature` -> enforce `signer === from` -> verify local recipient -> silently drop blocked senders -> `getSignalingHub().deliver`, rate-limited under `federationDiscovery`).
  - `POST /api/rtc/ticket`: Authenticated fetch (cookie or Bearer) minting a ~60s one-time ticket stored as SHA-256 hash inside the user's Call DO.
  - `GET /api/rtc/socket`: Browser WebSocket upgrade requiring `?actor=&ticket=` (consumed atomically by the Call DO; no cookie-at-upgrade path).
  - `GET /api/rtc/ice`: Issues short-lived ICE server credentials.
  - `POST /api/rtc/calls`: Starts an outgoing call after bidirectional block-list checks -> `{ callId, iceServers, sfuFocus }`.
  - `GET /api/rtc/calls[/:id]`: Call history and current state.
- `index.ts` updates:
  - Skip security header mutation on `101` WebSocket upgrades (`if (c.res.status === 101) return;`).
  - `Permissions-Policy: camera=(self), microphone=(self)`.
- `Env` adds `CALL_SIGNALING?: DurableObjectNamespace`; `public.ts` re-exports `CallSignalingDurableObject`.
- Actor documents advertise `endpoints.rtcSignal` only when `CALL_SIGNALING` is bound.
- Call and realtime share `one-time-ticket.ts` (SHA-256 hash storage, ~60s expiry, delete-before-accept) so Bearer-authenticated clients (Yurumeet, mobile) can establish WebSockets without sending `Authorization` headers in the browser WebSocket API.

---

## 8. Shared Client (`CallClient`)

`packages/api/src/lib/rtc-client.ts` (exported from `@takosjp/yurucommu-api`, framework-agnostic):

- Fetches one-time tickets via shared `ApiTransport` (works identically for cookie and Bearer transports), manages WebSocket connect/reconnect with exponential backoff and `hello`/`resume`.
- Owns `RTCPeerConnection` lifecycle, `getUserMedia({ audio, video })`, half-trickle ICE (~200ms flush), caller=offer / callee=answer.
- Emits `state`, `incoming`, `localstream`, `remotestream`, `muted`, `cameraoff`, `error`.
- Methods: `startCall(peer, media)`, `accept()`, `reject()`, `hangup()`, `setMuted()`, `setCameraEnabled()`.
- Single active call (second incoming call auto-rejects as busy); camera toggling enables/disables tracks without mid-call renegotiation.

Product UI wrappers (Jotai in `yurucommu`, Solid signals/context in `yurumeet`) are not yet implemented (Phase 2).

---

## 9. Pending Product & Deployment Wiring

Products opting into calls must complete:

1. Re-export `CallSignalingDurableObject` from generated Worker entrypoints (`scripts/build-*-worker.ts`) and add `CALL_SIGNALING?: DurableObjectNamespace` to binding types.
2. Add `CALL_SIGNALING` DO binding, `new_sqlite_classes` migration, and RTC vars/secrets to `wrangler.jsonc`.
3. Add equivalent DO namespace binding, migration, and RTC variables to OpenTofu deployment modules.
4. When enabling alongside `RealtimeStreamDO`, declare both classes in a single `new_sqlite_classes` migration tag to avoid tag conflicts.

---

## 10. Current Status & Remaining Work

**Completed (Phase 1 core engine)**:
- Wire contract, `CallHub`, `CallSignalingDurableObject`, `ISignalingHub` seam, `HubPort` factory, `RtcProvider`, `signal-transport`, `call-store`, RTC routes, `0020_call_sessions.sql` migration, DO re-export, shared `CallClient`, and unified one-time ticket auth.
- Unit tests in `src/backend/__tests__/rtc/call-hub.test.ts` (1:1 flow, reject, glare, stale TTL, timeout).

**Not yet implemented**:
1. Product UI integration (`CallClient` wrappers, call overlay, controls, i18n) and deployment wiring in `yurucommu` / `yurumeet`.
2. Two-instance browser E2E test with fake audio/video devices.
3. Wiring `LocalSignalingHub` into `server.ts` for non-Cloudflare self-hosting.
4. Phase 3 group SFU token issuance (WHIP/WHEP) and Phase 4 Tauri mobile (`call.incoming` push category).

---

## 11. Relationship to `realtime-websocket-fanout`

- **Separate Durable Objects**: Calls use `CallSignalingDurableObject`; talk and notification push uses `RealtimeStreamDO` ([`realtime-websocket-fanout.md`](./realtime-websocket-fanout.md)).
- Both share the Hibernatable WebSocket DO pattern, the `ISignalingHub`-style CF/in-process seam, and `one-time-ticket.ts` authentication.

---

## 12. Risks & Mitigations

| Risk | Mitigation |
| --- | --- |
| NAT traversal between self-hosted instances | Short-lived coturn REST credentials + half-trickle ICE (TURN is required in production, not optional) |
| Cloudflare-only DO dependency | `ISignalingHub` + `LocalSignalingHub` for Bun self-host; media uses vendor-neutral WHIP/TURN |
| Signaling polluting `activities`/`objects` | Dedicated `/ap/rtc/signal` bypasses ActivityPub inbox validation/storage; only `call_sessions` persists metadata |
| Replay / abuse | HTTP Signature (`keyId` owner === `from`), bidirectional block lists, invite rate-limit, `callId` nonce, short TTL |
| Callee offline / tab closed | Optional push-gateway wake (never sends SDP over push) |
| Cross-origin WebSocket auth | Authenticated REST call mints one-time ticket consumed by the Call DO |
