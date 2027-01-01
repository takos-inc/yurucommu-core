import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import {
  activities,
  communities,
  follows,
  insertMany,
  runBatch,
  type D1Statement,
  type Database,
} from "../../db/index.ts";
import type { Env } from "../types.ts";
import { activityApId, generateId, isLocal } from "./ap-ids.ts";
import { filterBlockedActorApIdsStrict } from "./blocklist.ts";
import { MEMBERSHIP_REQUIRED_VISIBILITIES } from "./community-visibility.ts";
import {
  prepareDeliveryResolutionJobs,
  publishDeliveryResolutionJobs,
} from "./delivery/resolution-outbox.ts";
import { logger } from "./logger.ts";
import { peerFollowActivityId } from "./remote-activity-id.ts";

const log = logger.child({ component: "community.follows" });

const GROUP_PATH = "/ap/groups/";
const PAGE_SIZE = 50;
const MAX_PAGES = 10;

/**
 * End the remote follows, accepted or pending, of communities that are private.
 *
 * Only a public community is served as a Group, so an account on another server
 * can take part in it only while it is public. When it becomes private, each
 * remote follower gets a Reject of its own Follow, signed by the Group: the
 * same answer as for a removed remote member. The remote server then shows
 * the follow as ended, and can ask again if the community is opened later.
 *
 * One call is bounded. A larger following, an interrupted call and a community
 * that an earlier version made private are finished by the scheduled call. The
 * delivery audience already excludes these followers in the meantime. The
 * scheduled call can run without APP_URL, so the Group's own id gives the base
 * URL.
 */
export async function endRemoteFollowsOfPrivateCommunities(
  env: Env,
  db: Database = env.DB_INSTANCE,
  communityApId?: string,
): Promise<number> {
  let ended = 0;
  for (let page = 0; page < MAX_PAGES; page++) {
    const rows = await db
      .select({
        followerApId: follows.followerApId,
        groupApId: follows.followingApId,
        followActivityApId: follows.activityApId,
        rawJson: activities.rawJson,
      })
      .from(communities)
      .innerJoin(follows, eq(follows.followingApId, communities.apId))
      .leftJoin(activities, eq(activities.apId, follows.activityApId))
      .where(
        and(
          inArray(communities.visibility, [
            ...MEMBERSHIP_REQUIRED_VISIBILITIES,
          ]),
          isNull(communities.deletedAt),
          communityApId ? eq(communities.apId, communityApId) : undefined,
          sql`substr(${follows.followerApId}, 1, instr(${communities.apId}, ${GROUP_PATH}))
            <> substr(${communities.apId}, 1, instr(${communities.apId}, ${GROUP_PATH}))`,
        ),
      )
      .orderBy(asc(follows.followingApId), asc(follows.followerApId))
      .limit(PAGE_SIZE);
    const baseUrlOf = (groupApId: string) =>
      groupApId.slice(0, groupApId.indexOf(GROUP_PATH));
    const remote = rows.filter(
      (row) => !isLocal(row.followerApId, baseUrlOf(row.groupApId)),
    );
    if (remote.length === 0) break;

    const blocked = await filterBlockedActorApIdsStrict(db, [
      ...new Set(remote.map((row) => row.followerApId)),
    ]);
    const published = new Date().toISOString();
    // A follow without a stored activity has no id that the peer would know.
    const rejects = remote.flatMap((row) => {
      if (!row.followActivityApId || blocked.has(row.followerApId)) return [];
      const id = activityApId(baseUrlOf(row.groupApId), generateId());
      const object = peerFollowActivityId(
        row.followerApId,
        row.followActivityApId,
        row.rawJson,
      );
      return [
        {
          recipientActorApId: row.followerApId,
          activity: {
            apId: id,
            type: "Reject",
            actorApId: row.groupApId,
            objectApId: object,
            rawJson: JSON.stringify({
              "@context": "https://www.w3.org/ns/activitystreams",
              id,
              type: "Reject",
              actor: row.groupApId,
              object,
              published,
            }),
            direction: "outbound",
          },
        },
      ];
    });
    const resolutions = await prepareDeliveryResolutionJobs(
      db,
      rejects.map(({ activity, recipientActorApId }) => ({
        activityId: activity.apId,
        recipientActorApId,
      })),
    );
    const edges = JSON.stringify(
      remote.map((row) => [row.followerApId, row.groupApId]),
    );
    // The end of the follow and the promise to report it commit together.
    await runBatch(db, [
      db.delete(follows).where(
        sql`(${follows.followerApId}, ${follows.followingApId}) IN (
            SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]')
            FROM json_each(${edges}))`,
      ) as D1Statement,
      ...insertMany(
        db,
        activities,
        rejects.map(({ activity }) => activity),
      ),
      ...resolutions.statements,
    ]);
    ended += remote.length;
    try {
      await publishDeliveryResolutionJobs(
        db,
        env.DELIVERY_QUEUE && env.DELIVERY_DLQ ? env.DELIVERY_QUEUE : undefined,
        resolutions.rows.map((row) => row.id),
      );
    } catch (error) {
      log.error("Failed to publish the end of remote community follows", {
        event: "community.follows.delivery_wakeup_failed",
        error,
      });
    }
    if (rows.length < PAGE_SIZE) break;
  }
  return ended;
}
