import { type SQL, sql } from "drizzle-orm";
import { actorCache, actors } from "../../db/index.ts";

/**
 * SQL predicate: the follower/following lists of `actorApId` are owner-only.
 *
 * A private (locked) account keeps the members of its lists to itself, even
 * from followers it has accepted. The local row is authoritative; a remote
 * account is locked when its cached document carries the literal boolean
 * `manuallyApprovesFollowers: true`. Unknown or malformed data stays public.
 *
 * Any surface that lists, or derives results from, another account's follow
 * edges must apply this. The owner exemption is the caller's responsibility.
 */
export function followListsOwnerOnlySql(actorApId: SQL): SQL {
  return sql`(
    EXISTS (
      SELECT 1 FROM ${actors}
      WHERE ${actors.apId} = ${actorApId} AND ${actors.isPrivate} = 1
    )
    OR (
      NOT EXISTS (SELECT 1 FROM ${actors} WHERE ${actors.apId} = ${actorApId})
      AND EXISTS (
        SELECT 1 FROM ${actorCache}
        WHERE ${actorCache.apId} = ${actorApId}
          AND CASE WHEN json_valid(${actorCache.rawJson})
            THEN json_type(${actorCache.rawJson}, '$.manuallyApprovesFollowers') = 'true'
            ELSE 0 END
      )
    )
  )`;
}
