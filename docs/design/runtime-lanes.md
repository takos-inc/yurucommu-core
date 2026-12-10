<!--
SPDX-License-Identifier: AGPL-3.0-or-later
-->

# Runtime Lanes: Running One Bundle on Raw Bindings and Portable Facades

Status: **Implemented** (`src/backend/runtime/lane.ts`, tested in `src/backend/__tests__/runtime/`)
Shipped in: `@takosjp/yurucommu-core` / `@takosjp/yurucommu-api` **4.1.0** (4.1.1 removed `MEDIA` shape sniffing and static `node:` imports from the portable bundle; 4.1.2 introduced request-established public origins; 4.1.3 made origin establishment lane-independent; 4.1.4 aligned `edge.objects` return shapes with R2; 4.1.5 switched `ETag` headers to RFC 9110 quoted `httpEtag`)
Owner: `yurucommu-core`
Consumers: `yurucommu`, `yurumeet` (Worker entrypoint composition)

A single Worker bundle runs on two runtime binding shapes:

| Lane | Host projecting bindings | `env.DB` | `env.KV` | `env.MEDIA` | `env.DELIVERY_QUEUE` |
| --- | --- | --- | --- | --- | --- |
| `cloudflare` | Direct Cloudflare Workers and ordinary-Workers Takoserver backends | `D1Database` | `KVNamespace` | `R2Bucket` | `Queue` |
| `portable` | Wrapper hosts (self-host workerd, managed Workers-for-Platforms) | `edge.sql@1.0.0` | `edge.kv@1.0.0` | `edge.objects@1.0.0` | `edge.queue@1.0.0` |

**A lane names the binding shape, not the IaC tool used to deploy.** A Takoserver backend backed by ordinary Cloudflare Workers projects native `D1Database` / `KVNamespace` / `R2Bucket` / `Queue` bindings (`cloudflare` lane). Wrapper hosts (self-hosted workerd and managed Workers-for-Platforms) wrap `env` in a generated host entrypoint so every binding implements the declared portable Edge facade (`portable` lane) with identical method names, options, and errors.

## Declare the Lane; Never Sniff It

Two of the five bindings cannot be distinguished by method names: `edge.kv` and `KVNamespace` expose the same five methods, and both queue producers expose `send` / `sendBatch`. Guessing wrong causes silent corruption later (for example, passing `{ type: "json" }` to `edge.kv.get`, which ignores the second argument and returns bytes).

Deployments declare the lane via `YURUCOMMU_RUNTIME_LANE`:

- Allowed values: `cloudflare` (default when unset) and `portable`.
- Unknown values (including legacy `takoform-v1`) fail fast at startup with `RuntimeLaneError` instead of falling back.
- **`DB` is the only decisive cross-check**: `execute`/`query`/`transaction` (`portable`) and `prepare`/`batch` (`cloudflare`) are disjoint. A mismatch between the declared lane and `DB` throws `RuntimeLaneError`.
- **`MEDIA` is not decisive**: `edge.objects@1.0.0` deliberately matches `R2Bucket` method names (`head`, `get`, `put`, `delete`, `list`, and multipart operations). `MEDIA` is always wrapped according to the declared lane without sniffing its shape. `isNativeR2Bucket` and `isEdgeObjectsBinding` only check bucket shape and must not be used for lane detection.

Set `YURUCOMMU_RUNTIME_LANE = "portable"` only on wrapper hosts (self-hosted workerd and managed Workers-for-Platforms). Leave it unset (or `"cloudflare"`) for direct Cloudflare Workers and ordinary-Workers backends.

## Usage from a Worker Entrypoint

```ts
import {
  wrapRuntimeBindings,
  wrapRuntimeMessageBatch,
  resolveRuntimeLane,
} from "@takosjp/yurucommu-core/server";

export default {
  async fetch(request, bindings, ctx) {
    return app.fetch(request, wrapRuntimeBindings(bindings), ctx);
  },
  async queue(batch, bindings) {
    const lane = resolveRuntimeLane(bindings.YURUCOMMU_RUNTIME_LANE);
    return handleYurucommuQueueBatch(
      wrapRuntimeMessageBatch(batch, lane),
      wrapRuntimeBindings(bindings),
    );
  },
};
```

The default export of `@takosjp/yurucommu-core/server` is already lane-aware. `wrapCloudflareBindings` and `wrapCloudflareMessageBatch` remain available for entrypoints guaranteed to receive native bindings.

Durable Object bindings (`CALL_SIGNALING`, `REALTIME_STREAM`) pass through unchanged in both lanes. Because Edge `WorkerVersion` without DO bindings leaves them unbound on `portable` deployments, call and realtime routes return `503` and clients fall back to polling.

## Lane-Specific Contracts

### `edge.sql` (Record Rows, Not Positional Arrays)

D1 supplies positional arrays to Drizzle's `sqlite-proxy`, whereas `edge.sql` returns records keyed by result column name. On joins with colliding column names (such as `inbox.actor_ap_id` and `activities.actor_ap_id`), a plain record silently drops one column and shifts subsequent fields.

`sqlite-proxy-rows.ts` rewrites unaliased projections before execution to unique non-numeric aliases (`__c0`, `__c1`, ...), invisible to Drizzle, and throws `ProxyColumnMismatchError` if returned column count differs from projected columns. For raw statements (`db.get(sql\`...\`)`) whose callers read named properties (such as `row.matched` in block/mute checks), column names are attached as non-enumerable properties on the returned array so both positional and named access work.

- `db.batch([...])` maps to `edge.sql`'s single-round-trip atomic `transaction()`.
- Explicit `BEGIN` / `COMMIT` / `SAVEPOINT` are not supported on the request path; use `db.batch`.
- Bound parameters are limited to `null | number | string | { encoding: "base64", data }`. Booleans encode as `0`/`1`; `Uint8Array`/`ArrayBuffer` encode as base64 blobs.
- Avoid raw SQL `SELECT *` with joins because `*` cannot be aliased and bypasses column-count verification.

### Managed Relational Lane

Takosumi's managed relational lane (`managed-relational.ts`) uses positional `{ columns, rows }` transport and shares `sqlite-proxy-rows.ts` with `edge.sql`. Additional constraints:

- Statements are trimmed before sending because the runtime contract requires trimmed SQL.
- Zero-row `get` queries must return `undefined` (not `[]`) so Drizzle's `mapGetResult` short-circuits instead of producing an object of `undefined` fields.

### `edge.kv`

- Reads always return bytes; `{ type: "text" | "json" | "arrayBuffer" }` decoding is performed in the adapter.
- Absolute `expiration` timestamps are converted to relative `expirationTtlSeconds`.
- Minimum TTL is `60` seconds (matching Cloudflare KV); smaller values are rejected rather than clamped.
- Metadata values must be strings; non-string values are rejected without coercion.
- `list()` returns only key names (`expiration` and `metadata` are always absent on this lane).

### `edge.queue`

- Payloads are JSON-serialized bytes rather than structured-cloned JS values.
- Consumer batches use `acknowledge` / `acknowledgeAll` / `timestampMillis` (not `ack` / `ackAll` / `timestamp`), with `{ encoding: "base64", data }` bodies.
- `retry({ delaySeconds: 0 })` is translated to an omitted delay because the facade rejects `0`.

### `edge.objects` (R2-Shaped Responses, Narrower Feature Set)

Since `4.1.4`, `wrapEdgeObjectsAsBucket(env.MEDIA)` returns `R2Object` / `R2ObjectBody`-shaped responses for `head`, `get`, `put`, and `list`:

| Parity | Members |
| --- | --- |
| Full parity | `key`, `size`, `etag`, `httpEtag`, `httpMetadata`, `customMetadata`, `range`, `writeHttpMetadata()`; on body responses: `body`, `bodyUsed`, `arrayBuffer()`, `bytes()`, `text()`, `json()`, `blob()` |
| Best effort | `uploaded` (`Date` on `head`/`list`, `undefined` on `get`/`put`) |
| Omitted | `version`, `checksums`, `storageClass` |

- **Single-read body**: Body helpers and `bodyUsed` are backed by a real `Response`; reading twice rejects with `TypeError`. `blob()` returns raw bytes without setting `type`; read content type via `httpMetadata` or `writeHttpMetadata()`.
- **`customMetadata`** is always `undefined` (not part of the `edge.objects` interface).
- **`etag` vs. `httpEtag`**: `etag` passes through the Host's opaque value unchanged; `httpEtag` is always a header-safe RFC 9110 quoted entity-tag. Since `4.1.5`, `ETag` HTTP headers emit `httpEtag` exclusively so caches match reliably.
- **Conditional requests (`If-None-Match`)**: Weak comparison per RFC 9110 §13.1.2 (`ifNoneMatchIsFresh` in `src/backend/lib/conditional-request.ts`) against the emitted `httpEtag`, evaluated **after** authorization so `If-None-Match: *` cannot probe private objects.
- **Private media caching**: Authorization-dependent media responses (`ALLOW_PRIVATE`, including followers/direct/community/story/unattached uploads and author responses) send `Cache-Control: private, no-store` on 200 and 304 so logout or viewer changes cannot serve stale private bytes from browser cache. `ALLOW_PUBLIC` images (`1y`) and videos (`1w`) keep `public, max-age` + `ETag`.
- **Streaming `put`**: `Blob`/`File`, `ArrayBuffer`, and `string` bodies stream with a declared `contentLength`; only unsized `ReadableStream` bodies are buffered in the Worker.
- **`delete`**: Array arguments execute sequentially per unique key (non-atomic).
- **Partial body guard**: If a Host returns a `partial` body for an unranged `get`, the adapter discards the body and rejects rather than serving truncated bytes.
- **`list`**: Translates facade `prefixes` to R2's `delimitedPrefixes`; entries do not include content types.

## Request-Established Public Origin (When `APP_URL` Is Unset)

Status: **Implemented** (`src/backend/runtime/public-origin.ts`, tested in `src/backend/__tests__/runtime/public-origin.test.ts`; lane-independent since `4.1.3`).

ActivityPub IDs, OIDC `redirect_uri`, notification links, and `.well-known` documents require an absolute origin. On Takoform Hosts, `WorkerEndpoint` assigns the public origin *after* `WorkerVersion` is created, so `APP_URL` cannot always be supplied as a plain variable at apply time.

Resolution precedence (both lanes):

1. **`APP_URL` environment variable** (always authoritative when set; never overridden or cached).
2. **Pinned origin in `KV`** (`__yurucommu/runtime/canonical-origin/v1`), shared by request and background paths. **First writer wins**; subsequent requests with other `Host` headers never overwrite it.
3. **Current request's `request.url` origin**, if no pin exists yet.
4. Otherwise no origin is known; background jobs fail safe instead of emitting `undefined/ap/...`.

### Trust Model

- Only the runtime-supplied `request.url` is trusted. `Host`, `X-Forwarded-Host`, and `X-Forwarded-Proto` headers are never read.
- **HTTPS required**: Non-loopback origins must use `https:`. Loopback `http:` (`localhost`, `127.0.0.1`, `[::1]`, `*.localhost`) is allowed for local development.
- **TLS-terminating reverse proxies**: If Caddy, nginx, or a tunnel forwards plaintext `http://` to the Worker under a routable hostname, derivation refuses to pin it and `/readyz` reports `APP_URL` missing (`503`). Set `APP_URL` explicitly in those deployments.
- **KV consistency**: First-writer-wins uses read -> write -> read-back. If read-back observes a different winner, the losing isolate rejects that request rather than serving two identities. Observations are cached per isolate; setting `APP_URL` overrides immediately without cache.
- **Per-handler behavior**:
  - `fetch`: Early middleware establishes origin before `/readyz` and `.well-known` routes run. If establishment fails, `APP_URL` remains unset and `/readyz` returns `503`.
  - `queue`: `withRequiredBackgroundPublicOrigin` throws if neither `APP_URL` nor a KV pin exists so the batch retries after traffic establishes the origin.
  - `scheduled`: Retention does not require an application URL.

Custom Worker entrypoints can import `establishRequestPublicOrigin`, `withRequiredBackgroundPublicOrigin`, `canonicalPublicOrigin`, and `CANONICAL_ORIGIN_KV_KEY` from `@takosjp/yurucommu-core/server`.

## Zero Compatibility Flags for Portable Workers

Wrapper hosts run workerd with `compatibilityFlags: ["disallow_importable_env"]` and without `nodejs_compat`. Any static `node:*` import reachable from `@takosjp/yurucommu-core/server` fails module instantiation with `No such module "node:..."`.

`bun run check:worker-bundle` (`scripts/check-worker-bundle-portable.mjs`) bundles the published server export for the browser/ESM platform with `node:*` external and fails if it finds:

- Any static `node:*` import
- Any literal `require("...")`
- Bare `process.` / `process[` references (use `globalThis.process` for probes)

Node filesystem helpers live in `runtime/node-paths.ts` (imported only by Bun/Node runtimes). The single allowlisted lazy `import("node:...")` is `node:dns/promises` in `lib/ssrf.ts`, which is only reached after `federation-fetch.ts` checks `navigator.userAgent !== "Cloudflare-Workers"`.

## Optional vs. Required Bindings

Both self-hosted and managed Takoserver backends project `edge.kv`, `edge.objects`, `edge.queue`, and `edge.sql`. When a deployment intentionally omits optional bindings:

- Missing `DELIVERY_QUEUE` / `DELIVERY_DLQ`: falls back to synchronous delivery and reports in `/healthz`.
- Missing `MEDIA`: media routes return `503 Object storage unavailable`.
- Missing `KV`: always required when `APP_URL` is unset (used for sessions, rate limiting, and canonical origin pinning); without it `/readyz` returns `503`.
