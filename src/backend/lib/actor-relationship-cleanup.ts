import { and, eq, exists, gt, inArray, or, sql, type SQL } from "drizzle-orm";
import {
  activities,
  actors,
  communities,
  communityInvites,
  communityJoinRequests,
  communityMembers,
  follows,
  inbox,
  notificationPushJobs,
  objectRecipients,
  objects,
  type D1Statement,
  type Database,
} from "../../db/index.ts";
import { activityDeleteCascadeStatements } from "./activity-delete-cascade.ts";
import { generateId } from "./ap-ids.ts";

/**
 * Drop every follow edge that names `apId` and give the counterparties their
 * counts back. Only ACCEPTED edges ever incremented a counter; gt(...,0) guards
 * underflow. The updates read the edges, so they must precede the delete, and
 * all three belong in one atomic batch: a retry then sees either the original
 * edges and counts or neither, never a half-applied decrement.
 */
export function severAllFollowStatements(
  db: Database,
  apId: string,
  guard?: SQL,
): [D1Statement, D1Statement, D1Statement] {
  return [
    db
      .update(actors)
      .set({ followerCount: sql`${actors.followerCount} - 1` })
      .where(
        and(
          inArray(
            actors.apId,
            db
              .select({ id: follows.followingApId })
              .from(follows)
              .where(
                and(
                  eq(follows.followerApId, apId),
                  eq(follows.status, "accepted"),
                ),
              ),
          ),
          gt(actors.followerCount, 0),
          guard,
        ),
      ) as D1Statement,
    db
      .update(actors)
      .set({ followingCount: sql`${actors.followingCount} - 1` })
      .where(
        and(
          inArray(
            actors.apId,
            db
              .select({ id: follows.followerApId })
              .from(follows)
              .where(
                and(
                  eq(follows.followingApId, apId),
                  eq(follows.status, "accepted"),
                ),
              ),
          ),
          gt(actors.followingCount, 0),
          guard,
        ),
      ) as D1Statement,
    db
      .delete(follows)
      .where(
        and(
          or(eq(follows.followerApId, apId), eq(follows.followingApId, apId)),
          guard,
        ),
      ) as D1Statement,
  ];
}

/**
 * Retained objects name their readers in `to_json` / `cc_json`, and the read
 * gate honours those names. They belong to other authors, so they stay, but
 * the id in them means the account it was written to. Give that account its own
 * id, derived from the freed one and never registrable (a fragment is not part
 * of any local actor id), so the author keeps a separate thread with it.
 *
 * instr() rather than LIKE: D1 rejects a pattern as long as an actor id. The
 * needle is the complete JSON string, so a longer handle cannot match.
 */
function renameFormerRecipientStatement(
  db: Database,
  apId: string,
  guard?: SQL,
): D1Statement {
  const named = JSON.stringify(apId);
  const former = JSON.stringify(`${apId}#former-${generateId()}`);
  return db
    .update(objects)
    .set({
      toJson: sql`replace(${objects.toJson}, ${named}, ${former})`,
      ccJson: sql`replace(${objects.ccJson}, ${named}, ${former})`,
    })
    .where(
      and(
        sql`(instr(${objects.toJson}, ${named}) > 0 OR instr(${objects.ccJson}, ${named}) > 0)`,
        guard,
      ),
    ) as D1Statement;
}

/** Drop a membership that outlived its account, and its place in the count. */
function leaveAllCommunitiesStatements(
  db: Database,
  apId: string,
  guard?: SQL,
): [D1Statement, D1Statement] {
  const own = eq(communityMembers.actorApId, apId);
  return [
    db
      .update(communities)
      .set({ memberCount: sql`${communities.memberCount} - 1` })
      .where(
        and(
          inArray(
            communities.apId,
            db
              .select({ id: communityMembers.communityApId })
              .from(communityMembers)
              .where(own),
          ),
          gt(communities.memberCount, 0),
          guard,
        ),
      ) as D1Statement,
    db.delete(communityMembers).where(and(own, guard)) as D1Statement,
  ];
}

/**
 * Registration owns nothing but its own row. An AP id is derived from the
 * handle, so a freed handle reuses the id of the deleted account, and any row
 * still keyed by it (written while the account was deleted, or by a request
 * that raced the deletion) would hand the new account the old one's followers,
 * mail, memberships, invitations or queued activities. Teardown cannot catch those: it ran
 * before they existed. The reaper cannot either: it removes only the row and
 * its Delete. So registration clears them in the batch that claims the id.
 *
 * Other accounts' blocks and mutes of the id are their own decisions; they
 * grant nothing to anybody and are left alone.
 *
 * With `claimedPublicKeyPem` the statements may follow an INSERT that can match
 * no row: they then apply only if that insert really claimed the id.
 */
export function unregisteredActorRowDeleteStatements(
  db: Database,
  apId: string,
  claimedPublicKeyPem?: string,
): [D1Statement, ...D1Statement[]] {
  const guard =
    claimedPublicKeyPem === undefined
      ? undefined
      : exists(
          db
            .select({ one: sql`1` })
            .from(sql`${actors} AS claimed_actor`)
            .where(
              sql`claimed_actor.ap_id = ${apId} AND claimed_actor.public_key_pem = ${claimedPublicKeyPem}`,
            ),
        );
  return [
    ...severAllFollowStatements(db, apId, guard),
    ...leaveAllCommunitiesStatements(db, apId, guard),
    renameFormerRecipientStatement(db, apId, guard),
    db
      .delete(notificationPushJobs)
      .where(and(eq(notificationPushJobs.actorApId, apId), guard)),
    db.delete(inbox).where(and(eq(inbox.actorApId, apId), guard)),
    db
      .delete(objectRecipients)
      .where(and(eq(objectRecipients.recipientApId, apId), guard)),
    db
      .delete(communityInvites)
      .where(and(eq(communityInvites.invitedApId, apId), guard)),
    db
      .delete(communityJoinRequests)
      .where(and(eq(communityJoinRequests.actorApId, apId), guard)),
    ...activityDeleteCascadeStatements(db, eq(activities.actorApId, apId), {
      guard,
    }),
  ] as [D1Statement, ...D1Statement[]];
}
