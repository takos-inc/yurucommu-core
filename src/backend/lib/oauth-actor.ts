import { eq } from "drizzle-orm";
import { actors, type Database } from "../../db/index.ts";

/**
 * Namespace EVERY provider's subject by its provider id (`takos:<sub>`,
 * `google:<id>`, `x:<id>`). Previously the `takos` subject was stored verbatim
 * — the only un-namespaced source — so a trusted-but-misconfigured/compromised
 * issuer that emitted sub="password:owner" or "local:tako" would resolve the
 * get-or-create (keyed solely on takosUserId) to the reserved, higher-privileged
 * password-owner / local sub-account row instead of provisioning a fresh actor,
 * bypassing the owner-pin guard (which only runs on the CREATE path). Prefixing
 * it confines the takos subject space so it can never overlap the reserved
 * password:/local:/google:/x: keys. (Migration 0016 prefixes existing rows.)
 */
export function oauthUserId(providerId: string, subject: string): string {
  return `${providerId}:${subject}`;
}

/** The provider's subject in a stored id, or null if it is not that provider's. */
export function oauthSubject(
  providerId: string,
  userId: string | null,
): string | null {
  const namespace = oauthUserId(providerId, "");
  return userId?.startsWith(namespace) ? userId.slice(namespace.length) : null;
}

/** The account that signs in to this instance as a provider's subject. */
export function findOAuthActor(
  db: Database,
  providerId: string,
  subject: string,
): Promise<typeof actors.$inferSelect | undefined> {
  return db
    .select()
    .from(actors)
    .where(eq(actors.takosUserId, oauthUserId(providerId, subject)))
    .get();
}
