import { expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";

import {
  accountDeletions,
  activities,
  actors,
  mediaBlobDeletionClaims,
  mediaBlobDeletionJobs,
  mediaUploads,
  objects,
  sessions,
  type Database,
} from "../../../db/index.ts";
import { createYurucommuBackendApp } from "../../public.ts";
import { resumeAbandonedAccountDeletions } from "../../lib/account-deletion-lifecycle.ts";
import { hashSessionIdForEnv } from "../../lib/crypto.ts";
import { createActor } from "../../routes/auth-helpers.ts";
import type { Env } from "../../types.ts";
import type { ObjectStore } from "../../runtime/types.ts";
import { createTestDb } from "../helpers/d1-semantics.ts";

const APP_URL = "https://yuru.test";
const SESSION_SALT = "account-deletion-lifecycle-test-salt";
const PASSWORD = "account-deletion-lifecycle-test-password";

function canonicalKey(label: string): string {
  const digest = [...new TextEncoder().encode(label)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("")
    .padEnd(64, "0");
  return `uploads/${digest}.jpg`;
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function memoryKv() {
  const values = new Map<string, string>();
  return {
    async get(key: string) {
      return values.get(key) ?? null;
    },
    async put(key: string, value: string) {
      values.set(key, value);
    },
    async delete(key: string) {
      values.delete(key);
    },
  };
}

function queue() {
  return {
    async send() {},
    async sendBatch() {},
  };
}

function objectStore(
  remove: (keys: readonly string[]) => Promise<void>,
): ObjectStore {
  return {
    async put() {},
    async get() {
      return null;
    },
    async delete(key: string | readonly string[]) {
      await remove(typeof key === "string" ? [key] : key);
    },
  } as unknown as ObjectStore;
}

function envFor(db: Database, media?: ObjectStore): Env {
  return {
    APP_URL,
    DB_INSTANCE: db,
    KV: memoryKv(),
    DELIVERY_QUEUE: queue(),
    DELIVERY_DLQ: queue(),
    MEDIA: media,
    AUTH_PASSWORD_HASH: PASSWORD,
    YURUCOMMU_SESSION_HASH_SALT: SESSION_SALT,
  } as unknown as Env;
}

function appFor() {
  return createYurucommuBackendApp({ singleOwner: true });
}

async function seedSession(
  db: Database,
  memberId: string,
  rawId: string,
): Promise<void> {
  const env = envFor(db);
  const id = await hashSessionIdForEnv(env, rawId);
  await db.insert(sessions).values({
    id,
    memberId,
    accessToken: id,
    expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
    provider: null,
  });
}

function cookieRequest(
  path: string,
  method: string,
  rawSessionId: string,
  body?: unknown,
): Request {
  const headers = new Headers({
    cookie: `session=${rawSessionId}`,
    origin: APP_URL,
  });
  if (body !== undefined) headers.set("content-type", "application/json");
  return new Request(`${APP_URL}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function seedOwner(db: Database) {
  return createActor(db, envFor(db), {
    username: "lifecycle-owner",
    name: "Lifecycle owner",
    takosUserId: "password:lifecycle-owner",
    role: "owner",
  });
}

async function seedUpload(db: Database, actorApId: string, id: string) {
  await db.insert(mediaUploads).values({
    id,
    r2Key: canonicalKey(id),
    uploaderApId: actorApId,
    contentType: "image/jpeg",
    size: 1,
  });
}

async function actorState(db: Database, apId: string) {
  return db
    .select({
      deletedAt: actors.deletedAt,
      preferredUsername: actors.preferredUsername,
      name: actors.name,
    })
    .from(actors)
    .where(eq(actors.apId, apId))
    .get();
}

async function outboundDeleteIntents(db: Database, apId: string) {
  return db
    .select({ apId: activities.apId })
    .from(activities)
    .where(
      and(
        eq(activities.actorApId, apId),
        eq(activities.type, "Delete"),
        eq(activities.direction, "outbound"),
      ),
    );
}

test("reserved deletion excludes a second teardown, new accounts, writes, and login", async () => {
  const { db } = await createTestDb();
  const owner = await seedOwner(db);
  const rawSessionId = "lifecycle-overlap-session";
  await seedSession(db, owner.apId, rawSessionId);
  await seedUpload(db, owner.apId, "overlap-owner-media");

  const enteredStorageDelete = deferred<readonly string[]>();
  const releaseStorageDelete = deferred();
  let storageCalls = 0;
  const media = objectStore(async (keys) => {
    storageCalls += 1;
    if (storageCalls === 1) {
      enteredStorageDelete.resolve(keys);
      await releaseStorageDelete.promise;
    }
  });
  const app = appFor();
  const env = envFor(db, media);
  let firstDelete: Promise<Response> | undefined;

  try {
    firstDelete = Promise.resolve(
      app.fetch(
        cookieRequest("/api/actors/me/delete", "POST", rawSessionId),
        env,
      ),
    );
    expect(await enteredStorageDelete.promise).toEqual([
      canonicalKey("overlap-owner-media"),
    ]);

    const concurrentDelete = await app.fetch(
      cookieRequest("/api/actors/me/delete", "POST", rawSessionId),
      env,
    );
    expect(concurrentDelete.status).toBe(409);
    expect(await outboundDeleteIntents(db, owner.apId)).toHaveLength(1);

    const accountCreation = await app.fetch(
      cookieRequest("/api/auth/accounts", "POST", rawSessionId, {
        username: "during-deletion",
      }),
      env,
    );
    expect(accountCreation.status).toBe(409);
    expect(
      await db
        .select({ apId: actors.apId })
        .from(actors)
        .where(eq(actors.preferredUsername, "during-deletion")),
    ).toHaveLength(0);

    const profileWrite = await app.fetch(
      cookieRequest("/api/actors/me", "PUT", rawSessionId, {
        name: "Should not be written",
      }),
      env,
    );
    expect(profileWrite.status).toBe(409);
    expect((await actorState(db, owner.apId))?.preferredUsername).toBe(
      "lifecycle-owner",
    );
    expect((await actorState(db, owner.apId))?.name).toBe("Lifecycle owner");

    const beforeLogin = await db
      .select({ id: sessions.id })
      .from(sessions)
      .where(eq(sessions.memberId, owner.apId));
    const login = await app.fetch(
      new Request(`${APP_URL}/api/auth/login`, {
        method: "POST",
        headers: { origin: APP_URL, "content-type": "application/json" },
        body: JSON.stringify({ password: PASSWORD }),
      }),
      env,
    );
    expect(login.status).toBe(409);
    expect(
      await db
        .select({ id: sessions.id })
        .from(sessions)
        .where(eq(sessions.memberId, owner.apId)),
    ).toEqual(beforeLogin);
  } finally {
    releaseStorageDelete.resolve();
    if (firstDelete) await firstDelete;
  }
});

test("storage failure preserves every actor and session for deletion retry only", async () => {
  const { db } = await createTestDb();
  const owner = await seedOwner(db);
  const first = await createActor(db, envFor(db), {
    username: "lifecycle-first",
    name: "First profile",
    takosUserId: "local:lifecycle-first",
    role: "member",
    ownerActorApId: owner.apId,
  });
  const second = await createActor(db, envFor(db), {
    username: "lifecycle-second",
    name: "Second profile",
    takosUserId: "local:lifecycle-second",
    role: "member",
    ownerActorApId: owner.apId,
  });
  const rawSessionId = "lifecycle-retry-session";
  await seedSession(db, owner.apId, rawSessionId);
  await seedUpload(db, owner.apId, "retry-owner-media");
  await seedUpload(db, first.apId, "retry-first-media");
  await seedUpload(db, second.apId, "retry-second-media");
  for (const [actor, uploadId] of [
    [owner, "retry-owner-media"],
    [first, "retry-first-media"],
    [second, "retry-second-media"],
  ] as const) {
    await db
      .update(actors)
      .set({
        iconUrl: `/media/${canonicalKey(uploadId).slice("uploads/".length)}`,
      })
      .where(eq(actors.apId, actor.apId));
  }

  let shouldFail = true;
  const deletedKeys: string[] = [];
  const sourceStatesAtDelete: {
    iconUrl: string | null;
    headerUrl: string | null;
  }[] = [];
  const actorByKey = new Map([
    [canonicalKey("retry-owner-media"), owner.apId],
    [canonicalKey("retry-first-media"), first.apId],
    [canonicalKey("retry-second-media"), second.apId],
  ]);
  const media = objectStore(async (keys) => {
    deletedKeys.push(...keys);
    for (const key of keys) {
      const apId = actorByKey.get(key);
      if (!apId) continue;
      const source = await db
        .select({ iconUrl: actors.iconUrl, headerUrl: actors.headerUrl })
        .from(actors)
        .where(eq(actors.apId, apId))
        .get();
      if (source) sourceStatesAtDelete.push(source);
    }
    if (shouldFail && keys.includes(canonicalKey("retry-second-media"))) {
      shouldFail = false;
      throw new Error("fixture storage failure");
    }
  });
  const app = appFor();
  const env = envFor(db, media);
  const deleteRequest = () =>
    app.fetch(
      cookieRequest("/api/actors/me/delete", "POST", rawSessionId),
      env,
    );

  const failed = await deleteRequest();
  expect(failed.status).toBe(500);
  expect(sourceStatesAtDelete).toHaveLength(3);
  expect(
    sourceStatesAtDelete.every(
      (source) => !source.iconUrl && !source.headerUrl,
    ),
  ).toBe(true);
  expect((await actorState(db, owner.apId))?.deletedAt).toBeNull();
  expect((await actorState(db, first.apId))?.deletedAt).toBeNull();
  expect((await actorState(db, second.apId))?.deletedAt).toBeNull();
  expect(await db.select().from(mediaUploads)).toHaveLength(0);
  expect(await db.select().from(mediaBlobDeletionJobs)).toHaveLength(1);
  expect(await db.select().from(mediaBlobDeletionClaims)).toHaveLength(3);
  expect(
    await db
      .select({ id: sessions.id })
      .from(sessions)
      .where(eq(sessions.memberId, owner.apId)),
  ).toHaveLength(1);

  const currentUser = await app.fetch(
    cookieRequest("/api/auth/me", "GET", rawSessionId),
    env,
  );
  expect(currentUser.status).toBe(409);
  const profileWrite = await app.fetch(
    cookieRequest("/api/actors/me", "PUT", rawSessionId, {
      name: "Still blocked",
    }),
    env,
  );
  expect(profileWrite.status).toBe(409);

  const retry = await deleteRequest();
  expect(retry.status).toBe(200);
  for (const apId of [owner.apId, first.apId, second.apId]) {
    expect((await actorState(db, apId))?.deletedAt).toBeTruthy();
    expect(await outboundDeleteIntents(db, apId)).toHaveLength(1);
  }
  expect(
    await db
      .select({ id: sessions.id })
      .from(sessions)
      .where(eq(sessions.memberId, owner.apId)),
  ).toHaveLength(0);
  expect(deletedKeys).toContain(canonicalKey("retry-second-media"));
  expect(await db.select().from(mediaBlobDeletionJobs)).toHaveLength(0);
});

test("live foreign media reference keeps the owner deletion reserved", async () => {
  const { db } = await createTestDb();
  const owner = await seedOwner(db);
  const foreign = await createActor(db, envFor(db), {
    username: "live-media-ref-owner",
    name: "Live reference owner",
    takosUserId: "local:live-media-ref-owner",
    role: "member",
  });
  const rawSessionId = "lifecycle-live-media-reference-session";
  await seedSession(db, owner.apId, rawSessionId);
  await seedUpload(db, owner.apId, "foreign-reference-media");
  const r2Key = canonicalKey("foreign-reference-media");
  const objectApId = `${APP_URL}/ap/objects/live-foreign-media-reference`;
  await db.insert(objects).values({
    apId: objectApId,
    type: "Note",
    attributedTo: foreign.apId,
    content: "Retains the shared blob",
    attachmentsJson: JSON.stringify([
      { url: `/media/${r2Key.slice("uploads/".length)}`, r2_key: r2Key },
    ]),
    isLocal: 1,
  });
  let storageCalls = 0;
  const env = envFor(
    db,
    objectStore(async () => {
      storageCalls += 1;
    }),
  );

  const response = await appFor().fetch(
    cookieRequest("/api/actors/me/delete", "POST", rawSessionId),
    env,
  );

  expect(response.status).toBe(500);
  expect((await actorState(db, owner.apId))?.deletedAt).toBeNull();
  expect(await db.select().from(mediaUploads)).toHaveLength(1);
  expect(await db.select().from(mediaBlobDeletionJobs)).toHaveLength(1);
  expect(await db.select().from(mediaBlobDeletionClaims)).toHaveLength(0);
  expect(storageCalls).toBe(0);
  expect(
    await db.select().from(actors).where(eq(actors.apId, owner.apId)),
  ).toHaveLength(1);
});

test("owner deletion completes for legacy ownership sets larger than the account cap", async () => {
  const { db } = await createTestDb();
  const owner = await seedOwner(db);
  const rawSessionId = "lifecycle-large-set-session";
  await seedSession(db, owner.apId, rawSessionId);

  // The HTTP creation route caps new profiles at 20. Legacy data may exceed
  // that value, so exercise the persisted owner relation directly.
  const legacyProfiles = Array.from({ length: 23 }, (_, index) => {
    const username = `legacy-profile-${index}`;
    const apId = `${APP_URL}/ap/users/${username}`;
    return {
      apId,
      type: "Person",
      preferredUsername: username,
      inbox: `${apId}/inbox`,
      outbox: `${apId}/outbox`,
      followersUrl: `${apId}/followers`,
      followingUrl: `${apId}/following`,
      publicKeyPem: "legacy-public-key",
      privateKeyPem: "legacy-private-key",
      takosUserId: `local:${username}`,
      role: "member",
      ownerActorApId: owner.apId,
    };
  });
  for (let offset = 0; offset < legacyProfiles.length; offset += 5) {
    await db.insert(actors).values(legacyProfiles.slice(offset, offset + 5));
  }

  const response = await appFor().fetch(
    cookieRequest("/api/actors/me/delete", "POST", rawSessionId),
    envFor(db),
  );
  expect(response.status).toBe(200);
  for (const profile of legacyProfiles) {
    expect((await actorState(db, profile.apId))?.deletedAt).toBeTruthy();
  }
});

test("permanently failing abandoned deletion backs off instead of resetting to epoch and starving other deletions", async () => {
  const { db } = await createTestDb();
  const owner = await seedOwner(db);
  const wedged = await createActor(db, envFor(db), {
    username: "wedged",
    name: "Wedged",
    takosUserId: "local:wedged",
    role: "member",
  });
  const healthy = await createActor(db, envFor(db), {
    username: "healthy",
    name: "Healthy",
    takosUserId: "local:healthy",
    role: "member",
  });

  // Pin wedged's media upload with a pre-existing foreign local object so its
  // deletion fails permanently until the reference is cleared.
  const pinnedKey = canonicalKey("wedged-pinned-media");
  await db.insert(mediaUploads).values({
    id: "wedged-upload",
    r2Key: pinnedKey,
    uploaderApId: wedged.apId,
    contentType: "image/jpeg",
    size: 64,
  });
  await db.insert(objects).values({
    apId: `${APP_URL}/ap/objects/foreign-pin-for-wedged`,
    type: "Note",
    attributedTo: owner.apId,
    content: "foreign reference",
    attachmentsJson: JSON.stringify([{ url: `/media/${pinnedKey.slice(8)}` }]),
    visibility: "public",
    isLocal: 1,
  });

  // Trigger wedged's deletion (fails and remains reserved) and seed healthy's
  // abandoned deletion with an expired lease slightly newer than wedged.
  await seedSession(db, wedged.apId, "wedged-sess");
  await seedSession(db, healthy.apId, "healthy-sess");
  const env = envFor(
    db,
    objectStore(async () => {}),
  );
  const failRes = await appFor().fetch(
    cookieRequest("/api/actors/me/delete", "POST", "wedged-sess"),
    env,
  );
  expect(failRes.status).toBe(500);

  // Put healthy into an abandoned deletion state as well by injecting a one-shot
  // storage failure during interactive deletion, then expiring both leases.
  let failHealthyOnce = true;
  const healthyKey = canonicalKey("healthy-media");
  await db.insert(mediaUploads).values({
    id: "healthy-upload",
    r2Key: healthyKey,
    uploaderApId: healthy.apId,
    contentType: "image/jpeg",
    size: 64,
  });
  const healthyFailRes = await appFor().fetch(
    cookieRequest("/api/actors/me/delete", "POST", "healthy-sess"),
    envFor(
      db,
      objectStore(async () => {
        if (failHealthyOnce) {
          failHealthyOnce = false;
          throw new Error("transient storage outage");
        }
      }),
    ),
  );
  expect(healthyFailRes.status).toBe(500);

  // Order wedged BEFORE healthy by leaseExpiresAt so wedged is processed first.
  await db
    .update(accountDeletions)
    .set({ leaseExpiresAt: "2025-01-01T00:00:00.000Z" })
    .where(eq(accountDeletions.rootActorApId, wedged.apId));
  await db
    .update(accountDeletions)
    .set({ leaseExpiresAt: "2025-01-02T00:00:00.000Z" })
    .where(eq(accountDeletions.rootActorApId, healthy.apId));

  const beforeResume = Date.now();
  await expect(resumeAbandonedAccountDeletions(env, 2)).rejects.toThrow();

  // Healthy completed in the same pass despite wedged failing first.
  expect((await actorState(db, healthy.apId))?.deletedAt).toBeTruthy();
  const remaining = await db.select().from(accountDeletions);
  expect(remaining).toHaveLength(1);
  expect(remaining[0]!.rootActorApId).toBe(wedged.apId);
  // Wedged's lease was backed off into the future (not reset to 1970 epoch).
  expect(Date.parse(remaining[0]!.leaseExpiresAt)).toBeGreaterThan(
    beforeResume + 60_000,
  );

  // Next retention pass immediately succeeds cleanly without being starved.
  expect(await resumeAbandonedAccountDeletions(env, 2)).toBe(0);
});
