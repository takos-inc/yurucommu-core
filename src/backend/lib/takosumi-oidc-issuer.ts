import { eq, sql } from "drizzle-orm";
import { takosumiOidcIssuer, type Database } from "../../db/index.ts";

/**
 * The instance supports one Takosumi issuer. Only use an issuer already
 * authenticated by verifyOidcIdToken. This guard runs before looking up
 * the subject or changing any actor, profile or session.
 *
 * Existing, unscoped Takosumi actors require their original deployment
 * evidence. A successful login against today's provider cannot supply it.
 */
export async function acceptsTakosumiIssuer(
  db: Database,
  verifiedIssuer: string,
): Promise<boolean> {
  // Use the ID token verifier's exact trailing-slash convention.
  const issuer = verifiedIssuer.replace(/\/+$/, "");
  if (
    !issuer ||
    issuer.length > 2048 ||
    /[\s\u0000-\u001f\u007f]/u.test(issuer)
  )
    return false;
  const current = () =>
    db
      .select({ issuer: takosumiOidcIssuer.issuer })
      .from(takosumiOidcIssuer)
      .where(eq(takosumiOidcIssuer.slot, 1))
      .get();
  const bound = await current();
  if (bound) return bound.issuer === issuer;

  // Test for prior identities and claim the single row in the same SQL
  // statement. The range on actors.takos_user_id uses the existing index.
  // A concurrent winner is authoritative, even after a lost response.
  await db
    .insert(takosumiOidcIssuer)
    .select(
      sql`SELECT 1, ${issuer} WHERE NOT EXISTS (
      SELECT 1 FROM actors
      WHERE takos_user_id >= 'takos:' AND takos_user_id < 'takos;'
      LIMIT 1
    )`,
    )
    .onConflictDoNothing({ target: takosumiOidcIssuer.slot });
  return (await current())?.issuer === issuer;
}
