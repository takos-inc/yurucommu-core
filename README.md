# Yurucommu Core

Shared ActivityPub, server API, database schema, and runtime engine library for the Yurucommu product family (`@takosjp/yurucommu-core` and `@takosjp/yurucommu-api`).

This repository is a library, not a deployable application. Deploy one of the product repositories instead:

- [`takos-inc/yurucommu`](https://github.com/takos-inc/yurucommu): Feed, story, and profile full-stack app, `yurucommu.com` site, Worker artifact, and deployment modules.
- [`takos-inc/yurumeet`](https://github.com/takos-inc/yurumeet): Talk-first full-stack app (`yurume` is the short client identifier used in discovery and push registration).

## Capabilities

- **ActivityPub federation**: Cross-server follow, post, boost, like, reply, and community delivery with HTTP Signature verification, SSRF-guarded outbound fetches, and actor/domain blocklists.
- **Server API**: Hono routes for actors, posts, stories, DMs, communities, media, notifications, search, recommendations, and push registration.
- **Typed client SDK**: `@takosjp/yurucommu-api` (`packages/api`) for Yurucommu, Yurumeet, mobile, and third-party clients.
- **Authentication** supports local passwords, Google/X OAuth and Takosumi Accounts OIDC.
  Before upgrading a database that already contains Takosumi actors, follow the
  [issuer verification procedure](migrations/README.md#migration-0042-and-takosumi-sign-in).
- **Portable runtime lanes**: Single Worker bundle supporting both direct Cloudflare bindings (`cloudflare`) and Takoform Edge v1 portable facades (`portable`). See [Runtime lanes](docs/design/runtime-lanes.md).

## Package Boundaries

- Clients import `@takosjp/yurucommu-api`.
- Product Worker entrypoints import `@takosjp/yurucommu-core/server` to construct the Hono backend and `@takosjp/yurucommu-core/migrations` for schema activation.
- Do not import unpublished internal source paths from a checkout or substitute `file:`, `workspace:`, or Git dependencies in product releases.
- Yurucommu implements ActivityPub federation, content delivery, and identity at the application layer with no dependency on Takos core services.

## Development

```bash
bun install
bun run check   # complete portable gate
bun run test    # portable suites and packed-consumer checks
bun run lint    # alias of bun run check
bun run fmt     # Prettier formatting
```

Repository layout:

- `src/backend/`: Hono routes, ActivityPub federation, delivery pipeline, runtime adapters
- `packages/api/`: Shared `@takosjp/yurucommu-api` npm package
- `src/db/schema/` and `migrations/`: Drizzle schema and SQL migrations

`bun run check` runs formatting checks, `tsc --noEmit`, OpenTofu artifact guard, portable Worker bundle verification (`check:worker-bundle`), API build, unit/integration tests, release content validation, and packed-consumer import tests (no npm registry access required).

API package commands:

```bash
bun run build:api  # build @takosjp/yurucommu-api
bun run pack:api   # npm pack --dry-run for @takosjp/yurucommu-api
```

### Linux procfs native verification

Two real-kernel probes for sibling PID namespace ownership and `hidepid=2` live in `test-native/` and run separately on a Linux host with `unshare`, `mount`, and `setpriv`:

```bash
bun run check:native:linux-procfs
```

Prerequisite probes run with a 10-second timeout; missing tools or insufficient privileges exit nonzero with raw diagnostics. The native suite has a 60-second ceiling (timeout exits `124` and cleans up its own process group). Green portable CI does not cover this native verification.

### Core-to-product release order

1. Publish `@takosjp/yurucommu-core` and `@takosjp/yurucommu-api` from the same release tag after `bun run check` passes. See [npm package release](docs/operations/npm-package-release.md).
2. After both packages are live on npm, update version ranges and `bun.lock` in `yurucommu` and `yurumeet`.
3. Pass `bun run check:core-release` and the full product gate before releasing product Worker artifacts.

When a client runs on a separate origin, add that origin to the server's CORS and CSRF allowlists.

## Documentation

- [Runtime lanes](docs/design/runtime-lanes.md): Raw Cloudflare bindings vs. portable Edge facades and request-established public origin rules
- [Web Push delivery](docs/design/web-push.md): Built-in RFC 8291/8292 Web Push, VAPID key derivation, and session-bound pushers
- [Realtime WebSocket fanout](docs/design/realtime-websocket-fanout.md): Per-user `RealtimeStreamDO` and Actor execution design
- [Call feature (WebRTC)](docs/design/call-feature.md): Cross-instance WebRTC signaling engine and `CallClient`
- [Outgoing follow status](docs/design/actor-outgoing-follow-status.md): Viewer-scoped follow state contract
- [Database migrations](migrations/README.md): Migration layout and ordering
- [npm package release](docs/operations/npm-package-release.md): Package release workflow
- [Yurucommu documentation](https://yurucommu.com/help/)
