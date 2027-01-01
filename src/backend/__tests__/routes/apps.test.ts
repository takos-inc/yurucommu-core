import { expect, test } from "bun:test";

import { eq } from "drizzle-orm";
import { assertSpyCalls, spy, stub } from "#test/mock";
import {
  accountDeletions,
  accountDeletionTargets,
  actors,
  takosumiOidcIssuer,
  type Database,
} from "../../../db/index.ts";
import { createYurucommuBackendApp } from "../../index.ts";
import { createTestDb } from "../helpers/d1-semantics.ts";
import {
  accessTokenInfo,
  CLIENT_ID,
  createSignedInDb,
  ISSUER,
  SUBJECT,
} from "../helpers/oidc-person.ts";

class MemoryR2ObjectBody {
  readonly httpEtag = "mock-etag";
  readonly httpMetadata?: { contentType?: string };
  readonly contentType?: string;

  constructor(
    private readonly bytes: Uint8Array,
    contentType?: string,
  ) {
    this.contentType = contentType;
    this.httpMetadata = contentType ? { contentType } : undefined;
  }

  get body(): ReadableStream<Uint8Array> {
    const body = new Response(this.bytes.slice()).body;
    if (!body) throw new Error("missing response body");
    return body;
  }

  async arrayBuffer(): Promise<ArrayBuffer> {
    return this.bytes.slice().buffer;
  }
}

class MemoryR2Bucket {
  private readonly objects = new Map<
    string,
    { bytes: Uint8Array; contentType?: string }
  >();

  async put(
    key: string,
    value: ArrayBuffer | string | ReadableStream<Uint8Array>,
    options?: { httpMetadata?: { contentType?: string } },
  ): Promise<void> {
    let bytes: Uint8Array;
    if (typeof value === "string") {
      bytes = new TextEncoder().encode(value);
    } else if (value instanceof ArrayBuffer) {
      bytes = new Uint8Array(value);
    } else {
      const chunks: Uint8Array[] = [];
      const reader = value.getReader();
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        chunks.push(chunk.value);
      }
      const length = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
      bytes = new Uint8Array(length);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.length;
      }
    }

    this.objects.set(key, {
      bytes,
      contentType: options?.httpMetadata?.contentType,
    });
  }

  async get(key: string): Promise<MemoryR2ObjectBody | null> {
    const object = this.objects.get(key);
    if (!object) return null;
    return new MemoryR2ObjectBody(object.bytes, object.contentType);
  }

  async delete(key: string | readonly string[]): Promise<void> {
    for (const one of typeof key === "string" ? [key] : key)
      this.objects.delete(one);
  }

  async list(prefix: string, limit: number) {
    const keys = this.keys().filter((key) => key.startsWith(prefix));
    return { keys: keys.slice(0, limit), complete: keys.length <= limit };
  }

  keys(): string[] {
    return [...this.objects.keys()];
  }
}

function createEnv(media: MemoryR2Bucket) {
  return {
    APP_URL: "https://test.local",
    // extractActorFromSession now consults the session store for a Bearer
    // credential too (not just the cookie), so the /api middleware performs a
    // sessions lookup on this bearer-authenticated deploy. A non-session bearer
    // resolves to "no session" in production; mirror that with a findFirst that
    // returns undefined. (The post-request push-outbox sweep also touches the
    // db, but its failure is swallowed by the middleware and never 500s.)
    DB_INSTANCE: {
      query: { sessions: { findFirst: async () => undefined } },
    },
    MEDIA: media,
    OIDC_ISSUER_URL: "https://accounts.example.com",
    OIDC_CLIENT_ID: "takos-client",
    OIDC_CLIENT_SECRET: "takos-secret",
  } as never;
}

/** Deploy one file with a token that the sign-in service describes as `info`. */
async function deploy(
  db: Database,
  info: unknown,
  options: {
    env?: Record<string, string>;
    file?: Record<string, unknown>;
  } = {},
) {
  const media = new MemoryR2Bucket();
  const introspect = spy((_input: string | URL | Request) =>
    Promise.resolve(Response.json(info)),
  );
  const fetchStub = stub(globalThis, "fetch", introspect);
  try {
    const response = await createYurucommuBackendApp().fetch(
      new Request("https://test.local/api/apps/demo/deploy", {
        method: "POST",
        headers: {
          Authorization: "Bearer service-token",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          files: [
            {
              path: "index.html",
              content: btoa("<!doctype html><script src='/api/x'></script>"),
              contentType: "text/html; charset=utf-8",
              ...options.file,
            },
          ],
        }),
      }),
      {
        ...(createEnv(media) as Record<string, unknown>),
        DB_INSTANCE: db,
        ...options.env,
      } as never,
    );
    return { response, media, introspect };
  } finally {
    fetchStub.restore();
  }
}

async function expectRefused(
  result: Awaited<ReturnType<typeof deploy>>,
  status: number,
  error: string,
) {
  expect(result.response.status).toBe(status);
  expect(await result.response.json()).toMatchObject({ error });
  expect(result.media.keys()).toEqual([]);
}

test("apps deploy accepts cookie-less bearer requests without Origin", async () => {
  const db = await createSignedInDb();
  for (const info of [
    accessTokenInfo(),
    accessTokenInfo({ iss: `${ISSUER}/` }),
    accessTokenInfo({ aud: ["https://other.example", CLIENT_ID] }),
  ]) {
    const { response, media } = await deploy(db, info);
    expect(response.status).toEqual(200);
    expect(await response.json()).toEqual({
      url: `https://test.local/hosted/${SUBJECT}/demo/`,
      files: 1,
    });
    expect(media.keys()).toEqual([`hosted/${SUBJECT}/demo/index.html`]);
  }
});

test("a deployed app is served from the URL that the deploy returned", async () => {
  const db = await createSignedInDb();
  const { response, media } = await deploy(db, accessTokenInfo());
  const { url } = (await response.json()) as { url: string };
  const served = await createYurucommuBackendApp().fetch(
    new Request(url),
    createEnv(media),
  );
  expect(served.status).toBe(200);
  expect(await served.text()).toContain("<!doctype html>");
});

test.each([
  ["another client", { client_id: "other-client", aud: "other-client" }],
  ["another audience", { aud: "https://other.example" }],
  ["another client for this audience", { client_id: "other-client" }],
  ["no client", { client_id: undefined }],
  ["no audience", { aud: undefined }],
  [
    "a personal access token",
    {
      token_use: "personal_access",
      iss: ISSUER,
      client_id: "takosumi-accounts-pat",
      aud: undefined,
    },
  ],
  ["a refresh token", { token_use: "refresh_token" }],
  ["another issuer", { iss: "https://elsewhere.example.com" }],
  ["an unusable issuer", { iss: 1 }],
  ["an inactive token", { active: false }],
  ["a token without a usable state", { active: "false" }],
] as const)("apps deploy refuses %s", async (_name, overrides) => {
  const db = await createSignedInDb();
  await expectRefused(
    await deploy(db, accessTokenInfo(overrides)),
    401,
    "invalid_token",
  );
});

test("apps deploy refuses a token without the deploy scope", async () => {
  const db = await createSignedInDb();
  for (const scope of ["openid", "apps:deploy:read", undefined])
    await expectRefused(
      await deploy(db, accessTokenInfo({ scope })),
      403,
      "insufficient_scope",
    );
});

test("apps deploy trusts only the issuer that this instance's people signed in with", async () => {
  const db = await createSignedInDb();
  const changed = await deploy(db, accessTokenInfo(), {
    env: { OIDC_ISSUER_URL: "https://elsewhere.example.com" },
  });
  await expectRefused(changed, 403, "oidc_issuer_unavailable");
  // Neither the token nor the client secret leaves the instance.
  assertSpyCalls(changed.introspect, 0);
});

test("apps deploy never chooses the issuer of an instance without a sign-in", async () => {
  const { db } = await createTestDb();
  await expectRefused(
    await deploy(db, accessTokenInfo()),
    403,
    "oidc_issuer_unavailable",
  );
  expect(await db.select().from(takosumiOidcIssuer)).toEqual([]);
});

test("apps deploy refuses a subject that has no account on this instance", async () => {
  const db = await createSignedInDb();
  const before = await db.select().from(actors);
  for (const sub of ["tsub_someone-else", "takos", `takos:${SUBJECT}`])
    expect((await deploy(db, accessTokenInfo({ sub }))).media.keys()).toEqual(
      [],
    );
  await expectRefused(
    await deploy(db, accessTokenInfo({ sub: "tsub_someone-else" }), {
      // These settings admit a first sign-in. They do not replace one.
      env: {
        OIDC_OWNER_SUB: "tsub_someone-else",
        OIDC_ALLOWED_SUBS: "takos:tsub_someone-else",
      },
    }),
    403,
    "forbidden",
  );
  expect(await db.select().from(actors)).toEqual(before);
});

test("apps deploy refuses a deleted account and one that is being deleted", async () => {
  const deleted = await createSignedInDb();
  await deleted.update(actors).set({ deletedAt: new Date().toISOString() });
  await expectRefused(
    await deploy(deleted, accessTokenInfo()),
    403,
    "forbidden",
  );

  const deleting = await createSignedInDb();
  const person = await deleting
    .select()
    .from(actors)
    .where(eq(actors.takosUserId, `takos:${SUBJECT}`))
    .get();
  if (!person) throw new Error("missing fixture person");
  await deleting.insert(accountDeletions).values({
    id: "deletion",
    rootActorApId: person.apId,
    rootPublicKeyPem: person.publicKeyPem,
    workerToken: "worker",
    leaseExpiresAt: "2000-01-01T00:00:00.000Z",
  });
  await deleting.insert(accountDeletionTargets).values({
    actorApId: person.apId,
    operationId: "deletion",
    publicKeyPem: person.publicKeyPem,
    followersUrl: person.followersUrl,
    deleteActivityApId: "https://test.local/ap/activities/delete",
    cascadeComplete: false,
  });
  const refused = await deploy(deleting, accessTokenInfo());
  expect(refused.response.status).toBe(409);
  expect(refused.media.keys()).toEqual([]);
});

test.each([
  "",
  ".",
  "..",
  "../demo",
  "a/b",
  "a\\b",
  "a b",
  "a%2Fb",
  "a?b",
  "a#b",
  "a\u0000b",
  "x".repeat(256),
])("apps deploy refuses the unsafe subject %j", async (sub) => {
  // The subject has an account here, so only its form can refuse it.
  const db = await createSignedInDb(sub);
  await expectRefused(
    await deploy(db, accessTokenInfo({ sub })),
    401,
    "invalid_token",
  );
});

test("apps deploy refuses a token without a subject", async () => {
  const db = await createSignedInDb("undefined");
  for (const sub of [undefined, null, 1])
    await expectRefused(
      await deploy(db, accessTokenInfo({ sub })),
      401,
      "invalid_token",
    );
});

test("hosted files are read only for a safe subject and app name", async () => {
  const media = new MemoryR2Bucket();
  await media.put("hosted/a/b/demo/index.html", "nested");
  await media.put("hosted/a/b c/index.html", "spaced");
  for (const path of ["a%2Fb/demo/", "a/b%20c/", "a%2Fb/demo", "a/b%20c"]) {
    const response = await createYurucommuBackendApp().fetch(
      new Request(`https://test.local/hosted/${path}`),
      createEnv(media),
    );
    expect(response.status).toBe(404);
  }
});

test("hosted HTML responses use sandbox CSP instead of the backend app CSP", async () => {
  const app = createYurucommuBackendApp();
  const media = new MemoryR2Bucket();
  await media.put("hosted/client-1/demo/index.html", "<!doctype html>", {
    httpMetadata: { contentType: "text/html; charset=utf-8" },
  });

  const res = await app.fetch(
    new Request("https://test.local/hosted/client-1/demo/"),
    createEnv(media),
  );

  expect(res.status).toEqual(200);
  expect(res.headers.get("Content-Type")).toEqual("text/html; charset=utf-8");
  expect(res.headers.get("Referrer-Policy")).toEqual("no-referrer");
  const csp = res.headers.get("Content-Security-Policy");
  expect(csp).toBeTruthy();
  if (!csp) throw new Error("missing Content-Security-Policy header");
  expect(csp).toContain("sandbox allow-scripts allow-downloads");
  expect(csp).toContain("form-action 'none'");
  expect(!csp.includes("allow-same-origin")).toBeTruthy();
  expect(!csp.includes("https://unpkg.com")).toBeTruthy();
});

test("hosted XML documents are sandboxed with scripts and active loads disabled", async () => {
  const app = createYurucommuBackendApp();
  const media = new MemoryR2Bucket();
  const document = '<?xml version="1.0"?><root>safe fixture</root>';

  const contentTypes = [
    ["application/xml; charset=utf-8", "application/xml; charset=utf-8"],
    ["text/xml", "text/xml"],
    ["application/rss+xml", "application/rss+xml"],
    ["application/atom+xml", "application/atom+xml"],
    ["application/example+xml", "application/example+xml"],
  ] as const;
  for (const [
    index,
    [contentType, expectedContentType],
  ] of contentTypes.entries()) {
    const fileName = `feed-${index}.xml`;
    await media.put(`hosted/client-1/demo/${fileName}`, document, {
      httpMetadata: { contentType },
    });
    expect(await media.get(`hosted/client-1/demo/${fileName}`)).not.toBeNull();

    const res = await app.fetch(
      new Request(`https://test.local/hosted/client-1/demo/${fileName}`),
      createEnv(media),
    );

    expect(res.status).toEqual(200);
    expect(res.headers.get("Content-Type")).toEqual(expectedContentType);
    expect(res.headers.get("X-Content-Type-Options")).toEqual("nosniff");
    expect(await res.text()).toEqual(document);
    const csp = res.headers.get("Content-Security-Policy");
    expect(csp).toContain("sandbox");
    expect(csp).toContain("default-src 'none'");
    expect(csp).not.toContain("allow-scripts");
  }

  await media.put("hosted/client-1/demo/document.xhtml", "<html/>", {
    httpMetadata: { contentType: "application/xhtml+xml" },
  });
  const xhtml = await app.fetch(
    new Request("https://test.local/hosted/client-1/demo/document.xhtml"),
    createEnv(media),
  );
  expect(xhtml.status).toBe(200);
  expect(xhtml.headers.get("Content-Security-Policy")).toContain(
    "sandbox allow-scripts allow-downloads",
  );

  await media.put("hosted/client-1/demo/icon.svg", "<svg/>", {
    httpMetadata: { contentType: "image/svg+xml" },
  });
  const svg = await app.fetch(
    new Request("https://test.local/hosted/client-1/demo/icon.svg"),
    createEnv(media),
  );
  expect(svg.status).toBe(200);
  expect(svg.headers.get("Content-Security-Policy")).toContain(
    "sandbox allow-scripts allow-downloads",
  );
});

test("hosted SPA fallback inherits the sandbox CSP", async () => {
  const app = createYurucommuBackendApp();
  const media = new MemoryR2Bucket();
  await media.put("hosted/client-1/demo/index.html", "<!doctype html>", {
    httpMetadata: { contentType: "text/html; charset=utf-8" },
  });

  const res = await app.fetch(
    new Request("https://test.local/hosted/client-1/demo/dashboard"),
    createEnv(media),
  );

  expect(res.status).toEqual(200);
  expect(res.headers.get("Cache-Control")).toEqual("no-cache");
  const csp = res.headers.get("Content-Security-Policy");
  expect(csp).toBeTruthy();
  if (!csp) throw new Error("missing Content-Security-Policy header");
  expect(csp).toContain("sandbox allow-scripts allow-downloads");
  expect(!csp.includes("allow-same-origin")).toBeTruthy();
});

test("hosted static assets preserve content type and cache headers", async () => {
  const app = createYurucommuBackendApp();
  const media = new MemoryR2Bucket();
  await media.put("hosted/client-1/demo/assets/main.js", "export default 1", {
    httpMetadata: { contentType: "application/javascript; charset=utf-8" },
  });

  const res = await app.fetch(
    new Request("https://test.local/hosted/client-1/demo/assets/main.js"),
    createEnv(media),
  );

  expect(res.status).toEqual(200);
  expect(res.headers.get("Content-Type")).toEqual(
    "application/javascript; charset=utf-8",
  );
  expect(res.headers.get("Cache-Control")).toEqual("public, max-age=3600");
});

test("hosted XML, XHTML, SVG, and arbitrary content types receive sandbox CSP without allow-same-origin", async () => {
  const app = createYurucommuBackendApp();
  const media = new MemoryR2Bucket();
  const cases = [
    [
      "feed.xml",
      "application/xml",
      '<?xml version="1.0"?><x xmlns="http://www.w3.org/1999/xhtml"><script>alert(1)</script></x>',
    ],
    ["doc.xml", "text/xml; charset=utf-8", "<root/>"],
    [
      "page.xhtml",
      "application/xhtml+xml",
      '<html xmlns="http://www.w3.org/1999/xhtml"><script>alert(1)</script></html>',
    ],
    [
      "icon.svg",
      "image/svg+xml",
      '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>',
    ],
    ["payload.bin", "application/octet-stream", "raw-bytes"],
    ["main.js", "application/javascript", "export const x = 1;"],
  ] as const;

  for (const [path, contentType, body] of cases) {
    await media.put(`hosted/client-1/demo/${path}`, body, {
      httpMetadata: { contentType },
    });
    const res = await app.fetch(
      new Request(`https://test.local/hosted/client-1/demo/${path}`),
      createEnv(media),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe(contentType);
    expect(res.headers.get("Referrer-Policy")).toBe("no-referrer");
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    const csp = res.headers.get("Content-Security-Policy") ?? "";
    if (
      contentType.startsWith("application/xml") ||
      contentType.startsWith("text/xml")
    ) {
      expect(csp).toContain("sandbox");
      expect(csp).not.toContain("allow-scripts");
    } else {
      expect(csp).toContain("sandbox allow-scripts allow-downloads");
    }
    expect(csp).toContain("form-action 'none'");
    expect(csp).not.toContain("allow-same-origin");
    expect(csp).not.toContain("https://unpkg.com");
  }
});

test("apps deploy rejects control characters in file contentType", async () => {
  const { response, media } = await deploy(
    await createSignedInDb(),
    accessTokenInfo(),
    {
      file: {
        path: "evil.xml",
        content: btoa("<x/>"),
        contentType: "application/xml\r\nX-Injected: 1",
      },
    },
  );
  expect(response.status).toBe(400);
  expect(media.keys()).toEqual([]);
});
