import { describe, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";

import {
  activities,
  actorCache,
  actors,
  communities,
  communityInvites,
  communityJoinRequests,
  communityMembers,
  deliveryQueue,
  follows,
  inbox,
  mediaUploads,
  objectRecipients,
  objects,
  reports,
  sessions,
  type Database,
} from "../../../db/index.ts";
import { createYurucommuBackendApp } from "../../public.ts";
import { generateKeyPair, signRequest } from "../../lib/ap-signing.ts";
import { hashSessionIdForEnv } from "../../lib/crypto.ts";
import { checkMediaAuthorization } from "../../lib/media-read-access.ts";
import { Bulkhead, upsertDeliveryJob } from "../../lib/delivery/queue.ts";
import { processDeliverEndpoint } from "../../lib/delivery/queue-delivery.ts";
import type { DeliveryQueueMessageV1 } from "../../lib/delivery/types.ts";
import { createActor } from "../../routes/auth-helpers.ts";
import { resolvePostMentions } from "../../lib/post-mentions.ts";
import type { IQueueMessage } from "../../runtime/queue.ts";
import type { Env } from "../../types.ts";
import { createTestDb } from "../helpers/d1-semantics.ts";

/**
 * A deleted local account keeps its `actors` row (and signing key) so its
 * queued Delete can still be signed. The row is not an account: nothing may be
 * addressed to it, signed for it (except that Delete), or inherited from it by
 * a later registration of the same handle.
 */

const APP_URL = "https://yuru.test";
const MALLORY = "https://remote.example/users/mallory";
const MALLORY_INBOX = `${MALLORY}/inbox`;
const PUBLIC = "https://www.w3.org/ns/activitystreams#Public";

function makeEnv(db: Database): Env {
  const kv = new Map<string, string>();
  const queue = { async send() {}, async sendBatch() {} };
  return {
    APP_URL,
    ENABLE_TAKOS_TOOLS: "true",
    DB_INSTANCE: db,
    KV: {
      async get(key: string) {
        return kv.get(key) ?? null;
      },
      async put(key: string, value: string) {
        kv.set(key, value);
      },
      async delete(key: string) {
        kv.delete(key);
      },
    },
    MEDIA: {
      async put() {},
      async get() {
        return null;
      },
      async delete() {},
    },
    DELIVERY_QUEUE: queue,
    DELIVERY_DLQ: queue,
    AUTH_PASSWORD_HASH: "local-actor-liveness-password",
    YURUCOMMU_SESSION_HASH_SALT: "local-actor-liveness-salt",
  } as unknown as Env;
}

type World = Awaited<ReturnType<typeof world>>;

async function world() {
  const { db } = await createTestDb();
  const env = makeEnv(db);
  const app = createYurucommuBackendApp();
  const register = (username: string, role = "member") =>
    createActor(db, env, {
      username,
      name: username,
      takosUserId: `local:${username}:${crypto.randomUUID()}`,
      role,
    });
  const signIn = async (apId: string) => {
    const raw = crypto.randomUUID();
    const id = await hashSessionIdForEnv(env, raw);
    await db.insert(sessions).values({
      id,
      memberId: apId,
      accessToken: id,
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
    return raw;
  };
  const call = (
    path: string,
    options: { session?: string; method?: string; body?: unknown } = {},
  ) =>
    app.fetch(
      new Request(`${APP_URL}${path}`, {
        method: options.method ?? (options.body === undefined ? "GET" : "POST"),
        headers: {
          Origin: APP_URL,
          Accept: "application/activity+json, application/json",
          ...(options.session ? { Cookie: `session=${options.session}` } : {}),
          ...(options.body === undefined
            ? {}
            : { "Content-Type": "application/json" }),
        },
        ...(options.body === undefined
          ? {}
          : { body: JSON.stringify(options.body) }),
      }),
      env,
    );

  const alice = await register("alice", "owner");
  const bob = await register("bob");
  const malloryKeys = await generateKeyPair();
  await db.insert(actorCache).values({
    apId: MALLORY,
    type: "Person",
    preferredUsername: "mallory",
    inbox: MALLORY_INBOX,
    publicKeyId: `${MALLORY}#main-key`,
    publicKeyPem: malloryKeys.publicKeyPem,
    rawJson: "{}",
    lastFetchedAt: new Date().toISOString(),
  });
  const federate = async (path: string, activity: Record<string, unknown>) => {
    const url = `${APP_URL}${path}`;
    const body = JSON.stringify({
      "@context": "https://www.w3.org/ns/activitystreams",
      id: `https://remote.example/activities/${crypto.randomUUID()}`,
      actor: MALLORY,
      ...activity,
    });
    const headers = await signRequest(
      malloryKeys.privateKeyPem,
      `${MALLORY}#main-key`,
      "POST",
      url,
      body,
    );
    return app.fetch(
      new Request(url, {
        method: "POST",
        headers: {
          ...headers,
          "Content-Type": "application/activity+json",
          "Content-Length": String(new TextEncoder().encode(body).byteLength),
        },
        body,
      }),
      env,
    );
  };
  const deleteAlice = async () => {
    const session = await signIn(alice.apId);
    const res = await call("/api/actors/me/delete", {
      session,
      method: "POST",
    });
    expect(res.status).toBe(200);
    const row = await db
      .select()
      .from(actors)
      .where(eq(actors.apId, alice.apId))
      .get();
    expect(row?.deletedAt).toBeTruthy();
    return row!;
  };
  return {
    db,
    env,
    app,
    register,
    signIn,
    call,
    alice,
    bob,
    federate,
    deleteAlice,
  };
}

const edgesOf = (db: Database, apId: string) =>
  db.select().from(follows).where(eq(follows.followingApId, apId));
const inboxOf = (db: Database, apId: string) =>
  db.select().from(inbox).where(eq(inbox.actorApId, apId));
const recipientsOf = (db: Database, apId: string) =>
  db
    .select()
    .from(objectRecipients)
    .where(eq(objectRecipients.recipientApId, apId));

async function deliver(
  w: World,
  activityApId: string,
  endpoint = MALLORY_INBOX,
) {
  const jobId = `job-${crypto.randomUUID()}`;
  await upsertDeliveryJob(w.db, jobId, activityApId, endpoint, [MALLORY]);
  const body = {
    version: 1,
    type: "deliver_endpoint",
    jobId,
    scheduledAt: new Date().toISOString(),
  } as unknown as DeliveryQueueMessageV1;
  const requests: { url: string; headers: Headers; body: string }[] = [];
  await processDeliverEndpoint(
    w.db,
    w.env,
    body as never,
    {
      id: jobId,
      timestamp: new Date(),
      attempts: 1,
      body,
      ack() {},
      retry() {},
    } as IQueueMessage<DeliveryQueueMessageV1>,
    new Bulkhead(4, 2),
    (async (url: string, init: RequestInit) => {
      requests.push({
        url,
        headers: new Headers(init.headers),
        body: String(init.body),
      });
      return new Response(null, { status: 202 });
    }) as never,
  );
  const job = await w.db
    .select()
    .from(deliveryQueue)
    .where(eq(deliveryQueue.id, jobId))
    .get();
  return { requests, job };
}

describe("a deleted local account is not addressable", () => {
  test("remote Follow is refused at the user inbox and the shared inbox, without an edge or an Accept", async () => {
    const w = await world();
    await w.deleteAlice();

    const direct = await w.federate("/ap/users/alice/inbox", {
      type: "Follow",
      object: w.alice.apId,
    });
    const shared = await w.federate("/ap/inbox", {
      type: "Follow",
      object: w.alice.apId,
    });

    expect({
      direct: direct.status,
      shared: shared.status,
      edges: (await edgesOf(w.db, w.alice.apId)).length,
      inbox: (await inboxOf(w.db, w.alice.apId)).length,
      accepts: (
        await w.db
          .select()
          .from(activities)
          .where(
            and(
              eq(activities.actorApId, w.alice.apId),
              eq(activities.type, "Accept"),
            ),
          )
      ).length,
    }).toEqual({ direct: 404, shared: 422, edges: 0, inbox: 0, accepts: 0 });

    // The same request still works for a live account.
    const live = await w.federate("/ap/inbox", {
      type: "Follow",
      object: w.bob.apId,
    });
    expect(live.status).toBe(202);
    expect((await edgesOf(w.db, w.bob.apId))[0]?.status).toBe("accepted");
  });

  test("a remote DM and a public mention do not reach a deleted account", async () => {
    const w = await world();
    await w.deleteAlice();
    const note = (to: string[], cc: string[] = [], tag: unknown[] = []) => ({
      type: "Create",
      to,
      cc,
      object: {
        id: `https://remote.example/notes/${crypto.randomUUID()}`,
        type: "Note",
        attributedTo: MALLORY,
        content: "hello",
        published: new Date().toISOString(),
        to,
        cc,
        tag,
      },
    });
    const dm = await w.federate("/ap/inbox", note([w.alice.apId]));
    const direct = await w.federate(
      "/ap/users/alice/inbox",
      note([w.alice.apId]),
    );
    const mention = (href: string) => ({ type: "Mention", href, name: "@x" });
    await w.federate(
      "/ap/inbox",
      note(
        [PUBLIC],
        [w.alice.apId, w.bob.apId],
        [mention(w.alice.apId), mention(w.bob.apId)],
      ),
    );
    expect([dm.status, direct.status]).toEqual([422, 404]);
    expect(await inboxOf(w.db, w.alice.apId)).toHaveLength(0);
    expect(await inboxOf(w.db, w.bob.apId)).toHaveLength(1);
  });

  test("a remote report cannot name a deleted account", async () => {
    const w = await world();
    await w.deleteAlice();
    await w.federate("/ap/inbox", { type: "Flag", object: [w.alice.apId] });
    expect(await w.db.select().from(reports)).toHaveLength(0);
    await w.federate("/ap/inbox", { type: "Flag", object: [w.bob.apId] });
    expect(await w.db.select().from(reports)).toHaveLength(1);
  });

  test("actor document, WebFinger, AP collections and API follow lists answer 404", async () => {
    const w = await world();
    const paths = [
      "/ap/users/alice/outbox",
      "/ap/users/alice/followers",
      "/ap/users/alice/following",
      `/api/actors/${encodeURIComponent(w.alice.apId)}/followers`,
      `/api/actors/${encodeURIComponent(w.alice.apId)}/following`,
      `/api/actors/${encodeURIComponent(w.alice.apId)}`,
    ];
    const before = await Promise.all(paths.map((path) => w.call(path)));
    expect(before.map((res) => res.status)).toEqual(paths.map(() => 200));

    await w.deleteAlice();
    // Not requested above: these two are cached for anonymous readers.
    paths.push(
      "/ap/users/alice",
      "/.well-known/webfinger?resource=acct:alice@yuru.test",
    );
    // Outlive the short anonymous API cache by asking as another account.
    const session = await w.signIn(w.bob.apId);
    const after = await Promise.all(
      paths.map((path) => w.call(path, { session })),
    );
    expect(
      after.map((res, index) => [paths[index]!, res.status] as const),
    ).toEqual(paths.map((path) => [path, 404] as const));
  });

  test("local follow, DM, mention and tool lookups refuse a deleted account", async () => {
    const w = await world();
    const tombstone = await w.deleteAlice();
    const session = await w.signIn(w.bob.apId);

    const follow = await w.call("/api/follow", {
      session,
      body: { target_ap_id: w.alice.apId },
    });
    const dm = await w.call(
      `/api/dm/user/${encodeURIComponent(w.alice.apId)}/messages`,
      { session, body: { content: "are you there?" } },
    );
    expect({ follow: follow.status, dm: dm.status }).toEqual({
      follow: 404,
      dm: 404,
    });

    // A stale cached copy of the local IRI must not stand in for the account.
    await w.db.insert(actorCache).values({
      apId: w.alice.apId,
      inbox: `${w.alice.apId}/inbox`,
      rawJson: "{}",
    });
    const cachedDm = await w.call(
      `/api/dm/user/${encodeURIComponent(w.alice.apId)}/messages`,
      { session, body: { content: "still there?" } },
    );
    expect(cachedDm.status).toBe(404);

    const mentions = await resolvePostMentions(w.db, {
      content: `hi @${tombstone.preferredUsername}`,
      actorApId: w.bob.apId,
      baseUrl: APP_URL,
    });
    expect(mentions.mentionedActorApIds).toEqual([]);

    // The retained row carries a sentinel handle; the tools must not find it.
    const tool = async (name: string, input: Record<string, unknown>) =>
      (await w.call(`/.takos/tools/${name}`, { session, body: { input } }))
        .status;
    const username = tombstone.preferredUsername;
    expect(await tool("yurucommu_get_followers", { username: "bob" })).toBe(
      200,
    );
    expect([
      await tool("yurucommu_follow_user", { username }),
      await tool("yurucommu_get_followers", { username }),
      await tool("yurucommu_send_dm", { recipient: username, content: "hi" }),
    ]).toEqual([404, 404, 404]);

    expect(await edgesOf(w.db, w.alice.apId)).toHaveLength(0);
    expect(await inboxOf(w.db, w.alice.apId)).toHaveLength(0);
    expect(await recipientsOf(w.db, w.alice.apId)).toHaveLength(0);
    expect(await w.db.select().from(objects)).toHaveLength(0);
  });
});

describe("a deleted local account signs only its own deletion", () => {
  test("the queued Delete is still signed with the retained key; any other activity is not sent", async () => {
    const w = await world();
    // A follower makes the deletion snapshot a real remote delivery.
    await w.db.insert(follows).values({
      followerApId: MALLORY,
      followingApId: w.alice.apId,
      status: "accepted",
    });
    const tombstone = await w.deleteAlice();
    const deletion = await w.db
      .select()
      .from(activities)
      .where(
        and(
          eq(activities.actorApId, w.alice.apId),
          eq(activities.type, "Delete"),
        ),
      )
      .get();
    expect(
      await w.db
        .select()
        .from(deliveryQueue)
        .where(eq(deliveryQueue.activityApId, deletion!.apId)),
    ).toHaveLength(1);

    const signed = await deliver(w, deletion!.apId, `${MALLORY_INBOX}?copy=1`);
    expect(signed.job?.status).toBe("delivered");
    expect(signed.requests).toHaveLength(1);
    const { headers, url } = signed.requests[0]!;
    const signature = Object.fromEntries(
      [...headers.get("signature")!.matchAll(/(\w+)="([^"]*)"/g)].map((m) => [
        m[1]!,
        m[2]!,
      ]),
    );
    expect(signature.keyId).toBe(`${w.alice.apId}#main-key`);
    // A peer that cached the account's key before the deletion verifies it.
    const target = new URL(url);
    const signingString = signature
      .headers!.split(" ")
      .map((name) =>
        name === "(request-target)"
          ? `(request-target): post ${target.pathname}${target.search}`
          : `${name}: ${headers.get(name)}`,
      )
      .join("\n");
    const key = await crypto.subtle.importKey(
      "spki",
      Buffer.from(
        w.alice.publicKeyPem.replace(/-----[^-]+-----|\s/g, ""),
        "base64",
      ),
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"],
    );
    expect(
      await crypto.subtle.verify(
        "RSASSA-PKCS1-v1_5",
        key,
        Buffer.from(signature.signature!, "base64"),
        new TextEncoder().encode(signingString),
      ),
    ).toBe(true);
    expect(tombstone.publicKeyPem).toBe(w.alice.publicKeyPem);

    const acceptId = `${APP_URL}/ap/activities/posthumous-accept`;
    await w.db.insert(activities).values({
      apId: acceptId,
      type: "Accept",
      actorApId: w.alice.apId,
      objectApId: "https://remote.example/activities/follow-1",
      rawJson: JSON.stringify({ id: acceptId, type: "Accept" }),
      direction: "outbound",
    });
    const refused = await deliver(w, acceptId);
    expect(refused.requests).toHaveLength(0);
    expect(refused.job?.status).toBe("failed");
    expect(refused.job?.error).toBe("signing_actor_deleted");
  });
});

describe("registering a freed handle starts without relationships", () => {
  for (const reaped of [false, true]) {
    test(`rows left against the deleted account are not inherited (${reaped ? "after" : "before"} the tombstone is reaped)`, async () => {
      const w = await world();
      await w.deleteAlice();
      const old = w.alice.apId;
      const objectApId = "https://remote.example/notes/secret";
      const acceptId = `${APP_URL}/ap/activities/old-accept`;
      const followId = "https://remote.example/activities/old-follow";
      const community = `${APP_URL}/ap/groups/club`;
      // What an earlier release could have stored while the row was deleted.
      await w.db.insert(follows).values([
        { followerApId: MALLORY, followingApId: old, status: "accepted" },
        { followerApId: w.bob.apId, followingApId: old, status: "accepted" },
        {
          followerApId: MALLORY,
          followingApId: w.bob.apId,
          status: "accepted",
        },
      ]);
      await w.db
        .update(actors)
        .set({ followingCount: 1, followerCount: 1 })
        .where(eq(actors.apId, w.bob.apId));
      await w.db.insert(objects).values({
        apId: objectApId,
        type: "Note",
        attributedTo: MALLORY,
        content: "for the previous owner",
        visibility: "direct",
        isLocal: 0,
      });
      await w.db
        .insert(objectRecipients)
        .values({ objectApId, recipientApId: old, type: "to" });
      await w.db.insert(activities).values([
        {
          apId: followId,
          type: "Follow",
          actorApId: MALLORY,
          objectApId: old,
          rawJson: "{}",
          direction: "inbound",
        },
        {
          apId: acceptId,
          type: "Accept",
          actorApId: old,
          objectApId: followId,
          rawJson: "{}",
          direction: "outbound",
        },
      ]);
      await w.db
        .insert(inbox)
        .values({ actorApId: old, activityApId: followId });
      await w.db.insert(communities).values({
        apId: community,
        type: "Group",
        preferredUsername: "club",
        name: "club",
        inbox: `${community}/inbox`,
        outbox: `${community}/outbox`,
        followersUrl: `${community}/followers`,
        publicKeyPem: "PUB",
        privateKeyPem: "PRIV",
        createdBy: w.bob.apId,
      });
      await w.db.insert(communityInvites).values({
        id: "invite-old",
        communityApId: community,
        invitedByApId: w.bob.apId,
        invitedApId: old,
      });
      await w.db.insert(communityJoinRequests).values({
        communityApId: community,
        actorApId: old,
        status: "pending",
      });
      if (reaped) await w.db.delete(actors).where(eq(actors.apId, old));

      const revived = await w.register("alice", "owner");
      expect(revived.apId).toBe(old);
      expect(revived.followerCount).toBe(0);
      expect({
        edges: (await edgesOf(w.db, old)).length,
        inbox: (await inboxOf(w.db, old)).length,
        recipients: (await recipientsOf(w.db, old)).length,
        activities: (
          await w.db
            .select()
            .from(activities)
            .where(eq(activities.actorApId, old))
        ).length,
        invites: (await w.db.select().from(communityInvites)).length,
        requests: (await w.db.select().from(communityJoinRequests)).length,
      }).toEqual({
        edges: 0,
        inbox: 0,
        recipients: 0,
        activities: 0,
        invites: 0,
        requests: 0,
      });
      const bob = await w.db
        .select()
        .from(actors)
        .where(eq(actors.apId, w.bob.apId))
        .get();
      // Bob no longer follows anybody; his own follower is untouched.
      expect([bob?.followingCount, bob?.followerCount]).toEqual([0, 1]);
      expect(await edgesOf(w.db, w.bob.apId)).toHaveLength(1);
    });
  }

  test("a follower recorded while the account was deleted cannot read the new account's followers-only posts", async () => {
    const w = await world();
    await w.deleteAlice();
    await w.db.insert(follows).values({
      followerApId: w.bob.apId,
      followingApId: w.alice.apId,
      status: "accepted",
    });
    const revived = await w.register("alice", "owner");
    const postApId = `${APP_URL}/ap/objects/followers-only`;
    await w.db.insert(objects).values({
      apId: postApId,
      type: "Note",
      attributedTo: revived.apId,
      content: "followers only",
      visibility: "followers",
      isLocal: 1,
    });
    const session = await w.signIn(w.bob.apId);
    const res = await w.call(`/api/posts/${encodeURIComponent(postApId)}`, {
      session,
    });
    expect(res.status).toBe(404);
  });
});

describe("registering a freed handle does not open what was addressed to the previous account", () => {
  const MEDIA_KEY = `uploads/${"c".repeat(64)}.png`;

  /** Private content that names alice, written through the product's own routes. */
  async function addressedWorld() {
    const w = await world();
    const bob = await w.signIn(w.bob.apId);
    const sent = await w.call(
      `/api/dm/user/${encodeURIComponent(w.alice.apId)}/messages`,
      { session: bob, body: { content: "for the first alice" } },
    );
    expect(sent.status).toBe(201);
    const posted: string[] = [];
    for (const visibility of ["followers", "direct"]) {
      const res = await w.call("/api/posts", {
        session: bob,
        body: { content: "@alice private note", visibility },
      });
      expect(res.status).toBe(200);
      posted.push(((await res.json()) as { ap_id: string }).ap_id);
    }
    const remoteId = "https://remote.example/notes/private";
    const remote = await w.federate("/ap/users/alice/inbox", {
      type: "Create",
      to: [w.alice.apId],
      object: {
        id: remoteId,
        type: "Note",
        attributedTo: MALLORY,
        content: "remote, for the first alice",
        published: new Date().toISOString(),
        to: [w.alice.apId],
      },
    });
    expect(remote.status).toBe(202);
    const dm = await w.db
      .select()
      .from(objects)
      .where(
        and(
          eq(objects.attributedTo, w.bob.apId),
          eq(objects.content, "for the first alice"),
        ),
      )
      .get();
    // The attachment of a message follows the message's own readers.
    await w.db.insert(mediaUploads).values({
      id: "media-1",
      r2Key: MEDIA_KEY,
      uploaderApId: w.bob.apId,
      contentType: "image/png",
      size: 1,
    });
    await w.db
      .update(objects)
      .set({ attachmentsJson: JSON.stringify([{ r2_key: MEDIA_KEY }]) })
      .where(eq(objects.apId, dm!.apId));
    return { ...w, bobSession: bob, ids: [dm!.apId, ...posted, remoteId] };
  }

  async function readable(w: World, ids: string[], viewer: string) {
    const session = await w.signIn(viewer);
    const open: string[] = [];
    for (const id of ids) {
      const path = `/api/posts/${encodeURIComponent(id)}`;
      if ((await w.call(path, { session })).status === 200) open.push(id);
      for (const [suffix, method] of [
        ["/replies", "GET"],
        ["/like", "POST"],
        ["/bookmark", "POST"],
      ] as const) {
        const res = await w.call(`${path}${suffix}`, { session, method });
        if (res.status < 300) open.push(`${id}${suffix}`);
      }
    }
    const media = await checkMediaAuthorization(
      w.db,
      `/media/${MEDIA_KEY}`,
      viewer,
      MEDIA_KEY,
    );
    if (media.allowed) open.push("media");
    return open;
  }

  const thread = async (w: World, session: string, other: string) => {
    const res = await w.call(
      `/api/dm/user/${encodeURIComponent(other)}/messages`,
      { session },
    );
    expect(res.status).toBe(200);
    return ((await res.json()) as { messages: { content: string }[] }).messages
      .map((message) => message.content)
      .sort();
  };

  for (const reaped of [false, true]) {
    test(`messages, posts and attachments stay closed (${reaped ? "after" : "before"} the tombstone is reaped)`, async () => {
      const w = await addressedWorld();
      const before = await readable(w, w.ids, w.alice.apId);
      for (const id of [...w.ids, "media"]) expect(before).toContain(id);

      await w.deleteAlice();
      // An earlier release could have admitted the deleted id to a community.
      const community = `${APP_URL}/ap/groups/closed`;
      await w.db.insert(communities).values({
        apId: community,
        type: "Group",
        preferredUsername: "closed",
        name: "closed",
        visibility: "private",
        inbox: `${community}/inbox`,
        outbox: `${community}/outbox`,
        followersUrl: `${community}/followers`,
        publicKeyPem: "PUB",
        privateKeyPem: "PRIV",
        createdBy: w.bob.apId,
        memberCount: 2,
      });
      await w.db.insert(communityMembers).values([
        { communityApId: community, actorApId: w.bob.apId, role: "owner" },
        { communityApId: community, actorApId: w.alice.apId, role: "member" },
      ]);
      if (reaped)
        await w.db.delete(actors).where(eq(actors.apId, w.alice.apId));

      const next = await w.register("alice", "owner");
      expect(next.apId).toBe(w.alice.apId);
      expect(await readable(w, w.ids, next.apId)).toEqual([]);
      const members = await w.db.select().from(communityMembers);
      expect(members.map((member) => member.actorApId)).toEqual([w.bob.apId]);
      // Removing the row by hand cascades to the membership, not to the count.
      if (!reaped)
        expect(
          (
            await w.db
              .select()
              .from(communities)
              .where(eq(communities.apId, community))
              .get()
          )?.memberCount,
        ).toBe(1);

      // A replayed delivery of the old message does not re-open it either.
      await w.federate("/ap/users/alice/inbox", {
        type: "Create",
        to: [next.apId],
        object: {
          id: w.ids.at(-1),
          type: "Note",
          attributedTo: MALLORY,
          content: "remote, for the first alice",
          to: [next.apId],
        },
      });
      expect(await readable(w, w.ids, next.apId)).toEqual([]);

      // The sender keeps everything, as a thread separate from the new account.
      const contacts = await w.call("/api/dm/contacts", {
        session: w.bobSession,
      });
      const { mutual_followers: peers } = (await contacts.json()) as {
        mutual_followers: { ap_id: string }[];
      };
      expect(peers).toHaveLength(1);
      const former = peers[0]!.ap_id;
      expect(former).not.toBe(next.apId);
      expect(await thread(w, w.bobSession, former)).toEqual([
        "for the first alice",
      ]);
      expect(await thread(w, w.bobSession, next.apId)).toEqual([]);

      // The new account is addressed and reads normally.
      const hello = await w.call(
        `/api/dm/user/${encodeURIComponent(next.apId)}/messages`,
        { session: w.bobSession, body: { content: "for the second alice" } },
      );
      expect(hello.status).toBe(201);
      expect(await thread(w, await w.signIn(next.apId), w.bob.apId)).toEqual([
        "for the second alice",
      ]);
      expect(await thread(w, w.bobSession, former)).toEqual([
        "for the first alice",
      ]);
    });
  }

  test("other recipients and similar handles are untouched", async () => {
    const w = await world();
    const alice2 = await w.register("alice2");
    const id = `${APP_URL}/ap/objects/shared`;
    await w.db.insert(objects).values({
      apId: id,
      attributedTo: w.bob.apId,
      content: "shared",
      visibility: "direct",
      toJson: JSON.stringify([w.alice.apId, alice2.apId]),
      ccJson: JSON.stringify([MALLORY]),
    });
    await w.deleteAlice();
    await w.register("alice", "owner");
    const row = await w.db
      .select()
      .from(objects)
      .where(eq(objects.apId, id))
      .get();
    const to = JSON.parse(row!.toJson) as string[];
    expect(to).toHaveLength(2);
    expect(to[0]).not.toBe(w.alice.apId);
    expect(to[1]).toBe(alice2.apId);
    expect(row!.ccJson).toBe(JSON.stringify([MALLORY]));
  });
});

describe("GET /api/actors lists only accounts the viewer may discover", () => {
  async function listed(w: World, session?: string, query = "") {
    const res = await w.call(`/api/actors${query}`, { session });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      actors: { preferred_username: string }[];
    };
    return {
      names: body.actors.map((actor) => actor.preferred_username).sort(),
      cacheControl: res.headers.get("cache-control"),
    };
  }

  test("private accounts are hidden from anonymous and unrelated viewers, visible to themselves, accepted followers and their own account family", async () => {
    const w = await world();
    const carol = await w.register("carol");
    const dave = await w.register("dave");
    const erin = await w.register("erin");
    const persona = await createActor(w.db, w.env, {
      username: "persona",
      name: "persona",
      takosUserId: "local:persona",
      role: "member",
      ownerActorApId: w.alice.apId,
    });
    await w.db
      .update(actors)
      .set({ isPrivate: 1 })
      .where(eq(actors.apId, carol.apId));
    await w.db
      .update(actors)
      .set({ isPrivate: 1 })
      .where(eq(actors.apId, persona.apId));
    await w.db.insert(follows).values([
      {
        followerApId: dave.apId,
        followingApId: carol.apId,
        status: "accepted",
      },
      { followerApId: erin.apId, followingApId: carol.apId, status: "pending" },
    ]);
    const open = ["alice", "bob", "dave", "erin"];
    const as = async (apId: string) =>
      (await listed(w, await w.signIn(apId))).names;

    const anonymous = await listed(w);
    expect(anonymous.names).toEqual(open);
    expect(anonymous.cacheControl).toContain("public");
    expect(await as(w.bob.apId)).toEqual(open);
    expect(await as(erin.apId)).toEqual(open);
    expect(await as(carol.apId)).toEqual([...open, "carol"].sort());
    expect(await as(dave.apId)).toEqual([...open, "carol"].sort());
    expect(await as(w.alice.apId)).toEqual([...open, "persona"].sort());
    expect(await as(persona.apId)).toEqual([...open, "persona"].sort());

    // A viewer-specific list is never stored in, or served from, the shared cache.
    const own = await listed(w, await w.signIn(carol.apId), "?limit=50");
    expect(own.names).toContain("carol");
    expect(own.cacheControl ?? "").not.toContain("public");
    expect((await listed(w, undefined, "?limit=50")).names).toEqual(open);
  });
});
