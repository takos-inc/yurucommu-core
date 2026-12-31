import type { Context, Next } from "hono";

import type { Env, Variables } from "../types.ts";
import { logger } from "../lib/logger.ts";

const log = logger.child({ component: "middleware.csrf" });

const STATE_CHANGING_METHODS = new Set(["POST", "PUT", "DELETE", "PATCH"]);

function getOrigin(url: string | null): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return null;
  }
}

function isActivityPubInbox(path: string): boolean {
  return path.includes("/inbox") && path.includes("/ap/");
}

function isDevLocalhost(appUrl: string | undefined): boolean {
  return (
    !!appUrl && (appUrl.includes("localhost") || appUrl.includes("127.0.0.1"))
  );
}

/**
 * Build the set of allowed origins for CSRF Origin / Referer check.
 *
 * Sources (= union):
 * - `APP_URL` env (= 既存 production-equivalent origin)
 * - `CSRF_ALLOWED_ORIGINS` env (= comma-separated 追加 origin、 dev hostname
 *   を register するための env、 default 未設定で backward compat)
 *
 * 未正規化 / 空文字 / 構文不正な URL は skip。 trailing slash は正規化される
 * (= `getOrigin` が `protocol//host` 形式に戻すため)。
 */
function buildAllowedOrigins(env: {
  APP_URL?: string;
  CSRF_ALLOWED_ORIGINS?: string;
}): Set<string> {
  const origins = new Set<string>();
  const appOrigin = getOrigin(env.APP_URL ?? null);
  if (appOrigin) origins.add(appOrigin);

  const extra =
    env.CSRF_ALLOWED_ORIGINS?.split(",")
      .map((s) => s.trim())
      .filter(Boolean) ?? [];
  for (const raw of extra) {
    const normalized = getOrigin(raw);
    if (normalized) origins.add(normalized);
  }
  return origins;
}

function isBearerApiRequest(
  c: Context<{ Bindings: Env; Variables: Variables }>,
) {
  const auth = c.req.header("Authorization");
  if (!auth?.startsWith("Bearer ")) return false;

  // Browser session requests must still satisfy CSRF checks even if a script
  // adds an Authorization header. Server-to-server bearer calls should not
  // carry cookies.
  return !c.req.header("Cookie");
}

function isJsonContentType(contentType: string | undefined): boolean {
  if (!contentType) return false;
  const mediaType = contentType.split(";")[0]?.trim().toLowerCase();
  return mediaType === "application/json";
}

function isCookieLessNativeAuthRequest(
  c: Context<{ Bindings: Env; Variables: Variables }>,
) {
  if (
    c.req.header("Cookie") ||
    (c.req.path !== "/api/auth/mobile/login" &&
      c.req.path !== "/api/auth/mobile/oidc")
  ) {
    return false;
  }
  // Require strict application/json so browser simple/no-cors requests
  // (text/plain, form-urlencoded, multipart/form-data) cannot bypass CSRF.
  if (!isJsonContentType(c.req.header("Content-Type"))) {
    return false;
  }
  // Reject explicit cross-site fetch metadata and always validate browser
  // Origin/Referer headers when present; only headerless native clients skip
  // the missing-Origin check.
  if (c.req.header("Sec-Fetch-Site")?.trim().toLowerCase() === "cross-site") {
    return false;
  }
  if (c.req.header("Origin") || c.req.header("Referer")) {
    return false;
  }
  return true;
}

/**
 * The origin policy for requests that spend the browser's session cookie:
 * Origin (or Referer) must be APP_URL or a CSRF_ALLOWED_ORIGINS entry.
 * Returns the 403 to send, or null when the request may proceed.
 *
 * csrfProtection applies it to state-changing methods. A WebSocket upgrade is
 * a GET that CORS does not cover, so a route that lets the cookie authenticate
 * one must apply it itself.
 */
export function rejectDisallowedOrigin(
  c: Context<{ Bindings: Env; Variables: Variables }>,
): Response | null {
  const appUrl = c.env.APP_URL;
  const allowedOrigins = buildAllowedOrigins(c.env);

  const requestOrigin =
    c.req.header("Origin") || getOrigin(c.req.header("Referer") ?? null);
  if (!requestOrigin) {
    log.warn("CSRF check failed: missing origin", {
      event: "csrf.check.missing_origin",
      method: c.req.method,
      path: c.req.path,
    });
    return c.json(
      { error: "CSRF validation failed: missing Origin header" },
      403,
    );
  }

  if (!allowedOrigins.has(requestOrigin)) {
    const ro = (() => {
      try {
        return new URL(requestOrigin).hostname;
      } catch {
        return null;
      }
    })();
    if (
      isDevLocalhost(appUrl) &&
      ro &&
      (ro === "localhost" || ro === "127.0.0.1" || ro === "[::1]")
    ) {
      return null;
    }
    log.warn("CSRF check failed: origin mismatch", {
      event: "csrf.check.origin_mismatch",
      method: c.req.method,
      path: c.req.path,
      allowedOrigins: [...allowedOrigins],
      requestOrigin,
    });
    return c.json({ error: "CSRF validation failed" }, 403);
  }

  return null;
}

/**
 * CSRF protection middleware.
 * Validates Origin/Referer for state-changing requests as defense-in-depth
 * alongside SameSite=Lax cookies.
 */
export function csrfProtection() {
  return async (
    c: Context<{ Bindings: Env; Variables: Variables }>,
    next: Next,
  ) => {
    if (!STATE_CHANGING_METHODS.has(c.req.method.toUpperCase())) return next();
    if (isActivityPubInbox(c.req.path)) return next();
    if (isBearerApiRequest(c)) return next();
    if (isCookieLessNativeAuthRequest(c)) return next();

    return rejectDisallowedOrigin(c) ?? next();
  };
}
