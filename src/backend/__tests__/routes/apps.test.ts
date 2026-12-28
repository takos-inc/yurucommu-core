import { expect, test } from "bun:test";

import { stub } from "#test/mock";
import { createYurucommuBackendApp } from "../../index.ts";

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

test("apps deploy accepts cookie-less bearer requests without Origin", async () => {
  const app = createYurucommuBackendApp();
  const media = new MemoryR2Bucket();
  const fetchStub = stub(globalThis, "fetch", () =>
    Promise.resolve(
      new Response(
        JSON.stringify({
          active: true,
          scope: "apps:deploy",
          sub: "client-1",
          client_id: "takos-client",
        }),
        { headers: { "Content-Type": "application/json" } },
      ),
    ),
  );

  try {
    const res = await app.fetch(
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
            },
          ],
        }),
      }),
      createEnv(media),
    );

    expect(res.status).toEqual(200);
    expect(await res.json()).toEqual({
      url: "https://test.local/hosted/client-1/demo/",
      files: 1,
    });
    expect(await media.get("hosted/client-1/demo/index.html")).toBeTruthy();
  } finally {
    fetchStub.restore();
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
  const app = createYurucommuBackendApp();
  const media = new MemoryR2Bucket();
  const fetchStub = stub(globalThis, "fetch", () =>
    Promise.resolve(
      new Response(
        JSON.stringify({
          active: true,
          scope: "apps:deploy",
          sub: "client-1",
          client_id: "takos-client",
        }),
        { headers: { "Content-Type": "application/json" } },
      ),
    ),
  );
  try {
    const res = await app.fetch(
      new Request("https://test.local/api/apps/demo/deploy", {
        method: "POST",
        headers: {
          Authorization: "Bearer service-token",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          files: [
            {
              path: "evil.xml",
              content: btoa("<x/>"),
              contentType: "application/xml\r\nX-Injected: 1",
            },
          ],
        }),
      }),
      createEnv(media),
    );
    expect(res.status).toBe(400);
  } finally {
    fetchStub.restore();
  }
});
