import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { stub } from "#test/mock";

import {
  accountDeletions,
  accountDeletionTargets,
  actors,
  mediaUploadAttempts,
  mediaUploads,
  sessions,
  type Database,
} from "../../../db/index.ts";
import { resumeAbandonedAccountDeletions } from "../../lib/account-deletion-lifecycle.ts";
import { hashSessionIdForEnv } from "../../lib/crypto.ts";
import { createYurucommuBackendApp } from "../../public.ts";
import { createActor } from "../../routes/auth-helpers.ts";
import type { ObjectStore } from "../../runtime/types.ts";
import type { Env } from "../../types.ts";
import { createTestDb } from "../helpers/d1-semantics.ts";
import {
  accessTokenInfo,
  CLIENT_ID,
  createSignedInDb,
  ISSUER,
  SUBJECT,
} from "../helpers/oidc-person.ts";

const APP_URL = "https://test.local";
const OWN = `hosted/${SUBJECT}/`;

type Hooks = {
  put?: (key: string) => Promise<void> | void;
  list?: (prefix: string) => Promise<void> | void;
  delete?: (keys: readonly string[]) => Promise<void> | void;
};

/** A store in memory. Each hook runs before its operation takes effect. */
function memoryStore(hooks: Hooks = {}) {
  const files = new Map<string, string>();
  const lists: string[] = [];
  const deletes: (readonly string[])[] = [];
  const store = {
    async put(key, value) {
      await hooks.put?.(key);
      files.set(key, await new Response(value as BodyInit).text());
    },
    async get(key) {
      const value = files.get(key);
      return value === undefined
        ? null
        : { key, body: new Blob([value]).stream() };
    },
    async delete(key) {
      const keys = typeof key === "string" ? [key] : key;
      await hooks.delete?.(keys);
      deletes.push(keys);
      for (const one of keys) files.delete(one);
    },
    async list(prefix, limit) {
      await hooks.list?.(prefix);
      lists.push(prefix);
      const keys = [...files.keys()].filter((key) => key.startsWith(prefix));
      return { keys: keys.slice(0, limit), complete: keys.length <= limit };
    },
  } satisfies ObjectStore;
  const seed = (...keys: string[]) => {
    for (const key of keys) files.set(key, key);
  };
  return { store, files, lists, deletes, seed, keys: () => [...files.keys()] };
}

function envFor(db: Database, media?: ObjectStore): Env {
  const values = new Map<string, string>();
  const queue = { async send() {}, async sendBatch() {} };
  return {
    APP_URL,
    DB_INSTANCE: db,
    MEDIA: media,
    DELIVERY_QUEUE: queue,
    DELIVERY_DLQ: queue,
    KV: {
      async get(key: string) {
        return values.get(key) ?? null;
      },
      async put(key: string, value: string) {
        values.set(key, value);
      },
      async delete(key: string) {
        values.delete(key);
      },
    },
    YURUCOMMU_SESSION_HASH_SALT: "hosted-deletion-test-salt",
    OIDC_ISSUER_URL: ISSUER,
    OIDC_CLIENT_ID: CLIENT_ID,
    OIDC_CLIENT_SECRET: "takos-secret",
  } as unknown as Env;
}

async function findPerson(db: Database) {
  const person = await db
    .select()
    .from(actors)
    .where(eq(actors.takosUserId, `takos:${SUBJECT}`))
    .get();
  if (!person) throw new Error("missing fixture person");
  return person;
}

/**
 * Sign in, and return the request for the deletion of that account. A reserved
 * account accepts no new session, so a retry uses the same one.
 */
async function signIn(db: Database, memberId: string) {
  const env = envFor(db);
  const rawId = crypto.randomUUID();
  const id = await hashSessionIdForEnv(env, rawId);
  await db.insert(sessions).values({
    id,
    memberId,
    accessToken: id,
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    provider: null,
  });
  return async (media: ObjectStore): Promise<number> => {
    const response = await createYurucommuBackendApp().fetch(
      new Request(`${APP_URL}/api/actors/me/delete`, {
        method: "POST",
        headers: { cookie: `session=${rawId}`, origin: APP_URL },
      }),
      envFor(db, media),
    );
    return response.status;
  };
}

async function deploy(
  db: Database,
  media: ObjectStore,
  files: readonly { path: string; content?: string }[] = [
    { path: "index.html" },
    { path: "assets/app.js" },
  ],
  beforeBody: () => Promise<void> = async () => {},
  waitUntil: (promise: Promise<unknown>) => void = () => {},
) {
  const introspect = stub(globalThis, "fetch", () =>
    Promise.resolve(Response.json(accessTokenInfo())),
  );
  try {
    return await createYurucommuBackendApp().fetch(
      new Request(`${APP_URL}/api/apps/demo/deploy`, {
        method: "POST",
        headers: {
          Authorization: "Bearer service-token",
          "Content-Type": "application/json",
        },
        body: new ReadableStream<Uint8Array>(
          {
            async pull(controller) {
              await beforeBody();
              const body = {
                files: files.map((file) => ({
                  content: btoa(file.path),
                  ...file,
                })),
              };
              controller.enqueue(
                new TextEncoder().encode(JSON.stringify(body)),
              );
              controller.close();
            },
          },
          { highWaterMark: 0 },
        ),
      }),
      envFor(db, media),
      { waitUntil, passThroughOnException() {}, props: {} },
    );
  } finally {
    introspect.restore();
  }
}

/** The account is still there, with its plan, so the deletion can go on. */
async function expectReserved(db: Database) {
  expect((await findPerson(db)).deletedAt).toBeNull();
  expect(await db.select().from(accountDeletions)).toHaveLength(1);
}

async function expectDeleted(db: Database, apId: string) {
  const actor = await db
    .select({ deletedAt: actors.deletedAt })
    .from(actors)
    .where(eq(actors.apId, apId))
    .get();
  expect(actor?.deletedAt).toBeTruthy();
  expect(await db.select().from(accountDeletions)).toHaveLength(0);
}

test("deleting an account removes the apps it deployed and nothing beside them", async () => {
  const db = await createSignedInDb();
  const person = await findPerson(db);
  const deleteAccount = await signIn(db, person.apId);
  const media = memoryStore();
  const beside = [
    `hosted/${SUBJECT}x/demo/index.html`,
    `hosted/${SUBJECT.slice(0, -1)}/demo/index.html`,
    `hosted/${SUBJECT}`,
    `uploads/${OWN}demo/index.html`,
  ];
  media.seed(...beside, `${OWN}older/index.html`);
  const response = await deploy(db, media.store);
  expect(response.status).toBe(200);
  const { url } = (await response.json()) as { url: string };
  const serve = () =>
    createYurucommuBackendApp().fetch(
      new Request(url),
      envFor(db, media.store),
    );
  expect((await serve()).status).toBe(200);

  expect(await deleteAccount(media.store)).toBe(200);
  await expectDeleted(db, person.apId);
  expect(media.keys()).toEqual(beside);
  expect((await serve()).status).toBe(404);
  expect(new Set(media.lists)).toEqual(new Set([OWN]));
});

test("a deletion that stopped between two pages removes the rest when it is repeated", async () => {
  const db = await createSignedInDb();
  const person = await findPerson(db);
  const deleteAccount = await signIn(db, person.apId);
  let calls = 0;
  const media = memoryStore({
    delete: () => {
      calls += 1;
      if (calls === 2) throw new Error("storage temporarily unavailable");
    },
  });
  media.seed(...Array.from({ length: 250 }, (_, i) => `${OWN}demo/${i}.txt`));

  expect(await deleteAccount(media.store)).toBe(500);
  expect(media.keys()).toHaveLength(150);
  await expectReserved(db);

  expect(await deleteAccount(media.store)).toBe(200);
  expect(media.keys()).toEqual([]);
  await expectDeleted(db, person.apId);
});

test("a listing that fails keeps the account reserved", async () => {
  const db = await createSignedInDb();
  const person = await findPerson(db);
  const deleteAccount = await signIn(db, person.apId);
  let fail = true;
  const media = memoryStore({
    list: () => {
      if (fail) throw new Error("storage temporarily unavailable");
    },
  });
  media.seed(`${OWN}demo/index.html`);

  expect(await deleteAccount(media.store)).toBe(500);
  await expectReserved(db);
  fail = false;
  expect(await deleteAccount(media.store)).toBe(200);
  expect(media.keys()).toEqual([]);
});

test("an upload that cannot be removed does not keep hosted files public", async () => {
  const db = await createSignedInDb();
  const person = await findPerson(db);
  const deleteAccount = await signIn(db, person.apId);
  await db.insert(mediaUploads).values({
    id: "unsupported",
    r2Key: "uploads/legacy key with spaces.jpg",
    uploaderApId: person.apId,
    contentType: "image/jpeg",
    size: 1,
  });
  const media = memoryStore();
  media.seed(`${OWN}demo/index.html`);

  expect(await deleteAccount(media.store)).toBe(500);
  await expectReserved(db);
  expect(media.keys()).toEqual([]);
});

test("one run removes a bounded number of files and retention continues", async () => {
  const db = await createSignedInDb();
  const person = await findPerson(db);
  const deleteAccount = await signIn(db, person.apId);
  const media = memoryStore();
  media.seed(...Array.from({ length: 1_100 }, (_, i) => `${OWN}demo/${i}.txt`));

  expect(await deleteAccount(media.store)).toBe(409);
  expect(media.keys()).toHaveLength(600);
  expect(Math.max(...media.deletes.map((keys) => keys.length))).toBe(100);
  await expectReserved(db);

  const resume = () => resumeAbandonedAccountDeletions(envFor(db, media.store));
  await expect(resume()).rejects.toThrow("Account deletion is in progress");
  expect(media.keys()).toHaveLength(100);
  await expectReserved(db);
  // Retention waits before the next attempt.
  expect(await resume()).toBe(0);
  await db
    .update(accountDeletions)
    .set({ leaseExpiresAt: new Date(0).toISOString() });
  expect(await resume()).toBe(1);
  expect(media.keys()).toEqual([]);
  await expectDeleted(db, person.apId);
});

test("a worker that lost its lease deletes no hosted file", async () => {
  const db = await createSignedInDb();
  const person = await findPerson(db);
  const deleteAccount = await signIn(db, person.apId);
  const media = memoryStore({
    list: async () => {
      await db.update(accountDeletions).set({ workerToken: "successor" });
    },
  });
  media.seed(`${OWN}demo/index.html`);

  expect(await deleteAccount(media.store)).toBe(409);
  expect(media.lists).toEqual([OWN]);
  expect(media.keys()).toEqual([`${OWN}demo/index.html`]);
});

test("a target that an older version completed still loses its hosted files", async () => {
  const db = await createSignedInDb();
  const person = await findPerson(db);
  await db.insert(accountDeletions).values({
    id: "older",
    rootActorApId: person.apId,
    rootPublicKeyPem: person.publicKeyPem,
    workerToken: "older-worker",
    leaseExpiresAt: new Date(0).toISOString(),
  });
  await db.insert(accountDeletionTargets).values({
    actorApId: person.apId,
    operationId: "older",
    publicKeyPem: person.publicKeyPem,
    followersUrl: person.followersUrl,
    deleteActivityApId: `${APP_URL}/ap/activities/older-delete`,
    cascadeComplete: true,
  });
  const media = memoryStore();
  media.seed(`${OWN}demo/index.html`);

  expect(await resumeAbandonedAccountDeletions(envFor(db, media.store))).toBe(
    1,
  );
  expect(media.keys()).toEqual([]);
  await expectDeleted(db, person.apId);
});

test.each([
  "password:owner",
  `local:${SUBJECT}`,
  `google:${SUBJECT}`,
  "takos:",
  "takos:.",
  "takos:..",
  "takos:a/b",
  "takos:takos:a",
])("an account of %j has no hosted files to remove", async (takosUserId) => {
  const { db } = await createTestDb();
  const media = memoryStore();
  const actor = await createActor(db, envFor(db), {
    username: "other",
    name: "Other",
    takosUserId,
    role: "owner",
  });
  const kept = ["hosted/a/b/x", "hosted//x", `${OWN}demo/x`, "hosted/owner/x"];
  media.seed(...kept);

  expect(await (await signIn(db, actor.apId))(media.store)).toBe(200);
  expect(media.lists).toEqual([]);
  expect(media.keys()).toEqual(kept);
});

test("deleting a sub-account keeps the apps of the person who owns it", async () => {
  const db = await createSignedInDb();
  const person = await findPerson(db);
  const deleteAccount = await signIn(db, person.apId);
  const media = memoryStore();
  media.seed(`${OWN}demo/index.html`);
  const child = await createActor(db, envFor(db), {
    username: "persona",
    name: "Persona",
    takosUserId: "local:persona",
    role: "member",
    ownerActorApId: person.apId,
  });

  expect(await (await signIn(db, child.apId))(media.store)).toBe(200);
  expect(media.keys()).toEqual([`${OWN}demo/index.html`]);
  expect(await deleteAccount(media.store)).toBe(200);
  expect(media.keys()).toEqual([]);
});

test("a store that lists other keys has none of them deleted", async () => {
  const db = await createSignedInDb();
  const person = await findPerson(db);
  const deleteAccount = await signIn(db, person.apId);
  const media = memoryStore();
  media.seed(`${OWN}demo/index.html`, `hosted/${SUBJECT}x/demo/index.html`);
  media.store.list = async () => ({ keys: media.keys(), complete: true });

  expect(await deleteAccount(media.store)).toBe(500);
  expect(media.keys()).toHaveLength(2);
  await expectReserved(db);
});

test("a store that cannot list accepts no app and does not stop a deletion", async () => {
  const db = await createSignedInDb();
  const person = await findPerson(db);
  const deleteAccount = await signIn(db, person.apId);
  const media = memoryStore();
  const { list: _list, ...store } = media.store;

  const refused = await deploy(db, store);
  expect(refused.status).toBe(503);
  expect(await refused.json()).toMatchObject({
    error: "object_storage_unavailable",
  });
  expect(media.keys()).toEqual([]);

  expect(await deleteAccount(store)).toBe(200);
  await expectDeleted(db, person.apId);
});

test("a deletion waits for a deploy that is still writing", async () => {
  const db = await createSignedInDb();
  const person = await findPerson(db);
  const deleteAccount = await signIn(db, person.apId);
  const writing = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const media = memoryStore({
    put: async (key) => {
      if (!key.endsWith("index.html")) return;
      writing.resolve();
      await release.promise;
    },
  });
  const background: Promise<unknown>[] = [];
  const deploying = deploy(db, media.store, undefined, undefined, (promise) => {
    background.push(promise);
  });
  try {
    await writing.promise;
    // The runtime finishes the request and its deploy even if the client
    // goes away.
    expect(background).toHaveLength(2);
    expect(await deleteAccount(media.store)).toBe(409);
    await expectReserved(db);
  } finally {
    release.resolve();
  }
  expect((await deploying).status).toBe(200);
  expect(await db.select().from(mediaUploadAttempts)).toHaveLength(0);

  // The reservation outlives the deploy, so no other one can start.
  expect((await deploy(db, media.store)).status).toBe(409);
  expect(await deleteAccount(media.store)).toBe(200);
  expect(media.keys()).toEqual([]);
  await expectDeleted(db, person.apId);
});

test("a deploy that was admitted before the deletion writes nothing after it", async () => {
  const db = await createSignedInDb();
  const person = await findPerson(db);
  const deleteAccount = await signIn(db, person.apId);
  const media = memoryStore();
  let deletion: number | undefined;
  const response = await deploy(db, media.store, undefined, async () => {
    deletion = await deleteAccount(media.store);
  });
  expect(deletion).toBe(200);
  expect(response.status).toBe(409);
  expect(media.keys()).toEqual([]);
});

test("a deploy that fails does not hold the deletion back", async () => {
  const db = await createSignedInDb();
  const person = await findPerson(db);
  const deleteAccount = await signIn(db, person.apId);
  const media = memoryStore({
    put: (key) => {
      if (key.endsWith("b.txt")) throw new Error("storage full");
    },
  });
  // One unusable file refuses the whole request before anything is written.
  const invalid = await deploy(db, media.store, [
    { path: "a.txt" },
    { path: "../b.txt" },
  ]);
  expect(invalid.status).toBe(400);
  expect(media.keys()).toEqual([]);

  const failed = await deploy(db, media.store, [
    { path: "a.txt" },
    { path: "b.txt" },
  ]);
  expect(failed.status).toBe(500);
  expect(media.keys()).toEqual([`${OWN}demo/a.txt`]);
  expect(await db.select().from(mediaUploadAttempts)).toHaveLength(0);

  expect(await deleteAccount(media.store)).toBe(200);
  expect(media.keys()).toEqual([]);
});
