import { expect, test } from "bun:test";
import { readFile, readdir } from "node:fs/promises";
import { drizzle } from "drizzle-orm/libsql";
import { createClient } from "@libsql/client";
import { Hono } from "hono";

import * as schema from "../../../db/schema.ts";
import type { Database } from "../../../db/index.ts";
import { actorCache, actors, follows } from "../../../db/index.ts";
import type { Actor, Env, Variables } from "../../types.ts";
import { blockDomain } from "../../lib/blocklist.ts";
import { admitSessionRequest } from "../../lib/account-deletion-admission.ts";
import { createTestDb } from "../helpers/d1-semantics.ts";
import recommendationsRoute from "../../routes/recommendations.ts";

// Audit #8 finding #5 (privacy parity): the friends-of-friends recommendation
// panel must hide private/locked (is_private = 1) accounts, matching every other
// actor-discovery surface (search.actors / takos-tools). Otherwise a locked
// account's handle/name/icon leaks to anyone sharing a follow-of-follows path.

const APP_URL = "https://yuru.test";
const localApId = (u: string) => `${APP_URL}/ap/users/${u}`;

async function freshDb(): Promise<Database> {
  const client = createClient({ url: ":memory:" });
  const root = new URL("../../../../migrations/", import.meta.url);
  const files = (await readdir(root)).filter((f) => f.endsWith(".sql")).sort();
  for (const f of files) {
    await client.executeMultiple(await readFile(new URL(f, root), "utf8"));
  }
  return drizzle(client, { schema }) as unknown as Database;
}

async function insertActor(db: Database, username: string, isPrivate = 0) {
  const apId = localApId(username);
  await db.insert(actors).values({
    apId,
    type: "Person",
    preferredUsername: username,
    name: username,
    inbox: `${apId}/inbox`,
    outbox: `${apId}/outbox`,
    followersUrl: `${apId}/followers`,
    followingUrl: `${apId}/following`,
    publicKeyPem: "pub",
    privateKeyPem: "priv",
    isPrivate,
  });
  return apId;
}

async function follow(db: Database, follower: string, following: string) {
  await db.insert(follows).values({
    followerApId: follower,
    followingApId: following,
    status: "accepted",
    acceptedAt: new Date().toISOString(),
  });
}

function viewerActor(apId: string): Actor {
  return {
    ap_id: apId,
    type: "Person",
    preferred_username: "viewer",
    role: "owner",
    is_private: 0,
    follower_count: 0,
    following_count: 0,
    post_count: 0,
  } as unknown as Actor;
}

test("recommendations exclude private/locked accounts but keep public ones", async () => {
  const db = await freshDb();
  const viewer = await insertActor(db, "viewer");
  const mid = await insertActor(db, "mid");
  const pub = await insertActor(db, "pubrec");
  const locked = await insertActor(db, "lockedrec", 1); // is_private = 1

  // viewer -> mid -> {pub, locked}: both pub and locked are friends-of-friends.
  await follow(db, viewer, mid);
  await follow(db, mid, pub);
  await follow(db, mid, locked);

  const app = new Hono<{ Bindings: Env; Variables: Variables }>();
  app.use("*", async (c, next) => {
    c.set("db", db);
    c.set("actor", viewerActor(viewer));
    await next();
  });
  app.route("/", recommendationsRoute);

  const res = await app.fetch(new Request(`${APP_URL}/users`), {
    APP_URL,
    DB_INSTANCE: db,
  } as unknown as Env);
  expect(res.status).toBe(200);
  const body = (await res.json()) as { users: Array<{ ap_id: string }> };
  const ids = body.users.map((u) => u.ap_id);
  expect(ids).toContain(pub);
  expect(ids).not.toContain(locked);
});

test("session-admitted recommendations keep public candidates and exclude private and operator-blocked actors", async () => {
  const { db } = await createTestDb();
  const viewer = await insertActor(db, "guarded-viewer");
  const mid = await insertActor(db, "guarded-mid");
  const pub = await insertActor(db, "guarded-public");
  const locked = await insertActor(db, "guarded-private", 1);
  const remote = "https://allowed.example/users/public";
  const blocked = "https://blocked.example/users/hidden";
  for (const apId of [remote, blocked]) {
    await db.insert(actorCache).values({
      apId,
      preferredUsername: "remote",
      name: "Remote candidate",
      inbox: `${apId}/inbox`,
      rawJson: JSON.stringify({ id: apId, type: "Person" }),
    });
  }
  await follow(db, viewer, mid);
  for (const candidate of [pub, locked, remote, blocked]) {
    await follow(db, mid, candidate);
  }
  await blockDomain(db, "blocked.example", "defederated");

  const app = new Hono<{ Bindings: Env; Variables: Variables }>();
  app.use("*", async (c, next) => {
    c.set("db", db);
    c.set("actor", viewerActor(viewer));
    await admitSessionRequest(c, next);
  });
  app.route("/api/recommendations", recommendationsRoute);

  const res = await app.fetch(
    new Request(`${APP_URL}/api/recommendations/users`),
    { APP_URL, DB_INSTANCE: db } as unknown as Env,
  );
  expect(res.status).toBe(200);
  const body = (await res.json()) as {
    users: Array<{ ap_id: string; mutual_count: number }>;
  };
  expect(body.users.map((user) => user.ap_id).sort()).toEqual(
    [pub, remote].sort(),
  );
  expect(body.users.every((user) => user.mutual_count === 1)).toBe(true);
});

test("recommendations are not derived from accounts whose following list is owner-only", async () => {
  const { db } = await createTestDb();
  const viewer = await insertActor(db, "graph-viewer");
  const openMid = await insertActor(db, "graph-open");
  const lockedMid = await insertActor(db, "graph-locked", 1);
  const staleMid = await insertActor(db, "graph-stale-cache");
  const lockedRemote = "https://remote.example/users/locked";
  const openRemote = "https://remote.example/users/open";
  for (const [apId, locked] of [
    [lockedRemote, true],
    [openRemote, false],
    // The local row is authoritative over a stale cached copy.
    [lockedMid, false],
    [staleMid, true],
  ] as const) {
    await db.insert(actorCache).values({
      apId,
      preferredUsername: "remote",
      name: "Remote",
      inbox: `${apId}/inbox`,
      rawJson: JSON.stringify({
        id: apId,
        type: "Person",
        manuallyApprovesFollowers: locked,
      }),
    });
  }
  const shared = await insertActor(db, "graph-shared");
  const viaLocked = await insertActor(db, "graph-via-locked");
  const viaLockedRemote = await insertActor(db, "graph-via-locked-remote");
  const viaOpenRemote = await insertActor(db, "graph-via-open-remote");
  const viaStale = await insertActor(db, "graph-via-stale");

  for (const mid of [openMid, lockedMid, staleMid, lockedRemote, openRemote]) {
    await follow(db, viewer, mid);
  }
  await follow(db, openMid, shared);
  await follow(db, lockedMid, shared);
  await follow(db, lockedRemote, shared);
  await follow(db, lockedMid, viaLocked);
  await follow(db, lockedRemote, viaLockedRemote);
  await follow(db, openRemote, viaOpenRemote);
  await follow(db, staleMid, viaStale);

  const app = new Hono<{ Bindings: Env; Variables: Variables }>();
  app.use("*", async (c, next) => {
    c.set("db", db);
    c.set("actor", viewerActor(viewer));
    await admitSessionRequest(c, next);
  });
  app.route("/api/recommendations", recommendationsRoute);

  const res = await app.fetch(
    new Request(`${APP_URL}/api/recommendations/users`),
    { APP_URL, DB_INSTANCE: db } as unknown as Env,
  );
  expect(res.status).toBe(200);
  const body = (await res.json()) as {
    users: Array<{ ap_id: string; mutual_count: number }>;
  };
  // Neither the candidates nor the mutual count reveal a withheld edge.
  expect(
    Object.fromEntries(body.users.map((u) => [u.ap_id, u.mutual_count])),
  ).toEqual({ [shared]: 1, [viaOpenRemote]: 1, [viaStale]: 1 });
});

test("recommendations exclude an actor on an operator-blocked domain", async () => {
  const db = await freshDb();
  const viewer = await insertActor(db, "blocked-viewer");
  const mid = await insertActor(db, "blocked-mid");
  const allowed = await insertActor(db, "blocked-allowed");
  const blocked = "https://node.blocked.example/users/hidden";
  await db.insert(actorCache).values({
    apId: blocked,
    preferredUsername: "hidden",
    name: "Hidden Remote",
    inbox: `${blocked}/inbox`,
    rawJson: JSON.stringify({ id: blocked, type: "Person" }),
  });

  await follow(db, viewer, mid);
  await follow(db, mid, allowed);
  await follow(db, mid, blocked);
  await blockDomain(db, "blocked.example", "defederated");

  const app = new Hono<{ Bindings: Env; Variables: Variables }>();
  app.use("*", async (c, next) => {
    c.set("db", db);
    c.set("actor", viewerActor(viewer));
    await next();
  });
  app.route("/", recommendationsRoute);

  const res = await app.fetch(new Request(`${APP_URL}/users`), {
    APP_URL,
    DB_INSTANCE: db,
  } as unknown as Env);
  expect(res.status).toBe(200);
  const body = (await res.json()) as { users: Array<{ ap_id: string }> };
  expect(body.users.map((user) => user.ap_id)).toEqual([allowed]);
});

test("recommendations reflect an operator block immediately after an earlier read", async () => {
  const db = await freshDb();
  const viewer = await insertActor(db, "stale-block-viewer");
  const mid = await insertActor(db, "stale-block-mid");
  const allowed = await insertActor(db, "stale-block-allowed");
  const blocked = "https://remote.stale-block.example/users/hidden";
  await db.insert(actorCache).values({
    apId: blocked,
    preferredUsername: "hidden",
    name: "Hidden Remote",
    inbox: `${blocked}/inbox`,
    rawJson: JSON.stringify({ id: blocked, type: "Person" }),
  });

  await follow(db, viewer, mid);
  await follow(db, mid, allowed);
  await follow(db, mid, blocked);

  const app = new Hono<{ Bindings: Env; Variables: Variables }>();
  app.use("*", async (c, next) => {
    c.set("db", db);
    c.set("actor", viewerActor(viewer));
    await next();
  });
  app.route("/", recommendationsRoute);

  const before = await app.fetch(new Request(`${APP_URL}/users`), {
    APP_URL,
    DB_INSTANCE: db,
  } as unknown as Env);
  expect(before.status).toBe(200);
  expect(
    ((await before.json()) as { users: Array<{ ap_id: string }> }).users.map(
      (user) => user.ap_id,
    ),
  ).toContain(blocked);

  await blockDomain(db, "stale-block.example", "defederated");

  const after = await app.fetch(new Request(`${APP_URL}/users`), {
    APP_URL,
    DB_INSTANCE: db,
  } as unknown as Env);
  expect(after.status).toBe(200);
  expect(
    ((await after.json()) as { users: Array<{ ap_id: string }> }).users.map(
      (user) => user.ap_id,
    ),
  ).toEqual([allowed]);
});

test("recommendations stay non-fatal when the optional query fails", async () => {
  const viewer = localApId("unstable-viewer");
  const app = new Hono<{ Bindings: Env; Variables: Variables }>();
  app.use("*", async (c, next) => {
    c.set("db", {
      all: async () => {
        throw new Error("simulated recommendation storage failure");
      },
    } as unknown as Database);
    c.set("actor", viewerActor(viewer));
    await next();
  });
  app.route("/", recommendationsRoute);

  const res = await app.fetch(new Request(`${APP_URL}/users`), {
    APP_URL,
  } as unknown as Env);
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ users: [] });
});
