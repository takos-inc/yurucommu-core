import { expect, test } from "bun:test";
import { Hono } from "hono";

import { assertSpyCalls, spy, stub } from "#test/mock";
import type { Database } from "../../../db/index.ts";
import { requireBearerAuth } from "../../middleware/bearer-auth.ts";
import type { Env, Variables } from "../../types.ts";
import {
  accessTokenInfo,
  createSignedInDb,
  SUBJECT,
} from "../helpers/oidc-person.ts";

function createApp(db?: Database) {
  const app = new Hono<{ Bindings: Env; Variables: Variables }>();
  app.use("*", async (c, next) => {
    if (db) c.set("db", db);
    await next();
  });
  app.post("/deploy", requireBearerAuth("apps:deploy"), (c) => {
    const token = c.get("oauthToken");
    expect(token).toBeTruthy();
    if (!token) throw new Error("oauthToken was not set");
    return c.json({ sub: token.sub });
  });
  return app;
}

test("requireBearerAuth fails closed when Accounts OIDC config is missing", async () => {
  const app = createApp();
  const fetchSpy = spy(globalThis, "fetch");

  try {
    const res = await app.fetch(
      new Request("https://test.local/deploy", {
        method: "POST",
        headers: { Authorization: "Bearer token" },
      }),
      {
        OIDC_CLIENT_ID: "takos-client",
        OIDC_CLIENT_SECRET: "takos-secret",
      } as never,
    );

    expect(res.status).toEqual(500);
    assertSpyCalls(fetchSpy, 0);
  } finally {
    fetchSpy.restore();
  }
});

test("requireBearerAuth introspects against the configured Accounts issuer", async () => {
  const app = createApp(await createSignedInDb());
  const fetchImpl = spy((_input: string | URL | Request) =>
    Promise.resolve(
      new Response(
        JSON.stringify(accessTokenInfo({ scope: "apps:deploy repos:read" })),
        {
          status: 200,
          headers: { "Content-Type": "application/json" },
        },
      ),
    ),
  );
  const fetchStub = stub(globalThis, "fetch", fetchImpl);

  try {
    const res = await app.fetch(
      new Request("https://test.local/deploy", {
        method: "POST",
        headers: { Authorization: "Bearer token" },
      }),
      {
        OIDC_ISSUER_URL: "https://accounts.example.com",
        OIDC_CLIENT_ID: "takos-client",
        OIDC_CLIENT_SECRET: "takos-secret",
      } as never,
    );

    expect(res.status).toEqual(200);
    expect(await res.json()).toEqual({ sub: SUBJECT });
    assertSpyCalls(fetchImpl, 1);
    expect(String(fetchImpl.calls[0].args[0])).toContain(
      "https://accounts.example.com/oauth/introspect",
    );
  } finally {
    fetchStub.restore();
  }
});

test("requireBearerAuth bounds a stalled introspection request", async () => {
  const app = createApp(await createSignedInDb());
  let observedSignal: AbortSignal | undefined;
  const fetchImpl = spy(
    (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      observedSignal = init?.signal ?? undefined;
      return Promise.reject(
        Object.assign(new Error("timed out"), { name: "TimeoutError" }),
      );
    },
  );
  const fetchStub = stub(globalThis, "fetch", fetchImpl);

  try {
    const res = await app.fetch(
      new Request("https://test.local/deploy", {
        method: "POST",
        headers: { Authorization: "Bearer token" },
      }),
      {
        OIDC_ISSUER_URL: "https://accounts.example.com",
        OIDC_CLIENT_ID: "takos-client",
        OIDC_CLIENT_SECRET: "takos-secret",
      } as never,
    );

    expect(observedSignal).toBeInstanceOf(AbortSignal);
    expect(res.status).toEqual(503);
    expect(await res.json()).toEqual({
      error: "temporarily_unavailable",
      error_description: "Introspection request failed",
    });
  } finally {
    fetchStub.restore();
  }
});
