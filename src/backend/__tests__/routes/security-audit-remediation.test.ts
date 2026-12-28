import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { and, eq, sql } from "drizzle-orm";

import {
  activities,
  actorCache,
  actors,
  blockedActors,
  blockedDomains,
  communities,
  communityBans,
  communityMembers,
  deliveryQueue,
  mediaUploads,
  objects,
  sessions,
  type Database,
} from "../../../db/index.ts";
import { createYurucommuBackendApp } from "../../public.ts";
import { generateKeyPair, signRequest } from "../../lib/ap-signing.ts";
import { fetchActorPublicKey } from "../../lib/ap-verify.ts";
import { hashSessionIdForEnv } from "../../lib/crypto.ts";
import { Bulkhead, upsertDeliveryJob } from "../../lib/delivery/queue.ts";
import { processDeliverEndpoint } from "../../lib/delivery/queue-delivery.ts";
import type {
  DeliveryDeliverEndpointMessageV1,
  DeliveryQueueMessageV1,
} from "../../lib/delivery/types.ts";
import { communityReadableApIds } from "../../lib/community-visibility.ts";
import {
  canViewerReadObjectFull,
  postReadAdmissionSql,
  type PostReadAdmission,
} from "../../lib/post-visibility.ts";
import { backfillStagedMediaReferences } from "../../lib/staged-media-retention.ts";
import {
  createActor,
  findOrCreateOAuthActor,
} from "../../routes/auth-helpers.ts";
import { RealtimeStreamDO } from "../../runtime/realtime-stream-do.ts";
import { CallSignalingDurableObject } from "../../runtime/call-signaling-do.ts";
import type { IQueueMessage } from "../../runtime/queue.ts";
import type { ObjectStore } from "../../runtime/types.ts";
import type { Env } from "../../types.ts";
import { createTestDb } from "../helpers/d1-semantics.ts";

const APP_URL = "https://yuru.test";
const SESSION_SALT = "security-audit-remediation-salt";
const PASSWORD = "correct-horse-battery-staple";

function memoryKv() {
  const map = new Map<string, string>();
  return {
    async get(key: string) {
      return map.get(key) ?? null;
    },
    async put(key: string, value: string) {
      map.set(key, value);
    },
    async delete(key: string) {
      map.delete(key);
    },
  };
}

function memoryMedia() {
  const blobs = new Map<string, Uint8Array>();
  const store = {
    async put(key: string, body: ArrayBuffer | Uint8Array | string) {
      blobs.set(
        key,
        typeof body === "string"
          ? new TextEncoder().encode(body)
          : new Uint8Array(body),
      );
    },
    async get(key: string) {
      const bytes = blobs.get(key);
      if (!bytes) return null;
      return {
        body: new Response(bytes.slice()).body,
        contentType: "image/jpeg",
        httpEtag: '"etag"',
      };
    },
    async delete(key: string | readonly string[]) {
      for (const item of typeof key === "string" ? [key] : key) {
        blobs.delete(item);
      }
    },
  } as unknown as ObjectStore;
  return { store, blobs };
}

function noopQueue() {
  return {
    async send() {},
    async sendBatch() {},
  };
}

function makeEnv(
  db: Database,
  overrides: Partial<Record<string, unknown>> = {},
): Env {
  const { store } = memoryMedia();
  return {
    APP_URL,
    DB_INSTANCE: db,
    KV: memoryKv(),
    MEDIA: store,
    DELIVERY_QUEUE: noopQueue(),
    DELIVERY_DLQ: noopQueue(),
    AUTH_PASSWORD_HASH: PASSWORD,
    YURUCOMMU_SESSION_HASH_SALT: SESSION_SALT,
    ...overrides,
  } as unknown as Env;
}

async function seedSession(
  db: Database,
  env: Env,
  actorApId: string,
  rawSessionId: string,
  expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString(),
): Promise<string> {
  const sessionKey = await hashSessionIdForEnv(env, rawSessionId);
  await db.insert(sessions).values({
    id: sessionKey,
    memberId: actorApId,
    accessToken: sessionKey,
    expiresAt,
  });
  return sessionKey;
}

function authedRequest(
  path: string,
  method: string,
  rawSessionId: string,
  body?: unknown,
): Request {
  return new Request(`${APP_URL}${path}`, {
    method,
    headers: {
      Origin: APP_URL,
      Cookie: `session=${rawSessionId}`,
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

function canonicalHexKey(label: string): string {
  const hex = [...new TextEncoder().encode(label)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
    .padEnd(64, "a")
    .slice(0, 64);
  return `uploads/${hex}.jpg`;
}

async function seedCachedRemoteActor(
  db: Database,
  apId: string,
  username: string,
  publicKeyPem: string,
): Promise<void> {
  const doc = {
    id: apId,
    type: "Person",
    preferredUsername: username,
    inbox: `${apId}/inbox`,
    publicKey: {
      id: `${apId}#main-key`,
      owner: apId,
      publicKeyPem,
    },
  };
  await db.insert(actorCache).values({
    apId,
    type: "Person",
    preferredUsername: username,
    name: username,
    inbox: `${apId}/inbox`,
    publicKeyId: `${apId}#main-key`,
    publicKeyPem,
    rawJson: JSON.stringify(doc),
    lastFetchedAt: new Date().toISOString(),
  });
}

function contentLengthHeader(body: string): string {
  return String(new TextEncoder().encode(body).byteLength);
}

describe("Finding 2: ActivityPub actor identity SQL path-normalization mismatch", () => {
  test("fetchActorPublicKey rejects non-SQL-compatible actor URLs while accepting canonical and cosmetic spellings", async () => {
    const { db } = await createTestDb();
    const { publicKeyPem } = await generateKeyPair();

    // Even if a non-canonical actor URL were somehow seeded in cache,
    // fetchActorPublicKey must reject it before trusting or returning the key.
    await seedCachedRemoteActor(
      db,
      "https://peer.example/users/./mallory",
      "mallory",
      publicKeyPem,
    );
    await seedCachedRemoteActor(
      db,
      "https://peer.example/users/alice",
      "alice",
      publicKeyPem,
    );

    for (const bypassKeyId of [
      "https://peer.example/users/./mallory#main-key",
      "https://peer.example/users/../users/mallory#main-key",
      "https://peer.example/users/mallory?#main-key",
      "https://peer.example/users\\mallory#main-key",
      "https://peer.example:0443/users/mallory#main-key",
    ]) {
      const result = await fetchActorPublicKey(bypassKeyId, db);
      expect(result).toBeNull();
    }

    // Positive control: canonical actor URL succeeds.
    const valid = await fetchActorPublicKey(
      "https://peer.example/users/alice#main-key",
      db,
    );
    expect(valid).toBe(publicKeyPem);
  });

  test("POST /ap/inbox rejects non-canonical keyId bypass for operator-blocked actor and accepts canonical unblocked actor", async () => {
    const { db } = await createTestDb();
    const env = makeEnv(db);
    const app = createYurucommuBackendApp();
    const alice = await createActor(db, env, {
      username: "alice",
      name: "Alice",
      takosUserId: "local:alice",
      role: "owner",
    });

    const malloryCanonical = "https://peer.example/users/mallory";
    const malloryKeys = await generateKeyPair();
    const bobCanonical = "https://peer.example/users/bob";
    const bobKeys = await generateKeyPair();
    await db.insert(blockedActors).values({
      actorApId: malloryCanonical,
      reason: "spam",
    });
    await seedCachedRemoteActor(db, bobCanonical, "bob", bobKeys.publicKeyPem);

    const inboxUrl = `${APP_URL}/ap/users/alice/inbox`;
    const bypassActor = "https://peer.example/users/./mallory";
    await seedCachedRemoteActor(
      db,
      bypassActor,
      "mallory",
      malloryKeys.publicKeyPem,
    );
    const bypassBody = JSON.stringify({
      "@context": "https://www.w3.org/ns/activitystreams",
      id: "https://peer.example/activities/bypass-1",
      type: "Create",
      actor: bypassActor,
      object: {
        id: "https://peer.example/notes/bypass-1",
        type: "Note",
        attributedTo: bypassActor,
        content: "bypass attempt",
        to: [alice.apId],
      },
    });
    const bypassHeaders = await signRequest(
      malloryKeys.privateKeyPem,
      `${bypassActor}#main-key`,
      "POST",
      inboxUrl,
      bypassBody,
    );
    const bypassRes = await app.fetch(
      new Request(inboxUrl, {
        method: "POST",
        headers: {
          ...bypassHeaders,
          "Content-Type": "application/activity+json",
          "Content-Length": contentLengthHeader(bypassBody),
        },
        body: bypassBody,
      }),
      env,
    );
    expect(bypassRes.status).toBe(401);
    expect(
      await db
        .select()
        .from(objects)
        .where(eq(objects.apId, "https://peer.example/notes/bypass-1")),
    ).toHaveLength(0);

    // Positive control: canonical unblocked actor delivers cleanly.
    const okBody = JSON.stringify({
      "@context": "https://www.w3.org/ns/activitystreams",
      id: "https://peer.example/activities/bob-1",
      type: "Create",
      actor: bobCanonical,
      object: {
        id: "https://peer.example/notes/bob-1",
        type: "Note",
        attributedTo: bobCanonical,
        content: "hello alice",
        to: [alice.apId],
      },
    });
    const okHeaders = await signRequest(
      bobKeys.privateKeyPem,
      `${bobCanonical}#main-key`,
      "POST",
      inboxUrl,
      okBody,
    );
    const okRes = await app.fetch(
      new Request(inboxUrl, {
        method: "POST",
        headers: {
          ...okHeaders,
          "Content-Type": "application/activity+json",
          "Content-Length": contentLengthHeader(okBody),
        },
        body: okBody,
      }),
      env,
    );
    expect(okRes.status).toBe(202);
    expect(
      await db
        .select()
        .from(objects)
        .where(eq(objects.apId, "https://peer.example/notes/bob-1")),
    ).toHaveLength(1);
  });
});

describe("Finding 3: Banned local actors cannot post in public anyone-policy communities", () => {
  test("blocks banned local actor on posts, stories, and community chat while allowing unbanned actors", async () => {
    const { db } = await createTestDb();
    const env = makeEnv(db);
    const app = createYurucommuBackendApp();

    const owner = await createActor(db, env, {
      username: "owner",
      name: "Owner",
      takosUserId: "local:owner",
      role: "owner",
    });
    const banned = await createActor(db, env, {
      username: "banned",
      name: "Banned",
      takosUserId: "local:banned",
      role: "member",
    });
    const guest = await createActor(db, env, {
      username: "guest",
      name: "Guest",
      takosUserId: "local:guest",
      role: "member",
    });
    await seedSession(db, env, banned.apId, "sess-banned");
    await seedSession(db, env, guest.apId, "sess-guest");

    const communityApId = `${APP_URL}/ap/groups/openforum`;
    await db.insert(communities).values({
      apId: communityApId,
      preferredUsername: "openforum",
      name: "Open Forum",
      inbox: `${communityApId}/inbox`,
      outbox: `${communityApId}/outbox`,
      followersUrl: `${communityApId}/followers`,
      visibility: "public",
      postPolicy: "anyone",
      publicKeyPem: "pub",
      privateKeyPem: "priv",
      createdBy: owner.apId,
    });
    await db.insert(communityBans).values({
      communityApId,
      bannedApId: banned.apId,
    });

    // Banned actor is refused on POST /api/posts, POST /api/stories, and POST /api/communities/:id/messages.
    const bannedPost = await app.fetch(
      authedRequest("/api/posts", "POST", "sess-banned", {
        content: "sneaking in",
        community_ap_id: communityApId,
      }),
      env,
    );
    expect(bannedPost.status).toBe(403);

    const bannedStory = await app.fetch(
      authedRequest("/api/stories", "POST", "sess-banned", {
        attachment: {
          r2_key: "uploads/open-forum-banned-story.jpg",
          content_type: "image/jpeg",
        },
        community_ap_id: communityApId,
      }),
      env,
    );
    expect(bannedStory.status).toBe(403);

    const bannedChat = await app.fetch(
      authedRequest(
        "/api/communities/openforum/messages",
        "POST",
        "sess-banned",
        { content: "chat spam" },
      ),
      env,
    );
    expect(bannedChat.status).toBe(403);

    // Positive control: unbanned local actor succeeds on all three endpoints.
    const guestPost = await app.fetch(
      authedRequest("/api/posts", "POST", "sess-guest", {
        content: "hello open forum",
        community_ap_id: communityApId,
      }),
      env,
    );
    expect(guestPost.status).toBe(200);

    const guestStory = await app.fetch(
      authedRequest("/api/stories", "POST", "sess-guest", {
        attachment: {
          r2_key: "uploads/open-forum-guest-story.jpg",
          content_type: "image/jpeg",
        },
        community_ap_id: communityApId,
      }),
      env,
    );
    expect(guestStory.status).toBe(201);

    const guestChat = await app.fetch(
      authedRequest(
        "/api/communities/openforum/messages",
        "POST",
        "sess-guest",
        { content: "hello chat" },
      ),
      env,
    );
    expect(guestChat.status).toBe(201);
  });
});

describe("Finding 4: Cross-site cookie-less POSTs to /api/auth/mobile/login cannot lock out victim IP", () => {
  test("rejects text/plain and cross-origin attempts without incrementing password lockout", async () => {
    const { db } = await createTestDb();
    const env = makeEnv(db);
    const app = createYurucommuBackendApp();

    const attackerHeadersList: Record<string, string>[] = [
      { "Content-Type": "text/plain", "CF-Connecting-IP": "198.51.100.7" },
      {
        "Content-Type": "text/plain",
        Origin: "https://evil.example",
        "CF-Connecting-IP": "198.51.100.7",
      },
      {
        "Content-Type": "application/json",
        Origin: "https://evil.example",
        "CF-Connecting-IP": "198.51.100.7",
      },
      {
        "Content-Type": "application/json",
        Origin: "null",
        "CF-Connecting-IP": "198.51.100.7",
      },
      {
        "Content-Type": "application/json",
        "Sec-Fetch-Site": "cross-site",
        "CF-Connecting-IP": "198.51.100.7",
      },
      {
        "Content-Type": "application/x-www-form-urlencoded",
        "CF-Connecting-IP": "198.51.100.7",
      },
    ];

    for (const headers of attackerHeadersList) {
      const res = await app.fetch(
        new Request(`${APP_URL}/api/auth/mobile/login`, {
          method: "POST",
          headers,
          body: JSON.stringify({ password: "wrong-password" }),
        }),
        env,
      );
      expect([403, 415]).toContain(res.status);
    }

    // Victim on the same IP can still log in cleanly (lockout was NOT tripped).
    const validNative = await app.fetch(
      new Request(`${APP_URL}/api/auth/mobile/login`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "CF-Connecting-IP": "198.51.100.7",
        },
        body: JSON.stringify({ password: PASSWORD }),
      }),
      env,
    );
    expect(validNative.status).toBe(200);
    const body = (await validNative.json()) as { access_token?: string };
    expect(typeof body.access_token).toBe("string");
  });
});

describe("Finding 5: Queued endpoint deliveries respect post-enqueue operator blocks", () => {
  async function setupQueuedDelivery(
    db: Database,
    endpoint: string,
    recipientApIds: string[],
  ) {
    const keys = await generateKeyPair();
    const senderApId = `${APP_URL}/ap/users/alice`;
    await db
      .insert(actors)
      .values({
        apId: senderApId,
        type: "Person",
        preferredUsername: "alice",
        inbox: `${senderApId}/inbox`,
        outbox: `${senderApId}/outbox`,
        followersUrl: `${senderApId}/followers`,
        followingUrl: `${senderApId}/following`,
        publicKeyPem: keys.publicKeyPem,
        privateKeyPem: keys.privateKeyPem,
        takosUserId: "local:alice",
        role: "owner",
      })
      .onConflictDoNothing();
    const activityId = `${APP_URL}/ap/activities/${crypto.randomUUID()}`;
    await db.insert(activities).values({
      apId: activityId,
      type: "Create",
      actorApId: senderApId,
      rawJson: JSON.stringify({
        "@context": "https://www.w3.org/ns/activitystreams",
        id: activityId,
        type: "Create",
        actor: senderApId,
        object: `${APP_URL}/ap/objects/1`,
      }),
      direction: "outbound",
    });
    const jobId = `job-${crypto.randomUUID()}`;
    await upsertDeliveryJob(db, jobId, activityId, endpoint, recipientApIds);
    const queue = noopQueue();
    let acked = 0;
    const msgBody: DeliveryDeliverEndpointMessageV1 = {
      version: 1,
      type: "deliver_endpoint",
      jobId,
      scheduledAt: new Date().toISOString(),
    };
    const msg: IQueueMessage<DeliveryQueueMessageV1> = {
      id: `msg-${jobId}`,
      timestamp: new Date(),
      attempts: 1,
      body: msgBody,
      ack() {
        acked += 1;
      },
      retry() {},
    };
    const env = {
      APP_URL,
      DB_INSTANCE: db,
      DELIVERY_QUEUE: queue as unknown as Env["DELIVERY_QUEUE"],
      DELIVERY_DLQ: queue as unknown as Env["DELIVERY_DLQ"],
    } as unknown as Env;
    return { jobId, msgBody, msg, env, getAcked: () => acked };
  }

  test("cancels queued delivery when domain or all recipients are blocked after enqueue, while delivering unblocked jobs", async () => {
    const { db } = await createTestDb();
    let fetchCalls = 0;
    const mockDeliveryFetch = async () => {
      fetchCalls += 1;
      return new Response(null, { status: 202 });
    };

    // Case 1: domain blocked AFTER job enqueue.
    const domainCase = await setupQueuedDelivery(
      db,
      "https://blocked-domain.example/inbox",
      ["https://blocked-domain.example/users/u1"],
    );
    await db.insert(blockedDomains).values({
      domain: "blocked-domain.example",
      reason: "abuse",
    });
    await processDeliverEndpoint(
      db,
      domainCase.env,
      domainCase.msgBody,
      domainCase.msg,
      new Bulkhead(4, 2),
      mockDeliveryFetch,
    );
    expect(fetchCalls).toBe(0);
    expect(domainCase.getAcked()).toBe(1);
    const domainRow = await db
      .select()
      .from(deliveryQueue)
      .where(eq(deliveryQueue.id, domainCase.jobId))
      .get();
    expect(domainRow?.status).toBe("failed");
    expect(domainRow?.error).toBe("blocked_domain");

    // Case 2: all recipients blocked in blocked_actors AFTER job enqueue.
    const actorCase = await setupQueuedDelivery(
      db,
      "https://shared-peer.example/inbox",
      ["https://shared-peer.example/users/mallory"],
    );
    await db.insert(blockedActors).values({
      actorApId: "https://shared-peer.example/users/mallory",
      reason: "harassment",
    });
    await processDeliverEndpoint(
      db,
      actorCase.env,
      actorCase.msgBody,
      actorCase.msg,
      new Bulkhead(4, 2),
      mockDeliveryFetch,
    );
    expect(fetchCalls).toBe(0);
    expect(actorCase.getAcked()).toBe(1);
    const actorRow = await db
      .select()
      .from(deliveryQueue)
      .where(eq(deliveryQueue.id, actorCase.jobId))
      .get();
    expect(actorRow?.status).toBe("failed");
    expect(actorRow?.error).toBe("blocked_actor");

    // Positive control: shared inbox with at least one unblocked recipient delivers.
    const okCase = await setupQueuedDelivery(
      db,
      "https://shared-peer.example/inbox",
      [
        "https://shared-peer.example/users/mallory",
        "https://shared-peer.example/users/friend",
      ],
    );
    await processDeliverEndpoint(
      db,
      okCase.env,
      okCase.msgBody,
      okCase.msg,
      new Bulkhead(4, 2),
      mockDeliveryFetch,
    );
    expect(fetchCalls).toBe(1);
    const okRow = await db
      .select()
      .from(deliveryQueue)
      .where(eq(deliveryQueue.id, okCase.jobId))
      .get();
    expect(okRow?.status).toBe("delivered");
  });
});

describe("Finding 6: Authenticated foreign media references are blocked across write surfaces", () => {
  test("attacker cannot pin victim media blob via profile, posts, stories, DMs, community chat/settings, or OAuth; victim deletion succeeds", async () => {
    const { db } = await createTestDb();
    const { store, blobs } = memoryMedia();
    const env = makeEnv(db, { MEDIA: store });
    const app = createYurucommuBackendApp();

    const victim = await createActor(db, env, {
      username: "victim",
      name: "Victim",
      takosUserId: "local:victim",
      role: "owner",
    });
    const attacker = await createActor(db, env, {
      username: "attacker",
      name: "Attacker",
      takosUserId: "google:attacker-sub",
      role: "member",
    });
    await seedSession(db, env, victim.apId, "sess-victim");
    await seedSession(db, env, attacker.apId, "sess-attacker");

    const r2Key = canonicalHexKey("victim-secret-blob");
    const filename = r2Key.slice("uploads/".length);
    const localMediaUrl = `/media/${filename}`;
    const externalDisguiseUrl = `https://attacker.example/cache/${filename}`;
    const percentEncodedUrl = `https://attacker.example/%75%70%6c%6f%61%64%73/${filename.slice(0, 2)}%${filename
      .charCodeAt(2)
      .toString(16)}${filename.slice(3)}`;

    await store.put(r2Key, new Uint8Array([1, 2, 3, 4]).buffer);
    await db.insert(mediaUploads).values({
      id: "victim-upload-1",
      r2Key,
      uploaderApId: victim.apId,
      contentType: "image/jpeg",
      size: 4,
    });

    const attackerCommApId = `${APP_URL}/ap/groups/attackerroom`;
    await db.insert(communities).values({
      apId: attackerCommApId,
      preferredUsername: "attackerroom",
      name: "Attacker Room",
      inbox: `${attackerCommApId}/inbox`,
      outbox: `${attackerCommApId}/outbox`,
      followersUrl: `${attackerCommApId}/followers`,
      visibility: "public",
      postPolicy: "anyone",
      publicKeyPem: "pub",
      privateKeyPem: "priv",
      createdBy: attacker.apId,
    });
    await db.insert(communityMembers).values({
      communityApId: attackerCommApId,
      actorApId: attacker.apId,
      role: "owner",
    });

    // 1. PUT /api/actors/me (local /media, external disguise, percent-encoded)
    for (const candidateUrl of [
      localMediaUrl,
      externalDisguiseUrl,
      percentEncodedUrl,
    ]) {
      const profileRes = await app.fetch(
        authedRequest("/api/actors/me", "PUT", "sess-attacker", {
          icon_url: candidateUrl,
        }),
        env,
      );
      expect(profileRes.status).toBe(403);
    }

    // 2. POST /api/posts
    for (const candidateUrl of [localMediaUrl, externalDisguiseUrl]) {
      const postRes = await app.fetch(
        authedRequest("/api/posts", "POST", "sess-attacker", {
          content: "pinning",
          attachments: [{ type: "Image", url: candidateUrl }],
        }),
        env,
      );
      expect(postRes.status).toBe(403);
    }

    // 3. POST /api/stories (both direct r2_key and external disguise caption)
    const storyByKeyRes = await app.fetch(
      authedRequest("/api/stories", "POST", "sess-attacker", {
        attachment: { r2_key: r2Key, content_type: "image/jpeg" },
      }),
      env,
    );
    expect(storyByKeyRes.status).toBe(403);
    const storyByCaptionRes = await app.fetch(
      authedRequest("/api/stories", "POST", "sess-attacker", {
        attachment: {
          r2_key: "uploads/attacker-own.jpg",
          content_type: "image/jpeg",
        },
        caption: externalDisguiseUrl,
      }),
      env,
    );
    expect(storyByCaptionRes.status).toBe(403);

    // 4. POST /api/dm/user/:encodedApId/messages
    const dmRes = await app.fetch(
      authedRequest(
        `/api/dm/user/${encodeURIComponent(victim.apId)}/messages`,
        "POST",
        "sess-attacker",
        {
          content: "dm pin",
          attachments: [{ type: "image", url: externalDisguiseUrl }],
        },
      ),
      env,
    );
    expect(dmRes.status).toBe(403);

    // 5. POST /api/communities/:identifier/messages
    const commMsgRes = await app.fetch(
      authedRequest(
        "/api/communities/attackerroom/messages",
        "POST",
        "sess-attacker",
        {
          content: "chat pin",
          attachments: [{ type: "image", url: externalDisguiseUrl }],
        },
      ),
      env,
    );
    expect(commMsgRes.status).toBe(403);

    // 6. PATCH /api/communities/:identifier/settings
    const commSettingsRes = await app.fetch(
      authedRequest(
        "/api/communities/attackerroom/settings",
        "PATCH",
        "sess-attacker",
        { icon_url: externalDisguiseUrl },
      ),
      env,
    );
    expect(commSettingsRes.status).toBe(403);

    // 7. OAuth findOrCreateOAuthActor strips foreign picture URLs instead of pinning
    const updatedOAuth = await findOrCreateOAuthActor(db, env, "google", {
      id: "attacker-sub",
      name: "Attacker",
      picture: externalDisguiseUrl,
    });
    expect(updatedOAuth?.iconUrl).toBeNull();

    // Zero attacker rows exist in media_staged_references.
    expect(
      await db.all(
        sql`SELECT r2_key FROM media_staged_references WHERE r2_key = ${r2Key}`,
      ),
    ).toHaveLength(0);

    // Positive control: victim can still attach their own upload, then delete their account cleanly.
    const ownPostRes = await app.fetch(
      authedRequest("/api/posts", "POST", "sess-victim", {
        content: "my own photo",
        attachments: [{ type: "Image", url: localMediaUrl, r2_key: r2Key }],
      }),
      env,
    );
    expect(ownPostRes.status).toBe(200);

    const deleteVictimRes = await app.fetch(
      authedRequest("/api/actors/me/delete", "POST", "sess-victim"),
      env,
    );
    expect(deleteVictimRes.status).toBe(200);
    expect(blobs.has(r2Key)).toBe(false);
  });
});

describe("Finding 7: Remote federated objects (is_local = 0) never pin local media blobs", () => {
  test("remote Note insert/update and backfill ignore is_local = 0, migration 0042 cleans pre-existing rows, and victim account deletion completes", async () => {
    const { db, client } = await createTestDb();
    const { store, blobs } = memoryMedia();
    const env = makeEnv(db, { MEDIA: store });
    const app = createYurucommuBackendApp();

    const victim = await createActor(db, env, {
      username: "victim",
      name: "Victim",
      takosUserId: "local:victim",
      role: "owner",
    });
    await seedSession(db, env, victim.apId, "sess-victim");

    const r2Key = canonicalHexKey("remote-pin-target");
    const filename = r2Key.slice("uploads/".length);
    await store.put(r2Key, new Uint8Array([9, 8, 7]).buffer);
    await db.insert(mediaUploads).values({
      id: "victim-remote-upload",
      r2Key,
      uploaderApId: victim.apId,
      contentType: "image/jpeg",
      size: 3,
    });

    // Insert a remote federated Note (is_local = 0) embedding the victim's filename.
    const remoteNoteApId = "https://remote.example/notes/pin-attempt";
    await db.insert(objects).values({
      apId: remoteNoteApId,
      type: "Note",
      attributedTo: "https://remote.example/users/mallory",
      content: "remote note",
      attachmentsJson: JSON.stringify([
        { type: "Document", url: `https://remote.example/files/${filename}` },
      ]),
      visibility: "public",
      isLocal: 0,
    });

    expect(
      await db.all(
        sql`SELECT r2_key FROM media_staged_references WHERE source_id = ${remoteNoteApId}`,
      ),
    ).toHaveLength(0);
    expect(
      await db.all(
        sql`SELECT source_id FROM media_staged_ambiguity WHERE source_id = ${remoteNoteApId}`,
      ),
    ).toHaveLength(0);

    // Updating a remote object also leaves zero staged references.
    await db
      .update(objects)
      .set({
        attachmentsJson: JSON.stringify([
          { type: "Image", url: `/media/${filename}` },
        ]),
      })
      .where(eq(objects.apId, remoteNoteApId));
    expect(
      await db.all(
        sql`SELECT r2_key FROM media_staged_references WHERE source_id = ${remoteNoteApId}`,
      ),
    ).toHaveLength(0);

    // Backfill ignores is_local = 0 objects.
    await backfillStagedMediaReferences(db);
    expect(
      await db.all(
        sql`SELECT r2_key FROM media_staged_references WHERE source_id = ${remoteNoteApId}`,
      ),
    ).toHaveLength(0);

    // Re-running migration 0042 SQL cleans up any pre-existing remote rows left
    // behind by older migrations.
    await db.run(
      sql`INSERT INTO media_staged_references(r2_key, source_kind, source_id) VALUES (${r2Key}, 'object', ${remoteNoteApId})`,
    );
    const migrationSql = await readFile(
      new URL(
        "../../../../migrations/0042_scoped_media_staged_references.sql",
        import.meta.url,
      ),
      "utf8",
    );
    await client.executeMultiple(migrationSql);
    expect(
      await db.all(
        sql`SELECT r2_key FROM media_staged_references WHERE source_id = ${remoteNoteApId}`,
      ),
    ).toHaveLength(0);

    // Positive control: a local Note (is_local = 1) DOES create a staged reference.
    const localNoteApId = `${APP_URL}/ap/objects/local-note`;
    await db.insert(objects).values({
      apId: localNoteApId,
      type: "Note",
      attributedTo: victim.apId,
      content: "local note",
      attachmentsJson: JSON.stringify([{ url: `/media/${filename}` }]),
      visibility: "public",
      isLocal: 1,
    });
    expect(
      await db.all(
        sql`SELECT r2_key FROM media_staged_references WHERE source_id = ${localNoteApId}`,
      ),
    ).toHaveLength(1);

    // Victim account deletion removes the local Note and reclaims the R2 blob
    // cleanly despite the remote Note remaining in `objects`.
    const deleteRes = await app.fetch(
      authedRequest("/api/actors/me/delete", "POST", "sess-victim"),
      env,
    );
    expect(deleteRes.status).toBe(200);
    expect(blobs.has(r2Key)).toBe(false);
  });
});

describe("Finding 8: Public-community Stories enforce members-only read access everywhere", () => {
  test("denies anonymous and non-member viewers across canViewerReadObjectFull, GET /api/posts/:id, replies, /ap/objects/:id, communityReadableApIds, and postReadAdmissionSql", async () => {
    const { db } = await createTestDb();
    const env = makeEnv(db);
    const app = createYurucommuBackendApp();

    const author = await createActor(db, env, {
      username: "alice",
      name: "Alice",
      takosUserId: "local:alice",
      role: "owner",
    });
    const member = await createActor(db, env, {
      username: "bob",
      name: "Bob",
      takosUserId: "local:bob",
      role: "member",
    });
    const outsider = await createActor(db, env, {
      username: "mallory",
      name: "Mallory",
      takosUserId: "local:mallory",
      role: "member",
    });
    await seedSession(db, env, author.apId, "sess-alice");
    await seedSession(db, env, member.apId, "sess-bob");
    await seedSession(db, env, outsider.apId, "sess-mallory");

    const communityApId = `${APP_URL}/ap/groups/publictown`;
    await db.insert(communities).values({
      apId: communityApId,
      preferredUsername: "publictown",
      name: "Public Town",
      inbox: `${communityApId}/inbox`,
      outbox: `${communityApId}/outbox`,
      followersUrl: `${communityApId}/followers`,
      visibility: "public",
      postPolicy: "anyone",
      publicKeyPem: "pub",
      privateKeyPem: "priv",
      createdBy: author.apId,
    });
    await db.insert(communityMembers).values([
      { communityApId, actorApId: author.apId, role: "owner" },
      { communityApId, actorApId: member.apId, role: "member" },
    ]);

    const storyId = "pub-comm-story-1";
    const storyApId = `${APP_URL}/ap/objects/${storyId}`;
    const endTime = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    await db.insert(objects).values({
      apId: storyApId,
      type: "Story",
      attributedTo: author.apId,
      content: "members-only story caption",
      attachmentsJson: JSON.stringify({
        attachment: {
          url: "https://cdn.example/s.jpg",
          mediaType: "image/jpeg",
        },
      }),
      visibility: "public",
      communityApId,
      endTime,
      isLocal: 1,
    });

    const noteId = "pub-comm-note-1";
    const noteApId = `${APP_URL}/ap/objects/${noteId}`;
    await db.insert(objects).values({
      apId: noteApId,
      type: "Note",
      attributedTo: author.apId,
      content: "public community note",
      visibility: "public",
      communityApId,
      isLocal: 1,
    });

    const storyObj = {
      apId: storyApId,
      type: "Story",
      attributedTo: author.apId,
      visibility: "public",
      toJson: "[]",
      ccJson: "[]",
      audienceJson: "[]",
      communityApId,
      endTime,
    };

    // 1. Direct helper checks
    expect(await canViewerReadObjectFull(db, storyObj, null)).toBe(false);
    expect(await canViewerReadObjectFull(db, storyObj, outsider.apId)).toBe(
      false,
    );
    expect(await canViewerReadObjectFull(db, storyObj, member.apId)).toBe(true);
    expect(await canViewerReadObjectFull(db, storyObj, author.apId)).toBe(true);

    // 2. communityReadableApIds denies outsider/anon for Story while admitting member/author and public Note.
    const batch = [
      {
        apId: storyApId,
        type: "Story",
        attributedTo: author.apId,
        communityApId,
      },
      {
        apId: noteApId,
        type: "Note",
        attributedTo: author.apId,
        communityApId,
      },
    ];
    expect(await communityReadableApIds(db, batch, null)).toEqual(
      new Set([noteApId]),
    );
    expect(await communityReadableApIds(db, batch, outsider.apId)).toEqual(
      new Set([noteApId]),
    );
    expect(await communityReadableApIds(db, batch, member.apId)).toEqual(
      new Set([storyApId, noteApId]),
    );

    // 3. HTTP endpoints: GET /api/posts/:id, GET /api/posts/:id/replies, GET /ap/objects/:id
    for (const path of [
      `/api/posts/${encodeURIComponent(storyApId)}`,
      `/api/posts/${encodeURIComponent(storyApId)}/replies`,
    ]) {
      expect(
        (await app.fetch(new Request(`${APP_URL}${path}`), env)).status,
      ).toBe(404);
      expect(
        (await app.fetch(authedRequest(path, "GET", "sess-mallory"), env))
          .status,
      ).toBe(404);
      expect(
        (await app.fetch(authedRequest(path, "GET", "sess-bob"), env)).status,
      ).toBe(200);
    }

    expect(
      (
        await app.fetch(
          new Request(`${APP_URL}/ap/objects/${storyId}`, {
            headers: { Accept: "application/activity+json" },
          }),
          env,
        )
      ).status,
    ).toBe(404);

    // Positive control: public community Note remains readable anonymously.
    expect(
      (
        await app.fetch(
          new Request(`${APP_URL}/api/posts/${encodeURIComponent(noteApId)}`),
          env,
        )
      ).status,
    ).toBe(200);

    // 4. postReadAdmissionSql revokes member's admission once removed from community_members.
    let capturedAdmission: PostReadAdmission | null = null;
    expect(
      await canViewerReadObjectFull(db, storyObj, member.apId, (admission) => {
        capturedAdmission = admission;
      }),
    ).toBe(true);
    expect(capturedAdmission).not.toBeNull();
    expect(capturedAdmission!.community?.memberCommunity).toBe(communityApId);

    const beforeLeave = await db
      .select({ ok: sql<number>`1` })
      .from(sql`(SELECT 1)`)
      .where(postReadAdmissionSql(capturedAdmission!))
      .all();
    expect(beforeLeave).toHaveLength(1);

    await db
      .delete(communityMembers)
      .where(
        and(
          eq(communityMembers.communityApId, communityApId),
          eq(communityMembers.actorApId, member.apId),
        ),
      );
    const afterLeave = await db
      .select({ ok: sql<number>`1` })
      .from(sql`(SELECT 1)`)
      .where(postReadAdmissionSql(capturedAdmission!))
      .all();
    expect(afterLeave).toHaveLength(0);
  });
});

describe("Finding 10: HTTP logout, session rotation, and account deletion revoke live streams", () => {
  class FakeStorage {
    private readonly map = new Map<string, unknown>();
    async get<T>(key: string) {
      return this.map.get(key) as T | undefined;
    }
    async put(key: string, value: unknown) {
      this.map.set(key, value);
    }
    async delete(key: string) {
      return this.map.delete(key);
    }
    async list<T>(options?: { prefix?: string }) {
      const out = new Map<string, T>();
      for (const [k, v] of this.map) {
        if (!options?.prefix || k.startsWith(options.prefix)) {
          out.set(k, v as T);
        }
      }
      return out;
    }
  }

  class TrackingSocket {
    readonly frames: unknown[] = [];
    closed = false;
    private attachment: unknown = null;
    send(data: string) {
      this.frames.push(JSON.parse(data));
    }
    close() {
      this.closed = true;
    }
    serializeAttachment(v: unknown) {
      this.attachment = v;
    }
    deserializeAttachment() {
      return this.attachment;
    }
  }

  function createRealtimeNamespace() {
    const instances = new Map<
      string,
      { streamDo: RealtimeStreamDO; sockets: TrackingSocket[] }
    >();
    const getOrCreate = (actorApId: string) => {
      let entry = instances.get(actorApId);
      if (!entry) {
        const sockets: TrackingSocket[] = [];
        const streamDo = new RealtimeStreamDO({
          storage: new FakeStorage(),
          acceptWebSocket(ws: TrackingSocket) {
            sockets.push(ws);
          },
          getWebSockets() {
            return sockets.filter((s) => !s.closed);
          },
        } as never);
        entry = { streamDo, sockets };
        instances.set(actorApId, entry);
      }
      return entry;
    };
    const namespace = {
      idFromName: (actorApId: string) => actorApId,
      get: (actorApId: string) => ({
        fetch: (input: RequestInfo | URL, init?: RequestInit) => {
          const req =
            input instanceof Request ? input : new Request(input, init);
          return getOrCreate(actorApId).streamDo.fetch(req);
        },
      }),
    } as unknown as DurableObjectNamespace;
    return { namespace, getOrCreate };
  }

  function createCallNamespace() {
    const instances = new Map<string, { sockets: TrackingSocket[] }>();
    const namespace = {
      idFromName: (actorApId: string) => actorApId,
      get: (actorApId: string) => ({
        fetch: (input: RequestInfo | URL, init?: RequestInit) => {
          let entry = instances.get(actorApId);
          if (!entry) {
            entry = { sockets: [] };
            instances.set(actorApId, entry);
          }
          const state = {
            storage: new FakeStorage(),
            acceptWebSocket: () => {},
            getWebSockets: () =>
              entry!.sockets.filter((socket) => !socket.closed),
          };
          const callDo = new CallSignalingDurableObject(
            state as never,
            {} as never,
          );
          const request =
            input instanceof Request ? input : new Request(input, init);
          return callDo.fetch(request);
        },
      }),
    } as unknown as DurableObjectNamespace;
    return {
      namespace,
      getOrCreate: (actorApId: string) => {
        let entry = instances.get(actorApId);
        if (!entry) {
          entry = { sockets: [] };
          instances.set(actorApId, entry);
        }
        return entry;
      },
    };
  }

  test("logout, account switch, and account deletion revoke tickets and close live sockets while leaving unrelated sessions open", async () => {
    const { db } = await createTestDb();
    const { namespace, getOrCreate } = createRealtimeNamespace();
    const calls = createCallNamespace();
    const env = makeEnv(db, {
      REALTIME_STREAM: namespace,
      CALL_SIGNALING: calls.namespace,
    });
    const app = createYurucommuBackendApp();

    const owner = await createActor(db, env, {
      username: "alice",
      name: "Alice",
      takosUserId: "local:alice",
      role: "owner",
    });
    const sub = await createActor(db, env, {
      username: "alice_alt",
      name: "Alice Alt",
      takosUserId: "local:alice_alt",
      role: "member",
      ownerActorApId: owner.apId,
    });
    const exp = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const sess1Key = await seedSession(db, env, owner.apId, "raw-sess-1", exp);
    const sess2Key = await seedSession(db, env, owner.apId, "raw-sess-2", exp);

    // Mint tickets via HTTP route for both sessions.
    const t1Res = await app.fetch(
      authedRequest("/api/realtime/ticket", "POST", "raw-sess-1"),
      env,
    );
    expect(t1Res.status).toBe(200);
    const { ticket: ticket1 } = (await t1Res.json()) as { ticket: string };

    const t2Res = await app.fetch(
      authedRequest("/api/realtime/ticket", "POST", "raw-sess-2"),
      env,
    );
    expect(t2Res.status).toBe(200);
    const { ticket: ticket2 } = (await t2Res.json()) as { ticket: string };

    // Attach two simulated live sockets for sess1 and sess2.
    const entry = getOrCreate(owner.apId);
    const sock1 = new TrackingSocket();
    sock1.serializeAttachment({
      sessionKey: sess1Key,
      expiresAtMs: Date.parse(exp),
    });
    const sock2 = new TrackingSocket();
    sock2.serializeAttachment({
      sessionKey: sess2Key,
      expiresAtMs: Date.parse(exp),
    });
    entry.sockets.push(sock1, sock2);
    const callEntry = calls.getOrCreate(owner.apId);
    const callSock1 = new TrackingSocket();
    callSock1.serializeAttachment({
      sessionKey: sess1Key,
      expiresAtMs: Date.parse(exp),
    });
    const callSock2 = new TrackingSocket();
    callSock2.serializeAttachment({
      sessionKey: sess2Key,
      expiresAtMs: Date.parse(exp),
    });
    callEntry.sockets.push(callSock1, callSock2);

    // 1. Logout sess1 -> closes sock1 & revokes ticket1; sock2 stays open.
    const logoutRes = await app.fetch(
      authedRequest("/api/auth/logout", "POST", "raw-sess-1"),
      env,
    );
    expect(logoutRes.status).toBe(200);
    expect(sock1.closed).toBe(true);
    expect(sock2.closed).toBe(false);
    expect(callSock1.closed).toBe(true);
    expect(callSock2.closed).toBe(false);

    // Redeeming revoked ticket1 fails with 401.
    const ticket1Upgrade = await app.fetch(
      new Request(
        `${APP_URL}/api/realtime/socket?actor=${encodeURIComponent(owner.apId)}&ticket=${encodeURIComponent(ticket1)}`,
        { headers: { Upgrade: "websocket" } },
      ),
      env,
    );
    expect(ticket1Upgrade.status).toBe(401);

    // 2. Account switch on sess2 rotates sess2 -> closes sock2 & revokes ticket2.
    const switchRes = await app.fetch(
      authedRequest("/api/auth/switch", "POST", "raw-sess-2", {
        ap_id: sub.apId,
      }),
      env,
    );
    expect(switchRes.status).toBe(200);
    expect(sock2.closed).toBe(true);
    expect(callSock2.closed).toBe(true);
    const ticket2Upgrade = await app.fetch(
      new Request(
        `${APP_URL}/api/realtime/socket?actor=${encodeURIComponent(owner.apId)}&ticket=${encodeURIComponent(ticket2)}`,
        { headers: { Upgrade: "websocket" } },
      ),
      env,
    );
    expect(ticket2Upgrade.status).toBe(401);

    // 3. Account deletion revokes all remaining sockets on the deleted actor.
    const sess3Key = await seedSession(db, env, owner.apId, "raw-sess-3", exp);
    const sock3 = new TrackingSocket();
    sock3.serializeAttachment({
      sessionKey: sess3Key,
      expiresAtMs: Date.parse(exp),
    });
    entry.sockets.push(sock3);
    const callSock3 = new TrackingSocket();
    callSock3.serializeAttachment({
      sessionKey: sess3Key,
      expiresAtMs: Date.parse(exp),
    });
    callEntry.sockets.push(callSock3);
    const delRes = await app.fetch(
      authedRequest("/api/actors/me/delete", "POST", "raw-sess-3"),
      env,
    );
    expect(delRes.status).toBe(200);
    expect(sock3.closed).toBe(true);
    expect(callSock3.closed).toBe(true);
  });
});

describe("Finding 11: POST /ap/rtc/signal canonicalizes envelope.from before operator blocklist check", () => {
  test("silently drops non-canonical envelope.from variants from an operator-blocked actor while delivering canonical signals from unblocked peers", async () => {
    const { db } = await createTestDb();
    const delivered: Array<{ target: string; body: Record<string, unknown> }> =
      [];
    const signalingNamespace = {
      idFromName: (target: string) => target,
      get: (target: string) => ({
        fetch: async (_url: RequestInfo | URL, init?: RequestInit) => {
          const parsed = JSON.parse(String(init?.body ?? "{}")) as Record<
            string,
            unknown
          >;
          delivered.push({ target, body: parsed });
          return new Response(null, { status: 204 });
        },
      }),
    } as unknown as DurableObjectNamespace;
    const env = makeEnv(db, { CALL_SIGNALING: signalingNamespace });
    const app = createYurucommuBackendApp();

    const localTarget = await createActor(db, env, {
      username: "alice",
      name: "Alice",
      takosUserId: "local:alice",
      role: "owner",
    });

    const malloryCanonical = "https://peer.example/users/mallory";
    const malloryKeys = await generateKeyPair();
    const friendCanonical = "https://peer.example/users/friend";
    const friendKeys = await generateKeyPair();

    // Operator blocks Mallory by canonical actor AP ID (domain is NOT blocked).
    await db.insert(blockedActors).values({
      actorApId: malloryCanonical,
      reason: "harassment",
    });
    await seedCachedRemoteActor(
      db,
      malloryCanonical,
      "mallory",
      malloryKeys.publicKeyPem,
    );
    await seedCachedRemoteActor(
      db,
      friendCanonical,
      "friend",
      friendKeys.publicKeyPem,
    );

    const signalUrl = `${APP_URL}/ap/rtc/signal`;
    const bypassVariants = [
      "https://peer.example/users/./mallory",
      "https://peer.example/users/mallory?",
      "https://peer.example/users\\mallory",
      "https://peer.example:0443/users/mallory",
    ];

    for (const variant of bypassVariants) {
      const body = JSON.stringify({
        v: 1,
        type: "offer",
        callId: `call-${crypto.randomUUID()}`,
        from: variant,
        to: localTarget.apId,
        ts: Date.now(),
        ttlMs: 30_000,
        sdp: "v=0\r\n",
        media: { audio: true, video: false },
      });
      const headers = await signRequest(
        malloryKeys.privateKeyPem,
        `${malloryCanonical}#main-key`,
        "POST",
        signalUrl,
        body,
      );
      const res = await app.fetch(
        new Request(signalUrl, {
          method: "POST",
          headers: {
            ...headers,
            "Content-Type": "application/json",
            "Content-Length": contentLengthHeader(body),
          },
          body,
        }),
        env,
      );
      expect(res.status).toBe(204);
    }
    expect(delivered).toHaveLength(0);

    // Positive control: unblocked friend delivers with canonical `from`.
    const okBody = JSON.stringify({
      v: 1,
      type: "offer",
      callId: `call-${crypto.randomUUID()}`,
      from: "https://PEER.EXAMPLE:443/users/friend/",
      to: localTarget.apId,
      ts: Date.now(),
      ttlMs: 30_000,
      sdp: "v=0\r\n",
      media: { audio: true, video: false },
    });
    const okHeaders = await signRequest(
      friendKeys.privateKeyPem,
      `${friendCanonical}#main-key`,
      "POST",
      signalUrl,
      okBody,
    );
    const okRes = await app.fetch(
      new Request(signalUrl, {
        method: "POST",
        headers: {
          ...okHeaders,
          "Content-Type": "application/json",
          "Content-Length": contentLengthHeader(okBody),
        },
        body: okBody,
      }),
      env,
    );
    expect(okRes.status).toBe(204);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]!.body.from).toBe(friendCanonical);
  });
});
