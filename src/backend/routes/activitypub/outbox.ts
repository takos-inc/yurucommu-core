import { Hono } from "hono";
import type { Context } from "hono";
import type { Env, Variables } from "../../types.ts";
import type { Database } from "../../../db/index.ts";
import { and, count, desc, eq, inArray, lt, or, sql } from "drizzle-orm";
import { communityMembers, follows } from "../../../db/index.ts";
import { activityJson } from "../../lib/ap-response.ts";
import { actorApId, communityApId, parseLimit } from "../../lib/ap-ids.ts";
import { liveLocalActorById } from "../../lib/live-local-actor.ts";
import { getInstanceActor, loadFederatedCommunity } from "./query-helpers.ts";
import { readActivityPubObject } from "./object-read.ts";
import {
  fetchPublicOutbox,
  outboxPageNextCursor,
  parseOrderedItems,
} from "./outbox-activity-page.ts";
import {
  decodeCursor,
  encodeCursor,
  type Cursor,
} from "./collection-cursor.ts";
import { operatorActorNotBlockedSql } from "../../lib/blocklist.ts";

type HonoContext = Context<{ Bindings: Env; Variables: Variables }>;

const ap = new Hono<{ Bindings: Env; Variables: Variables }>();

// ---------------------------------------------------------------------------
// Pagination helpers
// ---------------------------------------------------------------------------
//
// We use opaque base64-encoded cursors of the form `${createdAt}\0${id}`
// so that pagination is stable under inserts/deletes (offset-based pagination
// silently skips/duplicates rows when items are added or removed mid-walk)
// and so that clients cannot enumerate by guessing offsets. `limit` is hard
// capped at 100 to keep per-request work bounded.

const MAX_PAGE_LIMIT = 100;
const DEFAULT_PAGE_LIMIT = 20;
const DEFAULT_FOLLOWS_PAGE_LIMIT = 50;

/** Build a dereferenceable page IRI from the collection URL + page + cursor. */
function pageUrl(
  collectionUrl: string,
  page: string,
  cursor: string | null,
): string {
  const params = new URLSearchParams();
  params.set("page", page);
  if (cursor) params.set("cursor", cursor);
  return `${collectionUrl}?${params.toString()}`;
}

/** Read the raw (still-encoded) cursor query param off the inbound request. */
function readRequestCursorParam(c: HonoContext): string | null {
  const raw = c.req.query("cursor");
  return typeof raw === "string" && raw.length > 0 ? raw : null;
}

/**
 * Build the OrderedCollection / OrderedCollectionPage response. When `page`
 * is absent we return the collection envelope with a `first` URL using a
 * fresh (unset) cursor; pages are advanced via the opaque `cursor` query
 * parameter rather than numeric offsets.
 */
function orderedCollectionResponse(
  c: HonoContext,
  collectionUrl: string,
  page: string | undefined,
  totalItems: number,
  orderedItems: unknown[],
  nextCursor: string | null,
): Response {
  if (page) {
    // Each page's `id` MUST be the unique IRI that returns exactly this page
    // (incl. the cursor that produced it); a hardcoded `?page=1` would make
    // every page share one non-unique, non-dereferenceable id. Derive it from
    // the actual request (page + cursor) so `id` round-trips to this page.
    const pageId = pageUrl(collectionUrl, page, readRequestCursorParam(c));
    const next = nextCursor
      ? pageUrl(collectionUrl, page, nextCursor)
      : undefined;
    return activityJson(c, {
      "@context": "https://www.w3.org/ns/activitystreams",
      id: pageId,
      type: "OrderedCollectionPage",
      partOf: collectionUrl,
      orderedItems,
      ...(next ? { next } : {}),
    });
  }

  return activityJson(c, {
    "@context": "https://www.w3.org/ns/activitystreams",
    id: collectionUrl,
    type: "OrderedCollection",
    totalItems,
    first: `${collectionUrl}?page=1`,
  });
}

function redactedCollectionResponse(
  c: HonoContext,
  collectionUrl: string,
  page: string | undefined,
): Response {
  if (page) {
    return activityJson(c, {
      "@context": "https://www.w3.org/ns/activitystreams",
      id: `${collectionUrl}?page=1`,
      type: "OrderedCollectionPage",
      partOf: collectionUrl,
      orderedItems: [],
    });
  }

  return activityJson(c, {
    "@context": "https://www.w3.org/ns/activitystreams",
    id: collectionUrl,
    type: "OrderedCollection",
  });
}

function canViewPrivateCollection(c: HonoContext, actorApId: string): boolean {
  const viewer = c.get("actor");
  return viewer?.ap_id === actorApId;
}

function resolveLimit(c: HonoContext): number {
  return parseLimit(c.req.query("limit"), DEFAULT_PAGE_LIMIT, MAX_PAGE_LIMIT);
}

function resolveFollowsLimit(c: HonoContext): number {
  return parseLimit(
    c.req.query("limit"),
    DEFAULT_FOLLOWS_PAGE_LIMIT,
    MAX_PAGE_LIMIT,
  );
}

function readCursor(c: HonoContext): Cursor | null {
  return decodeCursor(c.req.query("cursor"));
}

// Slice a `limit + 1` probe result into the visible page + the boundary row to
// encode as `next` (null when there is no further page). Centralizes the
// off-by-one fix for the follows-collection handlers so a full final page does
// not emit a `next` cursor pointing at an empty terminal page.
function sliceProbe<T>(
  scanned: T[],
  limit: number,
): { rows: T[]; last: T | null } {
  const hasMore = scanned.length > limit;
  const rows = hasMore ? scanned.slice(0, limit) : scanned;
  return { rows, last: hasMore ? rows[rows.length - 1] : null };
}

async function readAcceptedFollowPage(
  db: Database,
  actorApId: string,
  direction: "followers" | "following",
  cursor: Cursor | null,
  limit: number,
) {
  const [anchor, counterpart] =
    direction === "followers"
      ? [follows.followingApId, follows.followerApId]
      : [follows.followerApId, follows.followingApId];
  const baseWhere = and(
    eq(anchor, actorApId),
    eq(follows.status, "accepted"),
    operatorActorNotBlockedSql(sql`${counterpart}`),
  );
  // Use the counterpart as a tie-breaker and fall back to createdAt for older rows.
  const orderKey = sql`COALESCE(${follows.acceptedAt}, ${follows.createdAt})`;
  const cursorPredicate = cursor
    ? or(
        lt(orderKey, cursor.createdAt),
        and(eq(orderKey, cursor.createdAt), lt(counterpart, cursor.id)),
      )
    : undefined;
  const whereClause = cursorPredicate
    ? and(baseWhere, cursorPredicate)
    : baseWhere;

  const [scanned, totalCount] = await Promise.all([
    db
      .select({
        counterpartApId: counterpart,
        acceptedAt: follows.acceptedAt,
        createdAt: follows.createdAt,
      })
      .from(follows)
      .where(whereClause)
      .orderBy(desc(orderKey), desc(counterpart))
      .limit(limit + 1),
    db.select({ count: count() }).from(follows).where(baseWhere).get(),
  ]);

  return { ...sliceProbe(scanned, limit), totalCount };
}

function followPageCursor(
  last: Awaited<ReturnType<typeof readAcceptedFollowPage>>["last"],
): string | null {
  return last
    ? encodeCursor({
        createdAt: last.acceptedAt ?? last.createdAt,
        id: last.counterpartApId,
      })
    : null;
}

// ---------------------------------------------------------------------------
// Instance actor collections
// ---------------------------------------------------------------------------

ap.get("/ap/actor/outbox", async (c) => {
  const db = c.get("db");
  const instActor = await getInstanceActor(c);
  const page = c.req.query("page");
  const cursor = readCursor(c);
  const limit = resolveLimit(c);

  const { rows, total, hasMore } = await fetchPublicOutbox({
    db,
    actorApId: instActor.apId,
    kind: "actor",
    cursor,
    limit,
  });

  const nextCursor = outboxPageNextCursor(rows, hasMore);

  return orderedCollectionResponse(
    c,
    `${instActor.apId}/outbox`,
    page,
    total,
    parseOrderedItems(rows),
    nextCursor,
  );
});

ap.get("/ap/actor/followers", async (c) => {
  const db = c.get("db");
  const instActor = await getInstanceActor(c);
  const page = c.req.query("page");
  const cursor = readCursor(c);
  const limit = resolveFollowsLimit(c);

  const { rows, last, totalCount } = await readAcceptedFollowPage(
    db,
    instActor.apId,
    "followers",
    cursor,
    limit,
  );
  const nextCursor = followPageCursor(last);

  return orderedCollectionResponse(
    c,
    `${instActor.apId}/followers`,
    page,
    totalCount?.count ?? 0,
    rows.map((row) => row.counterpartApId),
    nextCursor,
  );
});

ap.get("/ap/actor/following", async (c) => {
  const instActor = await getInstanceActor(c);
  const followingUrl = `${instActor.apId}/following`;

  return activityJson(c, {
    "@context": "https://www.w3.org/ns/activitystreams",
    id: followingUrl,
    type: "OrderedCollection",
    totalItems: 0,
    first: `${followingUrl}?page=1`,
  });
});

// ---------------------------------------------------------------------------
// User collections
// ---------------------------------------------------------------------------

ap.get("/ap/users/:username/outbox", async (c) => {
  const db = c.get("db");
  const username = c.req.param("username");
  const apId = actorApId(c.env.APP_URL, username);

  const actor = await db.query.actors.findFirst({
    where: liveLocalActorById(apId),
    columns: { apId: true, isPrivate: true },
  });
  if (!actor) return c.json({ error: "Actor not found" }, 404);

  const page = c.req.query("page");
  if (actor.isPrivate && !canViewPrivateCollection(c, actor.apId)) {
    return redactedCollectionResponse(c, `${apId}/outbox`, page);
  }

  const cursor = readCursor(c);
  const limit = resolveLimit(c);

  const { rows, total, hasMore } = await fetchPublicOutbox({
    db,
    actorApId: apId,
    kind: "actor",
    cursor,
    limit,
  });

  const nextCursor = outboxPageNextCursor(rows, hasMore);

  return orderedCollectionResponse(
    c,
    `${apId}/outbox`,
    page,
    total,
    parseOrderedItems(rows),
    nextCursor,
  );
});

ap.get("/ap/users/:username/followers", async (c) => {
  const db = c.get("db");
  const username = c.req.param("username");
  const apId = actorApId(c.env.APP_URL, username);

  const actor = await db.query.actors.findFirst({
    where: liveLocalActorById(apId),
    columns: { apId: true, isPrivate: true },
  });
  if (!actor) return c.json({ error: "Actor not found" }, 404);

  const page = c.req.query("page");
  if (actor.isPrivate && !canViewPrivateCollection(c, actor.apId)) {
    return redactedCollectionResponse(c, `${apId}/followers`, page);
  }

  const cursor = readCursor(c);
  const limit = resolveFollowsLimit(c);

  const { rows, last, totalCount } = await readAcceptedFollowPage(
    db,
    apId,
    "followers",
    cursor,
    limit,
  );
  const nextCursor = actor.isPrivate ? null : followPageCursor(last);

  return orderedCollectionResponse(
    c,
    `${apId}/followers`,
    page,
    totalCount?.count ?? 0,
    actor.isPrivate ? [] : rows.map((row) => row.counterpartApId),
    nextCursor,
  );
});

// ---------------------------------------------------------------------------
// Community (Group) collections — public communities only
// ---------------------------------------------------------------------------

ap.get("/ap/groups/:name/outbox", async (c) => {
  const db = c.get("db");
  const name = c.req.param("name");
  const community = await loadFederatedCommunity(
    db,
    communityApId(c.env.APP_URL.replace(/\/+$/, ""), name),
  );
  if (!community) return c.json({ error: "Community not found" }, 404);

  const page = c.req.query("page");
  const cursor = readCursor(c);
  const limit = resolveLimit(c);

  // The group's outbox carries the Announces IT authored (re-broadcasts of
  // member posts). The personal gate excludes community-addressed activities,
  // so use the community gate (Announce of a public Note) here.
  const { rows, total, hasMore } = await fetchPublicOutbox({
    db,
    actorApId: community.apId,
    kind: "community",
    cursor,
    limit,
  });

  const nextCursor = outboxPageNextCursor(rows, hasMore);

  return orderedCollectionResponse(
    c,
    community.outbox,
    page,
    total,
    parseOrderedItems(rows),
    nextCursor,
  );
});

ap.get("/ap/groups/:name/followers", async (c) => {
  const db = c.get("db");
  const name = c.req.param("name");
  const community = await loadFederatedCommunity(
    db,
    communityApId(c.env.APP_URL.replace(/\/+$/, ""), name),
  );
  if (!community) return c.json({ error: "Community not found" }, 404);

  const page = c.req.query("page");
  const cursor = readCursor(c);
  const limit = resolveFollowsLimit(c);

  const { rows, last, totalCount } = await readAcceptedFollowPage(
    db,
    community.apId,
    "followers",
    cursor,
    limit,
  );
  const nextCursor = followPageCursor(last);

  return orderedCollectionResponse(
    c,
    community.followersUrl,
    page,
    totalCount?.count ?? 0,
    rows.map((row) => row.counterpartApId),
    nextCursor,
  );
});

// The community's moderators (owner + moderators), served inline as an
// OrderedCollection — Lemmy/Mobilizon read `orderedItems` directly. Mod lists
// are tiny, so this is not paginated.
ap.get("/ap/groups/:name/moderators", async (c) => {
  const db = c.get("db");
  const name = c.req.param("name");
  const community = await loadFederatedCommunity(
    db,
    communityApId(c.env.APP_URL.replace(/\/+$/, ""), name),
  );
  if (!community) return c.json({ error: "Community not found" }, 404);

  const mods = await db
    .select({ actorApId: communityMembers.actorApId })
    .from(communityMembers)
    .where(
      and(
        eq(communityMembers.communityApId, community.apId),
        inArray(communityMembers.role, ["owner", "moderator"]),
      ),
    )
    .orderBy(communityMembers.joinedAt);

  return activityJson(c, {
    "@context": "https://www.w3.org/ns/activitystreams",
    id: `${community.apId}/moderators`,
    type: "OrderedCollection",
    totalItems: mods.length,
    orderedItems: mods.map((m) => m.actorApId),
  });
});

ap.get("/ap/users/:username/following", async (c) => {
  const db = c.get("db");
  const username = c.req.param("username");
  const apId = actorApId(c.env.APP_URL, username);

  const actor = await db.query.actors.findFirst({
    where: liveLocalActorById(apId),
    columns: { apId: true, isPrivate: true },
  });
  if (!actor) return c.json({ error: "Actor not found" }, 404);

  const page = c.req.query("page");
  if (actor.isPrivate && !canViewPrivateCollection(c, actor.apId)) {
    return redactedCollectionResponse(c, `${apId}/following`, page);
  }

  const cursor = readCursor(c);
  const limit = resolveFollowsLimit(c);

  const { rows, last, totalCount } = await readAcceptedFollowPage(
    db,
    apId,
    "following",
    cursor,
    limit,
  );
  const nextCursor = followPageCursor(last);

  return orderedCollectionResponse(
    c,
    `${apId}/following`,
    page,
    totalCount?.count ?? 0,
    rows.map((row) => row.counterpartApId),
    nextCursor,
  );
});

ap.get("/ap/objects/:id", readActivityPubObject);

export default ap;

// ---------------------------------------------------------------------------
// Internal exports for tests
// ---------------------------------------------------------------------------

/** @internal Test-only cursor encode/decode helpers. */
export const __outboxCursorInternals = {
  encodeCursor,
  decodeCursor,
  MAX_PAGE_LIMIT,
};
