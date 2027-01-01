import type { MiddlewareHandler } from "hono";
import type { Env, Variables } from "../types.ts";
import {
  getOidcClientCredentials,
  getOidcIssuerUrl,
  issuerEndpoint,
} from "../lib/oauth-providers.ts";
import { isOidcAudience, isSameOidcIssuer } from "../lib/oidc-id-token.ts";
import { isBoundTakosumiIssuer } from "../lib/takosumi-oidc-issuer.ts";
import { findOAuthActor } from "../lib/oauth-actor.ts";
import { assertActorNotReserved } from "../lib/account-deletion-admission.ts";
import { isRecord } from "../lib/parse-helpers.ts";

const INTROSPECTION_TIMEOUT_MS = 5_000;

/**
 * A subject becomes part of storage keys and URLs, so it must be one path
 * segment that needs no encoding. Takosumi Accounts issues `tsub_<base64url>`.
 */
export function isSafeSubject(subject: unknown): subject is string {
  return (
    typeof subject === "string" &&
    /^[A-Za-z0-9_-][A-Za-z0-9._~-]{0,254}$/.test(subject)
  );
}

/**
 * Whether the configured issuer describes an access token that it issued to
 * this instance's client. Takosumi Accounts always names the client and the
 * audience; a response without either one does not show whom the token is for.
 * It names no `iss` for an OAuth token, and RFC 7662 has no `token_use`, so
 * these two refuse a token only when they contradict: the issuer is the one
 * that was asked.
 */
function isAccessTokenForClient(
  info: Record<string, unknown>,
  issuer: string,
  clientId: string,
): boolean {
  return (
    info.active === true &&
    (info.token_use === undefined || info.token_use === "oauth_access") &&
    (info.iss === undefined || isSameOidcIssuer(info.iss, issuer)) &&
    info.client_id === clientId &&
    isOidcAudience(info.aud, clientId)
  );
}

/**
 * Authorize an access token of the sign-in service for one scope. The service
 * is shared, so an active token is not enough: the issuer must be the one that
 * this instance's people signed in with, the token must be for this instance's
 * client, and its subject must have an account here.
 */
export function requireBearerAuth(
  requiredScope: string,
): MiddlewareHandler<{ Bindings: Env; Variables: Variables }> {
  return async (c, next) => {
    const auth = c.req.header("Authorization");
    if (!auth?.startsWith("Bearer ")) {
      return c.json({ error: "unauthorized" }, 401);
    }
    const token = auth.slice(7);
    const issuer = getOidcIssuerUrl(c.env);
    const { clientId, clientSecret } = getOidcClientCredentials(c.env);
    if (!issuer || !clientId || !clientSecret) {
      return c.json(
        {
          error: "server_error",
          error_description: "Takosumi Accounts OIDC client not configured",
        },
        500,
      );
    }

    const db = c.get("db");
    if (!(await isBoundTakosumiIssuer(db, issuer))) {
      return c.json({ error: "oidc_issuer_unavailable" }, 403);
    }

    let res: Response;
    try {
      res = await fetch(issuerEndpoint(issuer, "/oauth/introspect"), {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          token,
          client_id: clientId,
          client_secret: clientSecret,
        }).toString(),
        signal: AbortSignal.timeout(INTROSPECTION_TIMEOUT_MS),
      });
    } catch {
      c.header("Retry-After", "5");
      return c.json(
        {
          error: "temporarily_unavailable",
          error_description: "Introspection request failed",
        },
        503,
      );
    }
    if (!res.ok) {
      return c.json(
        {
          error: "server_error",
          error_description: "Introspect failed",
        },
        500,
      );
    }

    const info: unknown = await res.json();
    if (
      !isRecord(info) ||
      !isAccessTokenForClient(info, issuer, clientId) ||
      !isSafeSubject(info.sub)
    ) {
      return c.json({ error: "invalid_token" }, 401);
    }
    const scope = typeof info.scope === "string" ? info.scope : "";
    if (!scope.split(" ").includes(requiredScope)) {
      return c.json({ error: "insufficient_scope" }, 403);
    }

    const person = await findOAuthActor(db, "takos", info.sub);
    if (!person || person.deletedAt !== null) {
      return c.json(
        {
          error: "forbidden",
          error_description: "The token's subject has no account here",
        },
        403,
      );
    }
    await assertActorNotReserved(db, person.apId);

    c.set("oauthToken", { sub: info.sub, scope, client_id: clientId });
    await next();
  };
}
