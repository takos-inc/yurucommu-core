# Standard Web Push Delivery

This document describes how a `yurucommu-core` instance sends standard Web Push (RFC 8291 / RFC 8292) directly to browsers, installed PWAs, and browser-based clients (including Takosumi Mobile). Cross-product rationale lives in `takos-control` (`docs/platform/takosumi-mobile-browser.md` and ADR 0026).

## Registration

`src/backend/lib/notification-pushers.ts` owns pusher registration, removal, per-account registration limits, and session binding. Both registration routes and logout call this module directly; delivery enforces the same URL rules and session checks before sending.

`POST /api/notifications/pushers` supports `kind: "webpush"` using the Matrix MSC4174 field layout:

```json
{
  "product": "yurucommu",
  "pusher": {
    "kind": "webpush",
    "app_id": "jp.takos.yurucommu.web",
    "pushkey": "<subscription p256dh (base64url)>",
    "lang": "en",
    "data": { "url": "<subscription endpoint>", "auth": "<subscription auth (base64url)>" }
  }
}
```

- `pushkey` must be canonical unpadded base64url encoding an uncompressed point on the P-256 curve; otherwise the server returns `400`.
- `data.url` is validated with the same rules as gateway URLs: `https`, port `443`, rejecting IP literals, `localhost`, `.local`, `.internal`, `.home`, `.lan`, single-label hosts, and empty labels (including trailing dots such as `localhost.` or `intranet.`). The gateway host allowlist is not applied because push endpoints can be hosted by any browser push service. For local development only, `YURUCOMMU_NOTIFICATION_PUSH_ALLOW_INSECURE_LOOPBACK` permits loopback `http://127.0.0.1` URLs. Both the SDK and server share `notification-push-url.ts` for syntax validation and normalization; registration enforces a 2,048-character limit after trimming.
- Stored fields: `pushkey` (`p256dh`), `gateway_url` (endpoint), and `data_json` (`{ auth, session }`). `session` is the registering request's stored session key (`sessions.id`, from cookie or Bearer auth) and is server-internal only; neither `auth` nor `session` is ever returned in responses. Requests without session credentials receive `401`.
- Ownership transfer across accounts for an existing `(product, app_id, p256dh)` row is allowed only when the caller presents the exact matching endpoint and `auth` secret (same browser signing in as another account). Matching only `p256dh` returns `409` without modifying the existing row. Because `p256dh` is not secret, this prevents another user from hijacking a subscription. Both the pre-check `SELECT` and upsert `setWhere` enforce this rule without altering the unique index.
- There is no MSC4174 activation round-trip and no schema change (`kind` already exists).
- Deletion uses `DELETE /api/notifications/pushers` with `app_id` and `pushkey` (`p256dh`).

### Session Binding

Notification payloads include the sender's display name on the lock screen. To stop delivering to signed-out devices, every `webpush` row is bound to the session that registered it:

- Before each send, delivery verifies that the bound session still exists for the same account and has not expired. If not, delivery skips the send and deletes the row. Logout, session rotation, revocation, expiration, and account deletion all halt delivery automatically. Rows missing `session` are also rejected.
- `POST /api/auth/logout` deletes `webpush` rows registered by that session immediately (best-effort; send-time verification guarantees enforcement even if cleanup fails).
- Browser SDKs re-register subscriptions when the app opens under an active session, rebinding them to the current session.
- Existing cleanup still removes pushers whose `last_seen_at` is older than 90 days.

Native app `http` pushers registered under a host session also receive the same server-owned `data_json.session` binding. Delivery verifies session existence, owner, and expiry before posting to the gateway and removes expired bindings. Even if app logout races with unregister (`401`), notifications stop for ended sessions. The binding is excluded from responses and gateway payloads and cannot be overwritten by client-supplied `data.session`. Re-registering the same device under a new session prevents stale cleanup from deleting the updated row. Legacy actor-only gateway registrations without a host session retain their unbound behavior until re-registered with a valid session.

## VAPID Key Derivation

- Derived deterministically from `ENCRYPTION_KEY` (32-byte hex) using HKDF-SHA256 (empty salt, `info = "yurucommu/web-push/vapid/v1" || 0x00 || counter`) with rejection sampling until `1 <= d < n`. No extra secret slot or storage is required.
- Exposed via `GET /api/notifications/pushers/config` as `web_push_instance_public_key`. If `ENCRYPTION_KEY` is missing or invalid, this field is `null` and `webpush` registration returns `400`. The legacy manual `YURUCOMMU_NOTIFICATION_PUSH_WEB_PUSH_PUBLIC_KEY` variable is ignored.
- The legacy `web_push_public_key` field stays in the response as `null`. Pre-4.2.0 SDKs compared that field against the subscription key and unsubscribed on mismatch; returning `null` leaves older tabs in an unconfigured state instead of destroying subscriptions created by 4.2.0+ clients. Existing `http` rows from older SDKs continue using the gateway if configured until migrated.
- Browser SDKs (`@takosjp/yurucommu-api` >= `4.2.0`) read only `web_push_instance_public_key`. `fetchNotificationPusherPublicConfig()` returns both fields and sets `enabled: true` only when the instance key is present. `createBrowserPushConfigResolver().resolveConfig()` returns `null` if `/config` cannot be fetched; `buildTimeValues` are ignored and `buildTimeConfig()` always returns `null`.
- Rotating the key requires bumping the HKDF label version. When the browser SDK detects a changed public key on the same server, it re-subscribes and re-registers automatically.

## Delivery

`processNotificationPushJob` manages queue lease renewal and retry bookkeeping. [`web-push/delivery.ts`](../../src/backend/lib/web-push/delivery.ts) builds the notification payload once and sends to each `webpush` subscription via `sendWebPush`. [`notification-push-gateway.ts`](../../src/backend/lib/notification-push-gateway.ts) batches `http` pushers to Matrix Push Gateways and handles removal or retries based on responses.

- Payload encryption follows RFC 8291 (`aes128gcm`, record size `4096`, single record), verified against RFC 8291 Appendix A test vectors.
- `Authorization: vapid t=<ES256 JWT>, k=<public key>`, with `aud` set to the endpoint origin, `exp` set to 12 hours, and `sub` set to the `APP_URL` origin. Identical `(key, aud, sub)` JWTs are cached until under 1 hour remains.
- `TTL` is `172800` seconds; `Urgency` is `high` for DMs/talk and `normal` otherwise. Redirects are never followed (`redirect: "manual"`).
- DMs attach a per-recipient, per-conversation `Topic` header (sent unencrypted to the push service as APNs collapse-id / FCM collapse-key). To prevent external correlation or brute-forcing of public actor IDs, `Topic` is computed as the first 24 bytes (32 base64url chars) of `HMAC-SHA256(topicKey, uint32be(len(recipientActorId)) || recipientActorId || conversationId)`, where `topicKey = HKDF-SHA256(IKM = ENCRYPTION_KEY, salt = "", info = "yurucommu/web-push/topic/v1")`.
- Endpoints are re-validated before every send. On Bun/Node self-hosts, DNS resolution (`assertSafeRemoteUrlResolved`) additionally blocks any non-public IP (preventing rebinding names like `127.0.0.1.nip.io`); DNS lookup timeouts retry later, while resolved private addresses record `last_error` without retrying. Cloudflare Workers omit OS DNS lookup because Workers `fetch` already blocks private addresses. Endpoint URLs (whose paths contain device tokens) are never written to `last_error` or logs.
- Response handling:

  | Response | Action |
  | --- | --- |
  | `2xx` | Delivered |
  | `404`, `410` | Delete pusher |
  | Timeout, network error, `408`, `429`, `5xx` | Retry later (honoring `Retry-After`, capped at 12 hours) |
  | `3xx`, other `4xx` (`401`, `403`, `413`, etc.) | Record in `last_error`; do not retry and do not delete pusher |

  `403` does not delete pushers so a server-side signing misconfiguration cannot wipe all user subscriptions.
- Per-pusher exceptions retry only that pusher. If job-level bookkeeping (such as lease renewal) fails, already-settled pushers (delivered, deleted, or permanently failed) are excluded from retry to avoid duplicate notifications.

## Payload Format (Declarative Web Push)

```json
{
  "web_push": 8030,
  "notification": {
    "title": "Yurucommu",
    "body": "Sakura followed you",
    "navigate": "https://yurucommu.example/notifications",
    "lang": "en",
    "tag": "notifications",
    "app_badge": "3"
  }
}
```

- `title` is the product display name (`yurucommu` -> `Yurucommu`, `yurume` -> `Yurumeet`). `navigate` is constrained to the `APP_URL` origin (`/notifications` for Yurucommu, `/` for Yurumeet).
- `body` includes only the sender's display name and event kind, never post or message content. Language selects Japanese when `pusher.lang` starts with `ja` (or is omitted) and English otherwise.
- `app_badge` carries the product unread count; `tag` is `notifications` for Yurucommu, `dm-<topic>` for DMs, and `talk` for Yurumeet.
- Plaintext JSON is bounded to `2,048` bytes (truncating `body` first, then `title` if necessary).

Each app's Service Worker (`public/notification-push-sw.js`) renders this payload and falls back to the app's default page if `navigate` points to another origin.
