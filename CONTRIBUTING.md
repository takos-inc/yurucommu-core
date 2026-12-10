# Contributing to Yurucommu Core

Contributions to `@takosjp/yurucommu-core` and `@takosjp/yurucommu-api` are welcome.

## Getting Started

1. Fork [`takos-inc/yurucommu-core`](https://github.com/takos-inc/yurucommu-core) and clone your fork.
2. Install dependencies with `bun install`.
3. Make your changes and run `bun run check` before opening a pull request.

## Guidelines

- Keep tests, package builds, and packed-consumer checks self-contained and reproducible.
- Never commit secrets, credentials, or production account/resource identifiers.
- Update `README.md`, `.env.example`, or relevant `docs/design/` documents when changing public behavior or contracts.
- Keep `src/backend` compatible with both `cloudflare` and `portable` runtime lanes (`bun run check:worker-bundle`).
