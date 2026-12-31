<!--
SPDX-License-Identifier: AGPL-3.0-or-later
-->

# Realtime WebSocket Fanout — Replacing In-App Polling in Yurucommu & Yurumeet

Status: **Core engine designed and implemented; product worker/client wiring and E2E verification pending** (clients currently still poll; `@takosjp/yurucommu-api` 4.1.8+)
Owner: `yurucommu-core` (DO / hub / emit / WebSocket client)
Consumers: `yurucommu`, `yurumeet` (client subscriptions and deployment wiring)

## 2026-09-27: Shared Engine & Actor Source Candidate

`realtime-stream.ts` owns event validation, ticket authentication, monotonic ordering, 200-event replay/resync, and best-effort fanout. Its internal ports are an application repository (`currentSeq`, `appendEvent`, `eventAt`, `mintTicket`, `consumeTicket`) and socket transport (`accept`, `list`, async-capable `send`/`close`). The Cloudflare adapter retains the existing `seq`, `evt:`, and `ticket:` storage format and native upgrade carrier without migrating existing data.

`RealtimeStreamActor` in `realtime-stream-actor.ts` is a **source-only, unpublished candidate** targeting the `takoform-forms` Actor execution contract at `43b31a73`. It uses private Actor SQL rather than a shared SQL binding or Host-specific branch. Head sequence, event payload, and ring pruning commit in one transaction. Event JSON splits into bounded, surrogate-safe SQL rows (respecting the portable SQL `TEXT` ceiling of 1,000,000 UTF-8 bytes, below the 1 MiB envelope budget), and replay joins only one event's chunks at a time. Ticket storage reuses the one-time-ticket algorithm in a private SQL table: SHA-256 hashes only, 60-second expiry, max 8 outstanding tickets, durable consume before upgrade acceptance. Host whole-event serialization is required across evictions.

The constructor starts no async work; idempotent `start` initializes the private schema. `fetch`, `alarm`, `socketMessage`, and `socketClose` are prototype methods; realtime schedules no alarms. Broker socket IDs and attachments remain opaque and unused for state or auth. Every `send`/`close` is awaited so one failing peer never suppresses others. Outer product workers still own session, Origin, and audience checks.

Focused tests run both the CF adapter and Actor callbacks against local SQLite while reconstructing the Actor on every event (covering replay bounds, atomic rollback, single-use/expiry/cap/actor isolation of tickets, async send/close failures, opaque attachment preservation, and UTF-8 input bounds). Product class binding and Forward Host reserved 101 response behavior remain unqualified here.

### Implemented Core Details

- Tickets live in the **user's own stream DO storage** (atomic single-use verification inside the DO). Socket URL is `?actor=<apId>&ticket=<one-time>` (`actor` selects the DO that verifies the ticket; spoofing fails verification). Same-origin requests with a valid session cookie may also authenticate without a ticket.
- Event IDs are monotonic per-user DO storage sequences; ring buffer holds 200 events (`hello { lastEventId }` replays diffs; gaps emit `resync`).
- Heartbeat uses client `ping` / server `pong` (25s interval, 60s timeout triggers reconnect) with no DO alarms.
- Community chat messages emit directly from the send route to local members (capped at 200) because they do not create inbox rows.
- For federated remote DMs (which do not emit `talk.message`), clients refetch the open thread once on receiving `unread`.
- Notification sweeps track `notification_push_jobs.createdAt` via a per-isolate cursor at two choke points: post-response `waitUntil` and queue consumer tail.
- Fallback polling intervals when WebSockets are unavailable: Yurumeet = messages 15s / contacts 60s / badges 60s; Yurucommu = messages 15s / badges 60s / typing 4s (all idle while WS is connected).

---

## 1. Background & Goals

Current web clients rely entirely on short-interval HTTP polling:

| Product | Current Polling | Location |
| --- | --- | --- |
| Yurumeet | Talk messages + typing (4s) | `src/lib/chat-context.tsx` |
| Yurumeet | Contacts (20s) | `src/lib/chat-context.tsx` |
| Yurumeet | Unread badges (20s) | `src/main.tsx` |
| Yurucommu | Notification badge (30s) | `src/hooks/useNotificationPolling.ts` |
| Yurucommu | DM badge (30s) | `src/hooks/useDmUnreadPolling.ts` |
| Yurucommu | DM messages + typing (4s) | `src/components/dm/DMChatPanel.tsx` |

**Goal**: Deliver talk messages, typing indicators, read receipts, notifications, and unread counts over a single per-user server-push WebSocket connection and eliminate steady-state polling (keeping only initial mount fetch, cold-reconnect resync, and capability-gated fallback polling when WebSockets are unconfigured).

### Non-Goals

- Replacing WebRTC call signaling (`CallSignalingDurableObject` remains separate).
- Replacing Web Push / native push gateways (WebSockets serve active open tabs; push serves closed apps).
- Maintaining alternate transports such as SSE.

---

## 2. Architecture

```text
              +-------------------- one WebSocket per user --------------------+
  browser ----+  wss://<origin>/api/realtime/socket?actor=<apId>&ticket=<tok>  |
   (tab/app)  +----------------------------------------------------------------+
                                   | upgrade (worker forwards to DO; DO consumes ticket)
                                   v
                   REALTIME_STREAM.idFromName(actorApId)   <- per-user Hibernatable DO
                                   ^   ^
      emit (talk.message/typing/   |   | emit (notification.new / unread)
            read)                  |   |
  DM send -------------------------+   +------- waitUntil middleware / queue consumer tail
  (messages.ts batch success)                   (likes/replies/follows/federation/community)
```

- **One WebSocket per user** (multiple tabs/devices share the same per-user DO keyed by `actorApId`).
- **Writes remain REST**; the WebSocket is server-to-client push plus minimal control frames.

---

## 3. Durable Object: `RealtimeStreamDO`

Location: `src/backend/runtime/realtime-stream-do.ts`

| Aspect | Design |
| --- | --- |
| Key | `REALTIME_STREAM.idFromName(actorApId)` |
| WebSocket | Hibernatable (`state.acceptWebSocket` / `state.getWebSockets()`) |
| Storage | 200-event ring buffer (`{ id, type, data }`) + monotonic `seq` + hashed one-time tickets |
| Internal HTTP | `POST /_emit` (producer push), `GET /_ws` (upgrade), `POST /_ticket` (mint), `GET /_state` (debug) |
| Reconnect | Client sends `hello { lastEventId }`; DO replays missed events or emits `{ type: "resync" }` |

### Enforced Wire Byte Limits

Owned by `packages/api/src/types/realtime.ts` (independent of provider quotas):

- **`POST /_emit`**: Full JSON body capped at **1 MiB (1,048,576 UTF-8 bytes)**. `Content-Length` is used only as an early-reject hint; actual streamed bytes are counted and aborted before JSON parsing with `413` on overflow. Malformed JSON/UTF-8, unknown `type`, non-object/array envelope or `data`, or missing `data` return `400` before touching sequence numbers, storage, or fanout.
- **`CloudflareRealtimeHub.emit`**: Validates event type, record `data`, and serialized 1 MiB UTF-8 limit before calling the DO; invalid inputs reject and are handled by `emitRealtimeBestEffort`. When `REALTIME_STREAM` is unbound, the null hub is a no-op.
- **Browser -> DO control frames**: Capped at **1 KiB (1,024 UTF-8 bytes)** before JSON parsing. Oversized, malformed, or binary frames are ignored without side effects. Optional `hello.lastEventId` must be a non-negative safe integer (never coerced or silently dropped).

Rationale: `talk.message` carries up to 5,000 UTF-16 body code units plus up to 8 attachment metadata entries (16 Ki code units JSON), matching the 1 MiB REST body budget (`middleware/body-limit.ts`). Control frames carry only short discriminators and an optional cursor (`1 KiB`). Regression coverage lives in `src/backend/__tests__/realtime-stream.test.ts`.

### Event Envelope & Types

Envelope: `{ id: number, type: string, data: object }`.

| Type | Data | Replaces Polling |
| --- | --- | --- |
| `talk.message` | `{ conversationId, message }` | 4s DM / talk message poll |
| `talk.typing` | `{ conversationId, actorApId, isTyping }` | 4s typing poll |
| `talk.read` | `{ conversationId, actorApId, lastReadAt }` | Partner read receipt |
| `talk.contacts_changed` | `{}` | 20s contacts poll |
| `notification.new` | Activity summary | Notification list refresh trigger |
| `unread` | `{ dm, notifications, communities }` (computed via `yurumeUnreadCounts`) | 20s / 30s badge polls |

---

## 4. Server Wiring

- **`src/backend/runtime/realtime-hub.ts`**: `getRealtimeStream(env)` returns `CloudflareRealtimeHub` when `env.REALTIME_STREAM` is bound (or a no-op null hub otherwise); `isRealtimeAvailable(env)` advertises capability.
- **Emit hooks** (all best-effort — failures log warnings and never fail the REST request):
  - Local DM send (`routes/dm/messages.ts` after batch insert): emits `talk.message` to both recipient and sender DOs (syncing sender's other tabs; client deduplicates by message ID).
  - Typing route: emits `talk.typing` to peer DO.
  - Read receipt (`markDMAsRead`): emits `talk.read` to peer DO.
  - Post-response `waitUntil` (`index.ts`) and queue consumer tail (`lib/delivery/queue-consumer.ts`): sweeps newly queued notification jobs and emits `notification.new` + `unread` to recipient DOs.
- **Auth**: `POST /api/realtime/ticket` (authenticated via cookie or Bearer) mints a short-lived one-time ticket stored as a SHA-256 hash in the user's DO; `GET /api/realtime/socket` validates and consumes it inside the DO so raw session IDs never appear in URLs and cross-origin clients work without cookies. An upgrade authenticated by the session cookie instead of a ticket must come from `APP_URL` or a `CSRF_ALLOWED_ORIGINS` entry, the same policy as state-changing requests.
- **Bindings**: `Env.REALTIME_STREAM?: DurableObjectNamespace` in `src/backend/types.ts`; `RealtimeStreamDO` re-exported from `src/backend/public.ts`.

---

## 5. Client & Deployment Integration (Pending in Products)

Shared client code lives in `@takosjp/yurucommu-api`:
- `packages/api/src/lib/realtime-client.ts`: Ticket fetch, `wss://` connection, exponential backoff reconnect, `hello { lastEventId }`, heartbeat, `onEvent(type, handler)`, and capability detection.
- `packages/api/src/types/realtime.ts`: Event and control frame types.

Product rollout steps for `yurucommu` and `yurumeet`:
1. Re-export `RealtimeStreamDO` from generated Worker entrypoints (`scripts/build-*-worker.ts`).
2. Add `REALTIME_STREAM` Durable Object binding and `new_sqlite_classes` migration (`realtime-v1`, combined with `CallSignalingDurableObject` if enabled together) in `wrangler.jsonc` and OpenTofu configs.
3. Subscribe client state stores (`chat-context.tsx` / `main.tsx` in Yurumeet; `DMChatPanel.tsx` / notification & DM unread atoms in Yurucommu) and gate legacy polling behind WebSocket unavailability.

---

## 6. Risks & Mitigations

| Risk | Mitigation |
| --- | --- |
| Cross-origin cookies (Yurumeet with separate `serverOrigin`) | One-time ticket minted via authenticated REST fetch |
| Self-host deployments without DO bindings | Capability check falls back automatically to low-frequency polling |
| Out-of-order or duplicate messages | Idempotent ID-deduplicating merge (`reconcileFetchedWindow` / `mergeMessagesById`) |
| Missed events during disconnects | 200-event ring buffer replay; `resync` triggers full refetch if exceeded |
| Emit failure breaking writes | Best-effort emit with warning log; REST mutation always succeeds |
| Ticket leakage | Single-use, short TTL (~60s), SHA-256 hashed, bound to `actorApId` |
