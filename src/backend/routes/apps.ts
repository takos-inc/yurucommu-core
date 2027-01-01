import { Hono } from "hono";
import { ASSET_RESPONSE_MIME_TYPES } from "../lib/asset-response-mime.ts";
import type { Env, Variables } from "../types.ts";
import { isSafeSubject, requireBearerAuth } from "../middleware/bearer-auth.ts";
import { rateLimit, RateLimitConfigs } from "../middleware/rate-limit.ts";

type AppEnv = { Bindings: Env; Variables: Variables };

const MAX_FILES = 1000;

const MIME_TYPES: Record<string, string> = {
  ...ASSET_RESPONSE_MIME_TYPES,
  ".mjs": "application/javascript; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".xml": "application/xml",
  ".map": "application/json; charset=utf-8",
};

const HOSTED_APP_DOCUMENT_CSP = [
  "sandbox allow-scripts allow-downloads",
  "default-src 'self' data: blob:",
  "script-src 'self' 'unsafe-inline' blob:",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https:",
  "media-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");

const SANDBOXED_CONTENT_TYPES = new Set([
  "text/html",
  "application/xhtml+xml",
  "image/svg+xml",
]);

const XML_DOCUMENT_CSP = [
  "sandbox",
  "default-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "object-src 'none'",
  "frame-ancestors 'none'",
].join("; ");

function inferContentType(path: string): string {
  const ext = path.slice(path.lastIndexOf(".")).toLowerCase();
  return MIME_TYPES[ext] ?? "application/octet-stream";
}

function normalizeContentType(contentType: string): string {
  return contentType.split(";")[0].trim().toLowerCase();
}

function isValidHeaderValue(value: string): boolean {
  return value.length > 0 && value.length <= 256 && !/[\r\n\0]/.test(value);
}

function applyHostedSecurityHeaders(
  headers: Headers,
  contentType: string,
): void {
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("X-Frame-Options", "DENY");
  headers.set("Referrer-Policy", "no-referrer");
  headers.set("Cross-Origin-Opener-Policy", "same-origin");
  headers.set("Cross-Origin-Embedder-Policy", "credentialless");
  headers.set(
    "Permissions-Policy",
    [
      "camera=()",
      "microphone=()",
      "geolocation=()",
      "payment=()",
      "usb=()",
      "serial=()",
      "display-capture=()",
    ].join(", "),
  );

  const normalized = normalizeContentType(contentType);
  const xmlDocument =
    normalized === "text/xml" ||
    normalized === "application/xml" ||
    (normalized.endsWith("+xml") && !SANDBOXED_CONTENT_TYPES.has(normalized));
  // Every hosted response is sandboxed, including unknown or user supplied
  // content types. XML documents receive the stricter no-script policy.
  headers.set(
    "Content-Security-Policy",
    xmlDocument ? XML_DOCUMENT_CSP : HOSTED_APP_DOCUMENT_CSP,
  );
}

function createHostedHeaders(
  contentType: string,
  cacheControl: string,
  etag?: string,
): Headers {
  const headers = new Headers();
  headers.set("Content-Type", contentType);
  headers.set("Cache-Control", cacheControl);
  if (etag) {
    headers.set("ETag", etag);
  }
  applyHostedSecurityHeaders(headers, contentType);
  return headers;
}

/**
 * The one place that turns a subject and an app name into a storage prefix.
 * The same string, below the origin, is the app's public path.
 */
function hostedAppPrefix(subject: string, appName: string): string | null {
  return isSafeSubject(subject) && /^[a-zA-Z0-9_-]{1,64}$/.test(appName)
    ? `hosted/${subject}/${appName}/`
    : null;
}

// Deploy API (mounted at /api/apps)

export const appsApiRoutes = new Hono<AppEnv>();

appsApiRoutes.use("/:name/deploy", rateLimit(RateLimitConfigs.mediaUpload));

appsApiRoutes.post(
  "/:name/deploy",
  requireBearerAuth("apps:deploy"),
  async (c) => {
    const appName = c.req.param("name");
    const token = c.get("oauthToken")!;

    // The token's subject is already safe, so only the app name can be refused:
    // alphanumeric, hyphens, underscores only
    const appPrefix = hostedAppPrefix(token.sub, appName);
    if (!appPrefix) {
      return c.json(
        {
          error: "invalid_request",
          error_description: "Invalid app name",
        },
        400,
      );
    }

    let body: { files?: unknown };
    try {
      body = await c.req.json();
    } catch {
      return c.json(
        {
          error: "invalid_request",
          error_description: "Invalid JSON body",
        },
        400,
      );
    }

    if (!Array.isArray(body.files)) {
      return c.json(
        {
          error: "invalid_request",
          error_description: "files must be an array",
        },
        400,
      );
    }

    if (body.files.length > MAX_FILES) {
      return c.json(
        {
          error: "invalid_request",
          error_description: `Too many files (max ${MAX_FILES})`,
        },
        400,
      );
    }

    const files = body.files as Array<{
      path?: unknown;
      content?: unknown;
      contentType?: unknown;
    }>;

    const results: Array<{ path: string; status: string }> = [];

    for (const file of files) {
      if (typeof file.path !== "string" || typeof file.content !== "string") {
        return c.json(
          {
            error: "invalid_request",
            error_description:
              "Each file must have path (string) and content (base64 string)",
          },
          400,
        );
      }

      // Normalize path: strip leading slashes, reject traversal
      const normalizedPath = file.path.replace(/^\/+/, "");
      if (
        !normalizedPath ||
        normalizedPath.includes("..") ||
        normalizedPath.startsWith("/")
      ) {
        return c.json(
          {
            error: "invalid_request",
            error_description: `Invalid file path: ${file.path}`,
          },
          400,
        );
      }

      let contentBytes: ArrayBuffer;
      try {
        const binaryStr = atob(file.content);
        const bytes = new Uint8Array(binaryStr.length);
        for (let i = 0; i < binaryStr.length; i++) {
          bytes[i] = binaryStr.charCodeAt(i);
        }
        contentBytes = bytes.buffer;
      } catch {
        return c.json(
          {
            error: "invalid_request",
            error_description: `Invalid base64 content for file: ${file.path}`,
          },
          400,
        );
      }

      let contentType: string;
      if (file.contentType !== undefined) {
        if (
          typeof file.contentType !== "string" ||
          !isValidHeaderValue(file.contentType.trim())
        ) {
          return c.json(
            {
              error: "invalid_request",
              error_description: `Invalid contentType for file: ${file.path}`,
            },
            400,
          );
        }
        contentType = file.contentType.trim();
      } else {
        contentType = inferContentType(normalizedPath);
      }

      const media = c.env.MEDIA;
      if (!media) {
        return c.json({ error: "object_storage_unavailable" }, 503);
      }
      const r2Key = `${appPrefix}${normalizedPath}`;
      await media.put(r2Key, contentBytes, {
        contentType,
      });

      results.push({ path: normalizedPath, status: "uploaded" });
    }

    const appUrl = c.env.APP_URL ?? `https://${new URL(c.req.url).host}`;
    const deployedUrl = `${appUrl}/${appPrefix}`;

    return c.json({ url: deployedUrl, files: results.length });
  },
);

// Serve routes (mounted at /hosted)

export const appsServeRoutes = new Hono<AppEnv>();

appsServeRoutes.get("/:clientId/:appName/*", async (c) => {
  const appPrefix = hostedAppPrefix(
    c.req.param("clientId"),
    c.req.param("appName"),
  );
  if (!appPrefix) return c.json({ error: "not_found" }, 404);

  // Extract the wildcard path after /:clientId/:appName/
  const url = new URL(c.req.url);
  const prefix = `/${appPrefix}`;
  let filePath = url.pathname.startsWith(prefix)
    ? url.pathname.slice(prefix.length)
    : "";

  if (!filePath || filePath === "/") {
    filePath = "index.html";
  }

  // Security: reject path traversal
  if (filePath.includes("..")) {
    return c.json({ error: "forbidden" }, 403);
  }

  const r2Key = `${appPrefix}${filePath}`;

  const media = c.env.MEDIA;
  if (!media) {
    return c.json({ error: "object_storage_unavailable" }, 503);
  }

  const object = await media.get(r2Key);
  if (object) {
    const contentType = object.contentType ?? inferContentType(filePath);
    const headers = createHostedHeaders(
      contentType,
      filePath.includes("/assets/")
        ? "public, max-age=31536000, immutable"
        : "public, max-age=3600",
      // The quoted entity-tag, never the port's verbatim `etag`: that one is a
      // bare hex digest on the portable lane and is not a valid `ETag` field
      // value (RFC 9110 §8.8.3).
      object.httpEtag,
    );
    return new Response(object.body, { headers });
  }

  // SPA fallback: serve index.html for paths without a file extension
  if (!filePath.includes(".")) {
    const indexKey = `${appPrefix}index.html`;
    const indexObject = await media.get(indexKey);
    if (indexObject) {
      const headers = createHostedHeaders(
        "text/html; charset=utf-8",
        "no-cache",
        indexObject.httpEtag,
      );
      return new Response(indexObject.body, { headers });
    }
  }

  return c.json({ error: "not_found" }, 404);
});

// Redirect /hosted/:clientId/:appName → /hosted/:clientId/:appName/
appsServeRoutes.get("/:clientId/:appName", async (c) => {
  const appPrefix = hostedAppPrefix(
    c.req.param("clientId"),
    c.req.param("appName"),
  );
  if (!appPrefix) return c.json({ error: "not_found" }, 404);
  return c.redirect(`/${appPrefix}`, 301);
});
