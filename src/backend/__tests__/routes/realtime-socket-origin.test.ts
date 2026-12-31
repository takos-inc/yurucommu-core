import { describe, expect, test } from "bun:test";

import { sessions } from "../../../db/index.ts";
import { hashSessionIdForEnv } from "../../lib/crypto.ts";
import { createYurucommuBackendApp } from "../../public.ts";
import { createActor } from "../../routes/auth-helpers.ts";
import type { Env } from "../../types.ts";
import { createTestDb } from "../helpers/d1-semantics.ts";

const APP_URL = "https://social.apps.example";
const SIBLING_ORIGIN = "https://other.apps.example";
const SESSION = "raw-session";

/**
 * Drives the assembled app, with a stream namespace that records which auth
 * mode reached the per-user stream. 204 stands in for the runtime-only 101.
 */
async function harness(overrides: Record<string, unknown> = {}) {
  const { db } = await createTestDb();
  const forwarded: string[] = [];
  const kv = new Map<string, string>();
  const env = {
    APP_URL,
    DB_INSTANCE: db,
    KV: {
      get: async (key: string) => kv.get(key) ?? null,
      put: async (key: string, value: string) => void kv.set(key, value),
      delete: async (key: string) => void kv.delete(key),
    },
    YURUCOMMU_SESSION_HASH_SALT: "realtime-socket-origin-salt",
    REALTIME_STREAM: {
      idFromName: (name: string) => name,
      get: () => ({
        fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
          const request = new Request(input, init);
          if (new URL(request.url).pathname === "/_ticket") {
            return Response.json({ ticket: "minted" });
          }
          forwarded.push(request.headers.get("X-Realtime-Auth") ?? "none");
          return new Response(null, { status: 204 });
        },
      }),
    },
    ...overrides,
  } as unknown as Env;
  const actor = await createActor(db, env, {
    username: "alice",
    name: "Alice",
    takosUserId: "local:alice",
    role: "owner",
  });
  const sessionKey = await hashSessionIdForEnv(env, SESSION);
  await db.insert(sessions).values({
    id: sessionKey,
    memberId: actor.apId,
    accessToken: sessionKey,
    expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
  });
  const app = createYurucommuBackendApp();
  const base = (overrides.APP_URL as string | undefined) ?? APP_URL;
  return {
    forwarded,
    upgrade: (headers: Record<string, string>, ticketed = false) =>
      app.fetch(
        new Request(
          `${base}/api/realtime/socket${
            ticketed
              ? `?actor=${encodeURIComponent(actor.apId)}&ticket=minted`
              : ""
          }`,
          { headers: { Upgrade: "websocket", ...headers } },
        ),
        env,
      ),
    mintTicket: (headers: Record<string, string>) =>
      app.fetch(
        new Request(`${base}/api/realtime/ticket`, {
          method: "POST",
          headers,
        }),
        env,
      ),
  };
}

const COOKIE = { Cookie: `session=${SESSION}` };
const BEARER = { Authorization: `Bearer ${SESSION}` };

describe("GET /api/realtime/socket origin policy", () => {
  test.each([
    ["a same-site sibling", SIBLING_ORIGIN],
    ["another port on the same host", `${APP_URL}:8443`],
    ["an opaque", "null"],
    ["a custom-scheme", "tauri://localhost"],
  ])("refuses a cookie upgrade from %s origin", async (_label, origin) => {
    const h = await harness();
    const response = await h.upgrade({ ...COOKIE, Origin: origin });
    expect(response.status).toBe(403);
    expect(h.forwarded).toEqual([]);
  });

  test("refuses a cookie upgrade without an Origin", async () => {
    const h = await harness();
    expect((await h.upgrade(COOKIE)).status).toBe(403);
    expect(h.forwarded).toEqual([]);
  });

  test("an Authorization header does not exempt a cookie upgrade", async () => {
    const h = await harness();
    const response = await h.upgrade({
      ...COOKIE,
      ...BEARER,
      Origin: SIBLING_ORIGIN,
    });
    expect(response.status).toBe(403);
    expect(h.forwarded).toEqual([]);
  });

  test("accepts a cookie upgrade from the APP_URL origin", async () => {
    const h = await harness();
    const response = await h.upgrade({ ...COOKIE, Origin: APP_URL });
    expect(response.status).toBe(204);
    expect(h.forwarded).toEqual(["session"]);
  });

  test("accepts a cookie upgrade from a CSRF_ALLOWED_ORIGINS entry", async () => {
    const h = await harness({ CSRF_ALLOWED_ORIGINS: "https://talk.example" });
    const response = await h.upgrade({
      ...COOKIE,
      Origin: "https://talk.example",
    });
    expect(response.status).toBe(204);
    expect(h.forwarded).toEqual(["session"]);
  });

  test("accepts a local development client on another localhost port", async () => {
    const h = await harness({ APP_URL: "http://localhost:8787" });
    const response = await h.upgrade({
      ...COOKIE,
      Origin: "http://localhost:5173",
    });
    expect(response.status).toBe(204);
    expect(h.forwarded).toEqual(["session"]);
  });

  test.each([
    ["no Origin", {}],
    ["a custom-scheme Origin", { Origin: "tauri://localhost" }],
    ["an unrelated cookie", { Cookie: "__cf_bm=edge" }],
  ])("accepts a bearer upgrade with %s", async (_label, headers) => {
    const h = await harness();
    const response = await h.upgrade({ ...BEARER, ...headers });
    expect(response.status).toBe(204);
    expect(h.forwarded).toEqual(["session"]);
  });

  test.each([
    ["no Origin", {}],
    ["a custom-scheme Origin", { Origin: "tauri://localhost" }],
    ["a cross-origin web client", { Origin: SIBLING_ORIGIN }],
    [
      "a session cookie the client did not ask for",
      { ...COOKIE, Origin: "tauri://localhost" },
    ],
  ])(
    "lets the ticket authorize an upgrade with %s",
    async (_label, headers) => {
      const h = await harness();
      const response = await h.upgrade(headers, true);
      expect(response.status).toBe(204);
      expect(h.forwarded).toEqual(["ticket"]);
    },
  );

  test("a sibling origin cannot mint a ticket from the cookie", async () => {
    const h = await harness();
    expect(
      (await h.mintTicket({ ...COOKIE, Origin: SIBLING_ORIGIN })).status,
    ).toBe(403);
    expect((await h.mintTicket({ ...COOKIE, Origin: APP_URL })).status).toBe(
      200,
    );
    expect((await h.mintTicket(BEARER)).status).toBe(200);
  });
});
