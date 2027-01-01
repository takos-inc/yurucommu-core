/**
 * Who may receive an outbound activity.
 *
 * The post routes use this decision to choose recipients, and every queue
 * stage uses it again before the activity is signed. The last check is the one
 * that counts: it also covers a job that an earlier version stored, and a
 * community that became private after its jobs were stored.
 */
import { and, eq, inArray, or, sql } from "drizzle-orm";
import {
  activities,
  actorCache,
  communities,
  communityMembers,
  objects,
  type Database,
} from "../../../db/index.ts";
import { safeJsonParse } from "../ap-ids.ts";
import {
  communityApIdsFor,
  MEMBERSHIP_REQUIRED_VISIBILITIES,
  type CommunityGateObject,
} from "../community-visibility.ts";

const PUBLIC_COLLECTION = "https://www.w3.org/ns/activitystreams#Public";
const FOLLOWERS_SUFFIX = "/followers";

/** Activities that carry or withdraw a post or a message. */
const CONTENT_ACTIVITY_TYPES: ReadonlySet<string> = new Set([
  "Create",
  "Update",
  "Delete",
  "Announce",
]);

/** Visibilities whose reach is a fan-out. Any other value is addressed only. */
const FANOUT_VISIBILITIES: ReadonlySet<string> = new Set([
  "public",
  "unlisted",
  "followers",
]);

/**
 * `null` when the recipients chosen by the fan-out are correct. Otherwise only
 * the named actors and the members of the listed communities may receive it.
 */
export type DeliveryAudience = {
  readonly named: readonly string[];
  readonly memberOf: readonly string[];
} | null;

export type AudienceActivity = {
  readonly type: string;
  readonly actorApId: string;
  readonly objectApId: string | null;
  /** The activity as it is sent. Its `to` and `cc` name the recipients. */
  readonly wire: unknown;
  /** The stored object, or `null` after it was deleted. */
  readonly object:
    (CommunityGateObject & { readonly visibility: string }) | null;
};

function addresses(wire: unknown, field: "to" | "cc"): string[] {
  const value =
    wire && typeof wire === "object"
      ? (wire as Record<string, unknown>)[field]
      : undefined;
  return (Array.isArray(value) ? value : [value]).filter(
    (entry): entry is string => typeof entry === "string",
  );
}

export async function resolveDeliveryAudience(
  db: Database,
  activity: AudienceActivity,
): Promise<DeliveryAudience> {
  // A Follow, Accept, Like or Flag goes to one chosen actor, and a profile
  // change or an account removal is about the sender itself.
  if (
    !CONTENT_ACTIVITY_TYPES.has(activity.type) ||
    activity.objectApId === activity.actorApId
  ) {
    return null;
  }

  const { object, wire } = activity;
  const addressed = [...addresses(wire, "to"), ...addresses(wire, "cc")];
  const collections = addressed.filter((id) => id.endsWith(FOLLOWERS_SUFFIX));
  const broadcast =
    addressed.length === 0 || // posts stored before addressing was recorded
    addressed.includes(PUBLIC_COLLECTION) ||
    collections.length > 0;
  if (!broadcast || (object && !FANOUT_VISIBILITIES.has(object.visibility))) {
    return { named: addressed, memberOf: [] };
  }

  const communityApIds = object
    ? communityApIdsFor(object)
    : collections.map((id) => id.slice(0, -FOLLOWERS_SUFFIX.length));
  if (communityApIds.length === 0) return null;
  const membersOnly = await db
    .select({ apId: communities.apId })
    .from(communities)
    .where(
      and(
        sql`${communities.apId} IN (SELECT value FROM json_each(${JSON.stringify(communityApIds)}))`,
        inArray(communities.visibility, [...MEMBERSHIP_REQUIRED_VISIBILITIES]),
      ),
    );
  if (membersOnly.length === 0) return null;
  return {
    // A Delete only withdraws a copy that a named actor may hold.
    named: activity.type === "Delete" ? addressed : [],
    memberOf: membersOnly.map((row) => row.apId),
  };
}

/** Keep only the recipients that the audience allows, in their given order. */
export async function filterDeliveryAudience(
  db: Database,
  audience: DeliveryAudience,
  recipientApIds: readonly string[],
): Promise<string[]> {
  if (audience === null || recipientApIds.length === 0) {
    return [...recipientApIds];
  }
  const allowed = new Set(audience.named);
  if (audience.memberOf.length > 0) {
    const members = await db
      .select({ actorApId: communityMembers.actorApId })
      .from(communityMembers)
      .where(
        and(
          sql`${communityMembers.communityApId} IN (SELECT value FROM json_each(${JSON.stringify(audience.memberOf)}))`,
          sql`${communityMembers.actorApId} IN (SELECT value FROM json_each(${JSON.stringify(recipientApIds)}))`,
        ),
      );
    for (const member of members) allowed.add(member.actorApId);
  }
  return recipientApIds.filter((apId) => allowed.has(apId));
}

/**
 * True when a known actor of the endpoint is in the audience. Only for a job
 * from before recipients were recorded, which cannot show whom it is for.
 */
export async function endpointHasDeliveryAudience(
  db: Database,
  audience: DeliveryAudience,
  endpoint: string,
): Promise<boolean> {
  if (audience === null) return true;
  const row = await db
    .select({ apId: actorCache.apId })
    .from(actorCache)
    .where(
      and(
        or(
          eq(actorCache.sharedInbox, endpoint),
          eq(actorCache.inbox, endpoint),
        ),
        sql`${actorCache.apId} IN (
          SELECT value FROM json_each(${JSON.stringify(audience.named)})
          UNION ALL
          SELECT ${communityMembers.actorApId} FROM ${communityMembers}
          WHERE ${communityMembers.communityApId} IN (
            SELECT value FROM json_each(${JSON.stringify(audience.memberOf)})))`,
      ),
    )
    .limit(1)
    .get();
  return Boolean(row);
}

/** Load a stored activity together with the decision on its recipients. */
export async function loadDeliveryActivity(db: Database, activityApId: string) {
  const row = await db
    .select({
      type: activities.type,
      actorApId: activities.actorApId,
      objectApId: activities.objectApId,
      rawJson: activities.rawJson,
      visibility: objects.visibility,
      communityApId: objects.communityApId,
      audienceJson: objects.audienceJson,
    })
    .from(activities)
    .leftJoin(objects, eq(objects.apId, activities.objectApId))
    .where(eq(activities.apId, activityApId))
    .get();
  if (!row) return null;
  return {
    type: row.type,
    actorApId: row.actorApId,
    rawJson: row.rawJson,
    audience: await resolveDeliveryAudience(db, {
      type: row.type,
      actorApId: row.actorApId,
      objectApId: row.objectApId,
      wire: safeJsonParse<unknown>(row.rawJson, null),
      object:
        row.visibility === null
          ? null
          : {
              visibility: row.visibility,
              communityApId: row.communityApId,
              audienceJson: row.audienceJson,
            },
    }),
  };
}
