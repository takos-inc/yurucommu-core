import { beforeAll, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { Hono } from "hono";

import type { Database } from "../../../db/index.ts";
import {
  activities,
  actorCache,
  actors,
  communities,
  communityMembers,
  deliveryQueue,
  follows,
  inbox as inboxTable,
  objectRecipients,
  objects,
} from "../../../db/index.ts";
import { generateKeyPair } from "../../lib/ap-signing.ts";
import { Bulkhead } from "../../lib/delivery/bulkhead.ts";
import {
  buildDeliverEndpointMessage,
  upsertDeliveryJob,
} from "../../lib/delivery/endpoint-jobs.ts";
import { persistDeliveryFanoutJob } from "../../lib/delivery/fanout-outbox.ts";
import { handleDeliveryQueueBatch } from "../../lib/delivery/queue-consumer.ts";
import { processDeliverEndpoint } from "../../lib/delivery/queue-delivery.ts";
import { buildResolveActorMessage } from "../../lib/delivery/resolution-outbox.ts";
import { computeDeliveryJobId } from "../../lib/delivery/transformers.ts";
import type { DeliveryQueueMessageV1 } from "../../lib/delivery/types.ts";
import { runYurucommuRetention } from "../../retention.ts";
import { handleGroupCreate } from "../../routes/activitypub/handlers/actor-inbox-handlers.ts";
import type {
  Activity,
  ActivityContext,
} from "../../routes/activitypub/inbox-types.ts";
import communitiesRoutes from "../../routes/communities/routes.ts";
import { registerMembershipRequestRoutes } from "../../routes/communities/membership-requests.ts";
import postsRoutes from "../../routes/posts/routes.ts";
import storiesRoutes from "../../routes/stories/routes.ts";
import { handleDeletePost } from "../../routes/takos-tools/posts.ts";
import type { Actor, Env, Variables } from "../../types.ts";
import { createTestDb } from "../helpers/d1-semantics.ts";

// Who may receive a post, a direct message or a group-chat message after it is
// edited or deleted, and after a community stops being public. Every test runs
// the real route and the real queue processors; only the last HTTP request is
// captured instead of sent.

const APP_URL = "https://yuru.test";
const PUBLIC = "https://www.w3.org/ns/activitystreams#Public";
const AUTHOR = `${APP_URL}/ap/users/author`;
const MEMBER = `${APP_URL}/ap/users/member`;
const GROUP = `${APP_URL}/ap/groups/room`;
const NOTE = `${APP_URL}/ap/objects/note`;
/** Follows the author (or the community), and is never addressed by name. */
const FOLLOWER = "https://follower.example/users/fan";
/** Addressed by name; follows nobody. */
const NAMED = "https://named.example/users/bob";
const SECRET = "edited private text";

let keys: { publicKeyPem: string; privateKeyPem: string };
beforeAll(async () => {
  keys = await generateKeyPair();
});

type Sent = { inbox: string; body: Record<string, any>; raw: string };

async function world(options: { visibility?: "public" | "private" } = {}) {
  const { db } = await createTestDb();
  for (const apId of [AUTHOR, MEMBER]) {
    await db.insert(actors).values({
      apId,
      type: "Person",
      preferredUsername: apId.split("/").pop()!,
      inbox: `${apId}/inbox`,
      outbox: `${apId}/outbox`,
      followersUrl: `${apId}/followers`,
      followingUrl: `${apId}/following`,
      ...keys,
      postCount: 1,
    });
  }
  await db.insert(communities).values({
    apId: GROUP,
    preferredUsername: "room",
    name: "room",
    inbox: `${GROUP}/inbox`,
    outbox: `${GROUP}/outbox`,
    followersUrl: `${GROUP}/followers`,
    visibility: options.visibility ?? "public",
    postPolicy: "members",
    ...keys,
    createdBy: AUTHOR,
    memberCount: 2,
  });
  await db.insert(communityMembers).values([
    { communityApId: GROUP, actorApId: AUTHOR, role: "owner" },
    { communityApId: GROUP, actorApId: MEMBER, role: "member" },
  ]);
  for (const apId of [FOLLOWER, NAMED]) await cacheActor(db, apId);

  const queued: DeliveryQueueMessageV1[] = [];
  const queue = {
    async send(body: DeliveryQueueMessageV1) {
      queued.push(body);
    },
    async sendBatch(messages: Array<{ body: DeliveryQueueMessageV1 }>) {
      queued.push(...messages.map((message) => message.body));
    },
  };
  const env = {
    APP_URL,
    DB_INSTANCE: db,
    DELIVERY_QUEUE: queue,
    DELIVERY_DLQ: { async send() {}, async sendBatch() {} },
  } as unknown as Env;

  let signedIn = AUTHOR;
  const app = new Hono<{ Bindings: Env; Variables: Variables }>();
  app.use("*", async (c, next) => {
    c.set("db", db);
    c.set("actor", { ap_id: signedIn, role: "owner" } as unknown as Actor);
    await next();
  });
  app.route("/api/posts", postsRoutes);
  app.route("/api/stories", storiesRoutes);
  app.route("/api/communities", communitiesRoutes);
  const requests = new Hono<{ Bindings: Env; Variables: Variables }>();
  registerMembershipRequestRoutes(requests);
  app.route("/api/communities", requests);

  const call = (method: string, path: string, body?: unknown) =>
    Promise.resolve(
      app.fetch(
        new Request(`${APP_URL}${path}`, {
          method,
          ...(body === undefined
            ? {}
            : {
                headers: { "content-type": "application/json" },
                body: JSON.stringify(body),
              }),
        }),
        env,
      ),
    );

  /** Run every queued message to the end and return the HTTP deliveries. */
  const drain = async (): Promise<Sent[]> => {
    const sent: Sent[] = [];
    for (let turn = 0; queued.length > 0; turn++) {
      if (turn > 1_000) throw new Error("The delivery queue did not drain");
      // Endpoint jobs first: every other batch ends with an outbox sweep that
      // wakes the endpoint jobs that are still pending.
      const next = queued.findIndex((body) => body.type === "deliver_endpoint");
      const body = queued.splice(Math.max(0, next), 1)[0]!;
      const message = {
        id: String(turn),
        timestamp: new Date(),
        body,
        attempts: 1,
        ack() {},
        retry() {},
      };
      if (body.type === "deliver_endpoint") {
        await processDeliverEndpoint(
          db,
          env,
          body,
          message,
          new Bulkhead(10, 5),
          async (inbox, init) => {
            const raw = String(init?.body);
            sent.push({ inbox, raw, body: JSON.parse(raw) });
            return new Response(null, { status: 202 });
          },
        );
      } else {
        await handleDeliveryQueueBatch(
          {
            messages: [message],
            queue: "delivery",
            ackAll() {},
            retryAll() {},
          } as never,
          env,
        );
      }
    }
    return sent;
  };

  return {
    db,
    env,
    queued,
    call,
    drain,
    signInAs: (apId: string) => {
      signedIn = apId;
    },
  };
}

type World = Awaited<ReturnType<typeof world>>;

async function cacheActor(
  db: Database,
  apId: string,
  sharedInbox: string | null = null,
) {
  await db.insert(actorCache).values({
    apId,
    preferredUsername: apId.split("/").pop()!,
    inbox: `${apId}/inbox`,
    sharedInbox,
    rawJson: JSON.stringify({ id: apId, type: "Person" }),
    lastFetchedAt: new Date().toISOString(),
  });
}

async function follow(
  db: Database,
  followerApId: string,
  followingApId: string,
  status = "accepted",
) {
  const slug = `${followerApId.split("/").pop()}-${followingApId.split("/").pop()}`;
  const ledgerId = `${APP_URL}/ap/activities/inbound-${slug}`;
  const wireId = `${new URL(followerApId).origin}/activities/follow-${slug}`;
  await db.insert(activities).values({
    apId: ledgerId,
    type: "Follow",
    actorApId: followerApId,
    objectApId: followingApId,
    rawJson: JSON.stringify({
      id: wireId,
      type: "Follow",
      actor: followerApId,
      object: followingApId,
    }),
    direction: "inbound",
  });
  await db.insert(follows).values({
    followerApId,
    followingApId,
    status,
    activityApId: ledgerId,
    acceptedAt: status === "accepted" ? new Date().toISOString() : null,
  });
  return wireId;
}

async function note(
  db: Database,
  values: Partial<typeof objects.$inferInsert> = {},
) {
  await db.insert(objects).values({
    apId: NOTE,
    type: "Note",
    attributedTo: AUTHOR,
    content: "original",
    visibility: "public",
    published: "2026-01-01T00:00:00.000Z",
    isLocal: 1,
    ...values,
  });
}

/** A group-chat message exactly as the community chat route stores it. */
async function chat(db: Database) {
  await note(db, {
    visibility: "unlisted",
    toJson: JSON.stringify([GROUP]),
    audienceJson: JSON.stringify([GROUP]),
  });
  await db.insert(objectRecipients).values({
    objectApId: NOTE,
    recipientApId: GROUP,
    type: "audience",
  });
}

const communityPost = (cc: string[] = []) => ({
  communityApId: GROUP,
  toJson: JSON.stringify([GROUP, `${GROUP}/followers`]),
  ccJson: JSON.stringify([PUBLIC, ...cc]),
  audienceJson: JSON.stringify([GROUP]),
});

/** An outbound activity that an earlier version had already stored. */
async function storedActivity(
  db: Database,
  type: "Create" | "Update" | "Delete",
  addressing: Record<string, string[]>,
) {
  const apId = `${APP_URL}/ap/activities/stored-${type.toLowerCase()}`;
  await db.insert(activities).values({
    apId,
    type,
    actorApId: AUTHOR,
    objectApId: NOTE,
    rawJson: JSON.stringify({
      id: apId,
      type,
      actor: AUTHOR,
      ...addressing,
      object: { id: NOTE, type: "Note", content: SECRET, ...addressing },
    }),
    direction: "outbound",
  });
  return apId;
}

const inboxes = (sent: Sent[]) => sent.map((delivery) => delivery.inbox).sort();
const noteUrl = `/api/posts/${encodeURIComponent(NOTE)}`;
const edit = (w: World) => w.call("PATCH", noteUrl, { content: SECRET });
const makePrivate = (w: World) =>
  w.call("PATCH", "/api/communities/room/settings", { visibility: "private" });
const edges = (db: Database) =>
  db.select().from(follows).where(eq(follows.followingApId, GROUP)).all();

// ---------------------------------------------------------------------------
// Direct posts and direct messages
// ---------------------------------------------------------------------------

for (const [label, values] of [
  ["a direct post", { toJson: "[]", ccJson: JSON.stringify([NAMED]) }],
  ["a direct message", { toJson: JSON.stringify([NAMED]), ccJson: "[]" }],
  [
    "a direct post in a community",
    { toJson: "[]", ccJson: JSON.stringify([NAMED]), communityApId: GROUP },
  ],
] as const) {
  test(`editing ${label} reaches only the addressed recipients`, async () => {
    const w = await world();
    await follow(w.db, FOLLOWER, AUTHOR);
    await follow(w.db, FOLLOWER, GROUP);
    await note(w.db, { visibility: "direct", ...values });

    expect((await edit(w)).status).toBe(200);
    const sent = await w.drain();

    expect(inboxes(sent)).toEqual([`${NAMED}/inbox`]);
    expect(sent[0]!.body).toMatchObject({
      type: "Update",
      object: { id: NOTE, content: SECRET },
    });
    expect(await w.db.select().from(inboxTable).all()).toEqual([]);
  });
}

test("editing a direct post that names nobody sends nothing", async () => {
  const w = await world();
  await follow(w.db, FOLLOWER, AUTHOR);
  await note(w.db, { visibility: "direct" });
  expect((await edit(w)).status).toBe(200);
  expect(await w.drain()).toEqual([]);
});

test("a stored follower fan-out of a direct edit is not sent to followers", async () => {
  const w = await world();
  await follow(w.db, FOLLOWER, AUTHOR);
  await note(w.db, { visibility: "direct", ccJson: JSON.stringify([NAMED]) });
  const activityId = await storedActivity(w.db, "Update", {
    to: [],
    cc: [NAMED],
  });
  const intent = { kind: "followers", activityId, targetApId: AUTHOR } as const;
  await persistDeliveryFanoutJob(w.db, intent);
  w.queued.push({
    version: 1,
    type: "fanout_followers",
    activityId,
    followeeApId: AUTHOR,
    scheduledAt: new Date().toISOString(),
  });
  expect(await w.drain()).toEqual([]);
});

test("a stored resolution of a direct edit is sent only to an addressed actor", async () => {
  const w = await world();
  await note(w.db, { visibility: "direct", ccJson: JSON.stringify([NAMED]) });
  const activityId = await storedActivity(w.db, "Update", {
    to: [],
    cc: [NAMED],
  });
  w.queued.push(
    buildResolveActorMessage(activityId, FOLLOWER),
    buildResolveActorMessage(activityId, NAMED),
  );
  expect(inboxes(await w.drain())).toEqual([`${NAMED}/inbox`]);
});

test("a stored endpoint job of a direct edit needs an addressed recipient", async () => {
  const w = await world();
  await note(w.db, { visibility: "direct", ccJson: JSON.stringify([NAMED]) });
  const activityId = await storedActivity(w.db, "Update", {
    to: [],
    cc: [NAMED],
  });
  const jobs: Array<[string, string[]]> = [
    ["https://follower.example/inbox", [FOLLOWER]],
    ["https://named.example/inbox", ["https://named.example/users/a", NAMED]],
  ];
  for (const [endpoint, recipients] of jobs) {
    const jobId = await computeDeliveryJobId(activityId, endpoint);
    await upsertDeliveryJob(w.db, jobId, activityId, endpoint, recipients);
    w.queued.push(buildDeliverEndpointMessage(jobId));
  }
  // Jobs from before recipients were recorded.
  for (const endpoint of [`${FOLLOWER}/inbox`, `${NAMED}/inbox`]) {
    const id = await computeDeliveryJobId(activityId, endpoint);
    await w.db.insert(deliveryQueue).values({
      id,
      inboxUrl: endpoint,
      activityApId: activityId,
      nextAttemptAt: new Date(0).toISOString(),
      status: "pending",
    });
    w.queued.push(buildDeliverEndpointMessage(id));
  }

  expect(inboxes(await w.drain())).toEqual([
    "https://named.example/inbox",
    `${NAMED}/inbox`,
  ]);
  const failed = await w.db
    .select({ inboxUrl: deliveryQueue.inboxUrl, error: deliveryQueue.error })
    .from(deliveryQueue)
    .where(eq(deliveryQueue.status, "failed"))
    .all();
  expect(failed.map((row) => row.inboxUrl).sort()).toEqual([
    "https://follower.example/inbox",
    `${FOLLOWER}/inbox`,
  ]);
  expect(new Set(failed.map((row) => row.error))).toEqual(
    new Set(["recipient_not_in_audience"]),
  );
});

test("deleting a direct reply does not tell a parent author who was not addressed", async () => {
  const w = await world();
  const parent = "https://follower.example/objects/parent";
  await note(w.db, { apId: parent, attributedTo: FOLLOWER, isLocal: 0 });
  await note(w.db, {
    visibility: "direct",
    inReplyTo: parent,
    ccJson: JSON.stringify([NAMED]),
  });
  expect((await w.call("DELETE", noteUrl)).status).toBe(200);
  expect(inboxes(await w.drain())).toEqual([`${NAMED}/inbox`]);
});

// ---------------------------------------------------------------------------
// Ordinary posts keep their reach
// ---------------------------------------------------------------------------

test("editing and deleting a public post reach followers and addressed actors", async () => {
  const w = await world();
  await follow(w.db, FOLLOWER, AUTHOR);
  await note(w.db, {
    toJson: JSON.stringify([PUBLIC]),
    ccJson: JSON.stringify([`${AUTHOR}/followers`, NAMED]),
  });
  expect((await edit(w)).status).toBe(200);
  expect(inboxes(await w.drain())).toEqual([
    `${FOLLOWER}/inbox`,
    `${NAMED}/inbox`,
  ]);
  expect((await w.call("DELETE", noteUrl)).status).toBe(200);
  const sent = await w.drain();
  expect(inboxes(sent)).toEqual([`${FOLLOWER}/inbox`, `${NAMED}/inbox`]);
  expect(sent.every((delivery) => delivery.body.type === "Delete")).toBe(true);
});

test("a stored Delete without addressing still reaches followers", async () => {
  const w = await world();
  await follow(w.db, FOLLOWER, AUTHOR);
  await note(w.db);
  expect((await w.call("DELETE", noteUrl)).status).toBe(200);
  expect(inboxes(await w.drain())).toEqual([`${FOLLOWER}/inbox`]);
});

test("a post of a public community keeps its remote followers", async () => {
  const w = await world();
  await follow(w.db, FOLLOWER, GROUP);
  await note(w.db, communityPost());
  expect((await edit(w)).status).toBe(200);
  expect(inboxes(await w.drain())).toEqual([`${FOLLOWER}/inbox`]);
  expect((await w.call("DELETE", noteUrl)).status).toBe(200);
  expect(inboxes(await w.drain())).toEqual([`${FOLLOWER}/inbox`]);
});

// ---------------------------------------------------------------------------
// Group chat
// ---------------------------------------------------------------------------

for (const visibility of ["public", "private"] as const) {
  test(`the post routes do not change the chat of a ${visibility} community`, async () => {
    const w = await world({ visibility });
    await follow(w.db, FOLLOWER, AUTHOR);
    await chat(w.db);

    expect((await edit(w)).status).toBe(404);
    expect((await w.call("DELETE", noteUrl)).status).toBe(404);
    const tool = await handleDeletePost(
      {
        env: w.env,
        get: (key: string) => (key === "db" ? w.db : undefined),
        json: (body: unknown, status = 200) => Response.json(body, { status }),
      } as never,
      { post_id: NOTE },
      { ap_id: AUTHOR },
    );
    expect(tool.status).toBe(404);

    expect(await w.db.select().from(objects).get()).toMatchObject({
      apId: NOTE,
      content: "original",
    });
    expect(await w.drain()).toEqual([]);
    expect(await w.db.select().from(activities).all()).toHaveLength(1);
  });
}

for (const type of ["Update", "Delete"] as const) {
  test(`a stored ${type} of a chat message is not sent to followers`, async () => {
    const w = await world();
    await follow(w.db, FOLLOWER, AUTHOR);
    if (type === "Update") await chat(w.db);
    const activityId = await storedActivity(w.db, type, {
      to: [GROUP],
      cc: [],
      ...(type === "Update" ? { audience: [GROUP] } : {}),
    });
    w.queued.push({
      version: 1,
      type: "fanout_followers",
      activityId,
      followeeApId: AUTHOR,
      scheduledAt: new Date().toISOString(),
    });
    expect(await w.drain()).toEqual([]);
  });
}

test("a former member cannot edit a post of a private community", async () => {
  const w = await world({ visibility: "private" });
  await note(w.db, { ...communityPost(), attributedTo: MEMBER });
  w.signInAs(MEMBER);
  expect((await edit(w)).status).toBe(200);
  await w.db
    .delete(communityMembers)
    .where(eq(communityMembers.actorApId, MEMBER));
  expect((await edit(w)).status).toBe(404);
  // Removing the former member's own words stays possible.
  expect((await w.call("DELETE", noteUrl)).status).toBe(200);
});

// ---------------------------------------------------------------------------
// A community that becomes private
// ---------------------------------------------------------------------------

test("making a community private ends every remote follow and keeps local members", async () => {
  const w = await world();
  const wireId = await follow(w.db, FOLLOWER, GROUP);
  const pendingWireId = await follow(w.db, NAMED, GROUP, "pending");
  await follow(w.db, MEMBER, GROUP);

  expect((await makePrivate(w)).status).toBe(200);
  expect((await edges(w.db)).map((row) => row.followerApId)).toEqual([MEMBER]);
  expect(await w.db.select().from(communityMembers).all()).toHaveLength(2);

  const sent = await w.drain();
  expect(inboxes(sent)).toEqual([`${FOLLOWER}/inbox`, `${NAMED}/inbox`]);
  for (const [inbox, object] of [
    [`${FOLLOWER}/inbox`, wireId],
    [`${NAMED}/inbox`, pendingWireId],
  ]) {
    expect(
      sent.find((delivery) => delivery.inbox === inbox)!.body,
    ).toMatchObject({ type: "Reject", actor: GROUP, object });
  }

  // The same request again has nothing left to end.
  expect((await makePrivate(w)).status).toBe(200);
  expect(await w.drain()).toEqual([]);
});

test("a large remote following is ended in bounded statements", async () => {
  const w = await world();
  for (let i = 0; i < 130; i++) {
    const apId = `https://many.example/users/u${String(i).padStart(3, "0")}`;
    await cacheActor(w.db, apId, "https://many.example/inbox");
    await follow(w.db, apId, GROUP);
  }
  expect((await makePrivate(w)).status).toBe(200);
  expect(await edges(w.db)).toEqual([]);
  const sent = await w.drain();
  expect(sent).toHaveLength(130);
  expect(new Set(sent.map((delivery) => delivery.body.object)).size).toBe(130);
});

test("a new post of a private community reaches local members only", async () => {
  const w = await world({ visibility: "private" });
  // Left behind by a version that did not end remote follows.
  await follow(w.db, FOLLOWER, GROUP);
  const response = await w.call("POST", "/api/posts", {
    content: "members only",
    community_ap_id: GROUP,
  });
  expect(response.status).toBe(200);
  expect(await w.drain()).toEqual([]);
  expect(
    (await w.db.select().from(inboxTable).all()).map((row) => row.actorApId),
  ).toEqual([MEMBER]);
});

test("deliveries queued while the community was public stop when it becomes private", async () => {
  const w = await world();
  await follow(w.db, FOLLOWER, GROUP);
  const response = await w.call("POST", "/api/posts", {
    content: "written before the change",
    community_ap_id: GROUP,
  });
  expect(response.status).toBe(200);
  const create = await w.db
    .select()
    .from(activities)
    .where(eq(activities.type, "Create"))
    .get();
  const announce = await w.db
    .select()
    .from(activities)
    .where(eq(activities.type, "Announce"))
    .get();
  // One wakeup for each stage that can be in flight at the change.
  const endpoint = `${FOLLOWER}/inbox`;
  const jobId = await computeDeliveryJobId(announce!.apId, endpoint);
  await upsertDeliveryJob(w.db, jobId, announce!.apId, endpoint, [FOLLOWER]);
  w.queued.push(
    buildDeliverEndpointMessage(jobId),
    buildResolveActorMessage(announce!.apId, FOLLOWER),
    {
      version: 1,
      type: "fanout_community",
      activityId: create!.apId,
      communityApId: GROUP,
      announceActivityId: announce!.apId,
      stage: "remote_followers",
      scheduledAt: new Date().toISOString(),
    },
  );
  await w.db
    .update(communities)
    .set({ visibility: "private" })
    .where(eq(communities.apId, GROUP));
  expect(await w.drain()).toEqual([]);
});

test("an addressed non-member of a private community gets its Delete but not its edit", async () => {
  const w = await world({ visibility: "private" });
  await follow(w.db, FOLLOWER, GROUP);
  await note(w.db, communityPost([NAMED]));
  // An edit is new private text, so an addressed non-member does not get it;
  // a Delete only withdraws a copy that the addressed actor may hold.
  expect((await edit(w)).status).toBe(200);
  expect(await w.drain()).toEqual([]);
  expect((await w.call("DELETE", noteUrl)).status).toBe(200);
  expect(inboxes(await w.drain())).toEqual([`${NAMED}/inbox`]);
});

test("a recorded remote member of a private community gets its edits and Deletes", async () => {
  const w = await world({ visibility: "private" });
  // community_members refers to actors, so an older database needs both rows.
  await w.db.insert(actors).values({
    apId: FOLLOWER,
    type: "Person",
    preferredUsername: "fan",
    inbox: `${FOLLOWER}/inbox`,
    outbox: `${FOLLOWER}/outbox`,
    followersUrl: `${FOLLOWER}/followers`,
    followingUrl: `${FOLLOWER}/following`,
    publicKeyPem: "",
    privateKeyPem: "",
  });
  await w.db
    .insert(communityMembers)
    .values({ communityApId: GROUP, actorApId: FOLLOWER, role: "member" });
  await note(w.db, communityPost());
  expect((await edit(w)).status).toBe(200);
  expect(inboxes(await w.drain())).toEqual([`${FOLLOWER}/inbox`]);
  expect((await w.call("DELETE", noteUrl)).status).toBe(200);
  expect(inboxes(await w.drain())).toEqual([`${FOLLOWER}/inbox`]);
});

test("deleting a Story of a private community reaches nobody outside it", async () => {
  for (const remove of ["posts", "stories"] as const) {
    const w = await world({ visibility: "private" });
    await follow(w.db, FOLLOWER, GROUP);
    await follow(w.db, FOLLOWER, AUTHOR);
    await note(w.db, { type: "Story", communityApId: GROUP });
    const response =
      remove === "posts"
        ? await w.call("DELETE", noteUrl)
        : await w.call("POST", "/api/stories/delete", { ap_id: NOTE });
    expect(response.status).toBe(200);
    expect(await w.drain()).toEqual([]);
  }
});

test("a retained remote follow gives no write access to a private community", async () => {
  const w = await world();
  await follow(w.db, FOLLOWER, GROUP);
  const write = (n: number) =>
    handleGroupCreate(
      {
        get: (key: string) => (key === "db" ? w.db : undefined),
        env: { APP_URL, DB_INSTANCE: w.db },
      } as unknown as ActivityContext,
      {
        type: "Create",
        actor: FOLLOWER,
        object: {
          type: "Note",
          id: `https://follower.example/notes/${n}`,
          content: "hello",
          room: `${APP_URL}/ap/rooms/room`,
        },
      } as unknown as Activity,
      { apId: `${APP_URL}/ap/actor` } as never,
      FOLLOWER,
      APP_URL,
    );
  await write(1);
  expect(await w.db.select().from(objects).all()).toHaveLength(1);
  await w.db
    .update(communities)
    .set({ visibility: "private" })
    .where(eq(communities.apId, GROUP));
  await write(2);
  expect(await w.db.select().from(objects).all()).toHaveLength(1);
});

test("a remote join request is not accepted into a private community", async () => {
  const w = await world({ visibility: "private" });
  await follow(w.db, FOLLOWER, GROUP, "pending");
  const response = await w.call(
    "POST",
    "/api/communities/room/requests/accept",
    { actor_ap_id: FOLLOWER },
  );
  expect(response.status).toBe(409);
  expect((await edges(w.db)).map((row) => row.status)).toEqual(["pending"]);
});

test("scheduled retention ends the remote follows that an earlier version kept", async () => {
  const w = await world({ visibility: "private" });
  const wireId = await follow(w.db, FOLLOWER, GROUP);
  await follow(w.db, MEMBER, GROUP);
  // Yurumeet's scheduled Worker calls retention without APP_URL.
  await runYurucommuRetention({ ...w.env, APP_URL: undefined } as never);
  expect((await edges(w.db)).map((row) => row.followerApId)).toEqual([MEMBER]);
  const sent = await w.drain();
  expect(inboxes(sent)).toEqual([`${FOLLOWER}/inbox`]);
  expect(sent[0]!.body).toMatchObject({
    type: "Reject",
    actor: GROUP,
    object: wireId,
  });
});

// ---------------------------------------------------------------------------
// The Story deletion route
// ---------------------------------------------------------------------------

test("the Story deletion route deletes only Stories", async () => {
  const w = await world();
  await follow(w.db, FOLLOWER, AUTHOR);
  await note(w.db, { visibility: "direct", ccJson: JSON.stringify([NAMED]) });
  const response = await w.call("POST", "/api/stories/delete", { ap_id: NOTE });
  expect(response.status).toBe(404);
  expect(await w.db.select().from(objects).all()).toHaveLength(1);
  expect(await w.drain()).toEqual([]);
});
