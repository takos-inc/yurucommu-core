import type { Database } from "../../../db/index.ts";
import { acceptsTakosumiIssuer } from "../../lib/takosumi-oidc-issuer.ts";
import { findOrCreateOAuthActor } from "../../routes/auth-helpers.ts";
import type { Env } from "../../types.ts";
import { createTestDb } from "./d1-semantics.ts";

export const ISSUER = "https://accounts.example.com";
export const CLIENT_ID = "takos-client";
/** The shape of a pairwise subject that Takosumi Accounts issues. */
export const SUBJECT = "tsub_4kY-1qZ_8sWb2mN7xT0cVd3fGh5jKl6P";

/** A database in which `subject` has signed in to this instance. */
export async function createSignedInDb(subject = SUBJECT): Promise<Database> {
  const { db } = await createTestDb();
  if (!(await acceptsTakosumiIssuer(db, ISSUER)))
    throw new Error("the fixture issuer was not accepted");
  const person = await findOrCreateOAuthActor(
    db,
    {
      APP_URL: "https://test.local",
      OIDC_OWNER_SUB: `takos:${subject}`,
    } as unknown as Env,
    "takos",
    { id: subject, name: "Operator", username: "operator" },
  );
  if (!person) throw new Error("the fixture person could not sign in");
  return db;
}

/**
 * The introspection response of Takosumi Accounts for an ordinary access
 * token. It names the client and the audience, and no issuer.
 */
export function accessTokenInfo(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    active: true,
    token_use: "oauth_access",
    client_id: CLIENT_ID,
    sub: SUBJECT,
    aud: CLIENT_ID,
    scope: "openid apps:deploy",
    exp: Math.floor(Date.now() / 1000) + 3600,
    ...overrides,
  };
}
