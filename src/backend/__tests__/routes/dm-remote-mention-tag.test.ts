import { expect, test } from "bun:test";
/**
 * Regression test for #27 (DM Mention tag): a DM sent to a remote recipient
 * must include a `tag: [{ type: 'Mention', href, name: '@user@domain' }]` on
 * both the Create activity and the embedded Note so Mastodon-class servers
 * surface the DM as a notification. The recipient stays addressed in `to`.
 *
 * Exercises the real route handler against an in-memory libsql database with
 * production migrations applied, then inspects the stored outbound activity.
 */

import { Hono } from "hono";

import { eq } from "drizzle-orm";
import type { Database } from "../../../db/index.ts";
import { createTestDb } from "../helpers/d1-semantics.ts";
import {
  actorCache,
  activities,
  actors,
  deliveryResolutions,
  objectRecipients,
  objects,
} from "../../../db/index.ts";
import type { Actor, Env, Variables } from "../../types.ts";
import { getConversationId } from "../../lib/dm-conversation-id.ts";
import dmRoutes from "../../routes/dm/messages.ts";

const APP_URL = "https://yuru.test";

async function freshDb(): Promise<Database> {
  return (await createTestDb()).db;
}

function localApId(username: string): string {
  return `${APP_URL}/ap/users/${username}`;
}

async function insertLocalActor(
  db: Database,
  username: string,
): Promise<string> {
  const apId = localApId(username);
  await db.insert(actors).values({
    apId,
    type: "Person",
    preferredUsername: username,
    inbox: `${apId}/inbox`,
    outbox: `${apId}/outbox`,
    followersUrl: `${apId}/followers`,
    followingUrl: `${apId}/following`,
    publicKeyPem: "pub",
    privateKeyPem: "priv",
  });
  return apId;
}

async function insertCachedRemoteActor(
  db: Database,
  apId: string,
  preferredUsername: string | null,
): Promise<void> {
  await db.insert(actorCache).values({
    apId,
    type: "Person",
    preferredUsername,
    inbox: `${apId}/inbox`,
    rawJson: JSON.stringify({ id: apId, type: "Person" }),
  });
}

function fakeActor(apId: string, username: string): Actor {
  return {
    ap_id: apId,
    type: "Person",
    preferred_username: username,
    name: null,
    summary: null,
    icon_url: null,
    header_url: null,
    inbox: `${apId}/inbox`,
    outbox: `${apId}/outbox`,
    followers_url: `${apId}/followers`,
    following_url: `${apId}/following`,
    public_key_pem: "pub",
    private_key_pem: "priv",
    takos_user_id: null,
    follower_count: 0,
    following_count: 0,
    post_count: 0,
    is_private: 0,
    role: "member",
    created_at: new Date().toISOString(),
  };
}

function appWith(
  db: Database,
  actor: Actor | null,
): Hono<{ Bindings: Env; Variables: Variables }> {
  const app = new Hono<{ Bindings: Env; Variables: Variables }>();
  app.use("*", async (c, next) => {
    c.set("db", db);
    c.set("actor", actor);
    await next();
  });
  app.route("/", dmRoutes);
  return app;
}

function envFor(db: Database): Env {
  // No DELIVERY_QUEUE binding: enqueueDeliveryToActor degrades gracefully.
  return { APP_URL, DB_INSTANCE: db } as unknown as Env;
}

async function sendDmTo(
  db: Database,
  senderApId: string,
  recipientApId: string,
): Promise<Response> {
  const app = appWith(db, fakeActor(senderApId, "sender"));
  return app.fetch(
    new Request(
      `${APP_URL}/user/${encodeURIComponent(recipientApId)}/messages`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: "hi there" }),
      },
    ),
    envFor(db),
  );
}

async function outboundCreate(db: Database): Promise<{
  to: string[];
  tag: Array<{ type: string; href: string; name: string }>;
  object: {
    to: string[];
    tag: Array<{ type: string; href: string; name: string }>;
  };
}> {
  const row = await db
    .select({ rawJson: activities.rawJson })
    .from(activities)
    .where(eq(activities.direction, "outbound"))
    .get();
  expect(row).toBeTruthy();
  return JSON.parse(row!.rawJson);
}

test("remote DM Create carries a Mention tag using preferredUsername@host", async () => {
  const db = await freshDb();
  const senderApId = await insertLocalActor(db, "sender");
  const recipientApId = "https://remote.example/users/bob";
  await insertCachedRemoteActor(db, recipientApId, "bob");

  const res = await sendDmTo(db, senderApId, recipientApId);
  expect(res.status).toEqual(201);

  expect(await db.select().from(deliveryResolutions).get()).toMatchObject({
    recipientActorApId: recipientApId,
    status: "pending",
  });

  const create = await outboundCreate(db);

  // Recipient stays addressed in `to` on both Create and Note.
  expect(create.to).toEqual([recipientApId]);
  expect(create.object.to).toEqual([recipientApId]);

  // Mention tag present on both with href = recipient and name = @user@domain.
  const expectedTag = {
    type: "Mention",
    href: recipientApId,
    name: "@bob@remote.example",
  };
  expect(create.tag).toEqual([expectedTag]);
  expect(create.object.tag).toEqual([expectedTag]);
});

test("remote DM Mention falls back to apId-derived handle when no preferredUsername", async () => {
  const db = await freshDb();
  const senderApId = await insertLocalActor(db, "sender");
  const recipientApId = "https://remote.example/users/carol";
  await insertCachedRemoteActor(db, recipientApId, null);

  const res = await sendDmTo(db, senderApId, recipientApId);
  expect(res.status).toEqual(201);

  const create = await outboundCreate(db);
  expect(create.tag).toEqual([
    {
      type: "Mention",
      href: recipientApId,
      name: "@carol@remote.example",
    },
  ]);
});

test("sender can read an outbound remote DM without a local actor FK", async () => {
  const db = await freshDb();
  const senderApId = await insertLocalActor(db, "sender");
  const recipientApId = "https://remote.example/users/bob";
  await insertCachedRemoteActor(db, recipientApId, "bob");

  const sendResponse = await sendDmTo(db, senderApId, recipientApId);
  expect(sendResponse.status).toBe(201);
  const sent = (await sendResponse.json()) as {
    message: { id: string; content: string };
    conversation_id: string;
  };

  // Remote AP-IDs are not local `actors` rows, so the FK-backed
  // object_recipients table must not be used as the sender's ownership proof.
  expect(
    await db
      .select()
      .from(objectRecipients)
      .where(eq(objectRecipients.objectApId, sent.message.id)),
  ).toEqual([]);

  const readResponse = await appWith(db, fakeActor(senderApId, "sender")).fetch(
    new Request(
      `${APP_URL}/user/${encodeURIComponent(recipientApId)}/messages`,
    ),
    envFor(db),
  );
  expect(readResponse.status).toBe(200);
  const read = (await readResponse.json()) as {
    messages: Array<{ id: string; content: string; sender: { ap_id: string } }>;
    conversation_id: string;
  };
  expect(read.messages).toHaveLength(1);
  expect(read.messages[0]).toMatchObject({
    id: sent.message.id,
    content: sent.message.content,
    sender: { ap_id: senderApId },
  });
  expect(read.conversation_id).toBe(sent.conversation_id);
  const otherRecipientApId = "https://remote.example/users/carol";
  await insertCachedRemoteActor(db, otherRecipientApId, "carol");
  const otherThread = await appWith(db, fakeActor(senderApId, "sender")).fetch(
    new Request(
      `${APP_URL}/user/${encodeURIComponent(otherRecipientApId)}/messages`,
    ),
    envFor(db),
  );
  expect(otherThread.status).toBe(200);
  expect((await otherThread.json()).messages).toEqual([]);
  expect(
    await db
      .select({ apId: objects.apId })
      .from(objects)
      .where(eq(objects.apId, sent.message.id)),
  ).toHaveLength(1);
});

test("a local recipient still needs its indexed recipient edge to read an inbound DM", async () => {
  const db = await freshDb();
  const recipientApId = await insertLocalActor(db, "recipient");
  const senderApId = "https://remote.example/users/sender";
  await insertCachedRemoteActor(db, senderApId, "sender");
  const messageId = `${senderApId}/objects/inbound-dm`;
  const conversationId = getConversationId(APP_URL, recipientApId, senderApId);
  await db.insert(objects).values({
    apId: messageId,
    type: "Note",
    attributedTo: senderApId,
    content: "inbound remote DM",
    visibility: "direct",
    toJson: JSON.stringify([recipientApId]),
    conversation: conversationId,
    isLocal: 0,
  });
  const recipientApp = appWith(db, fakeActor(recipientApId, "recipient"));
  const path = `${APP_URL}/user/${encodeURIComponent(senderApId)}/messages`;
  const withoutRecipientEdge = await recipientApp.fetch(
    new Request(path),
    envFor(db),
  );
  expect(withoutRecipientEdge.status).toBe(200);
  expect((await withoutRecipientEdge.json()).messages).toEqual([]);

  await db.insert(objectRecipients).values({
    objectApId: messageId,
    recipientApId: recipientApId,
    type: "to",
  });
  const withRecipientEdge = await recipientApp.fetch(
    new Request(path),
    envFor(db),
  );
  expect(withRecipientEdge.status).toBe(200);
  const received = (await withRecipientEdge.json()) as {
    messages: Array<{ id: string; sender: { ap_id: string } }>;
  };
  expect(received.messages).toHaveLength(1);
  expect(received.messages[0]).toMatchObject({
    id: messageId,
    sender: { ap_id: senderApId },
  });
});

test("pre-upgrade outbound remote DM rows remain readable without rewriting stored data", async () => {
  const db = await freshDb();
  const senderApId = await insertLocalActor(db, "sender");
  const recipientApId = "https://remote.example/users/bob";
  await insertCachedRemoteActor(db, recipientApId, "bob");
  const legacyId = `${APP_URL}/ap/objects/legacy-remote-dm`;
  const conversationId = getConversationId(APP_URL, senderApId, recipientApId);
  const legacyNote = {
    apId: legacyId,
    type: "Note",
    attributedTo: senderApId,
    content: "legacy remote DM",
    visibility: "direct",
    toJson: JSON.stringify([recipientApId]),
    conversation: conversationId,
    published: "2026-01-01T00:00:00.000Z",
    isLocal: 1,
  };
  await db.insert(objects).values(legacyNote);
  const storedBefore = await db
    .select()
    .from(objects)
    .where(eq(objects.apId, legacyId));

  const readResponse = await appWith(db, fakeActor(senderApId, "sender")).fetch(
    new Request(
      `${APP_URL}/user/${encodeURIComponent(recipientApId)}/messages`,
    ),
    envFor(db),
  );
  expect(readResponse.status).toBe(200);
  const read = (await readResponse.json()) as {
    messages: Array<{ id: string; content: string }>;
    conversation_id: string;
  };
  expect(read.messages).toEqual([
    expect.objectContaining({ id: legacyId, content: "legacy remote DM" }),
  ]);
  expect(read.conversation_id).toBe(conversationId);
  expect(
    await db.select().from(objects).where(eq(objects.apId, legacyId)),
  ).toEqual(storedBefore);
  expect(
    await db
      .select()
      .from(objectRecipients)
      .where(eq(objectRecipients.objectApId, legacyId)),
  ).toEqual([]);
});

test("malformed persisted direct-message recipients do not widen sender visibility", async () => {
  const db = await freshDb();
  const senderApId = await insertLocalActor(db, "sender");
  const remoteApId = "https://remote.example/users/bob";
  await insertCachedRemoteActor(db, remoteApId, "bob");
  const malformedId = `${APP_URL}/ap/objects/malformed-remote-dm`;
  await db.insert(objects).values({
    apId: malformedId,
    type: "Note",
    attributedTo: senderApId,
    content: "must stay hidden",
    visibility: "direct",
    toJson: "not-json",
    conversation: getConversationId(APP_URL, senderApId, remoteApId),
    isLocal: 1,
  });

  const readResponse = await appWith(db, fakeActor(senderApId, "sender")).fetch(
    new Request(`${APP_URL}/user/${encodeURIComponent(remoteApId)}/messages`),
    envFor(db),
  );
  expect(readResponse.status).toBe(200);
  const read = (await readResponse.json()) as {
    messages: Array<{ id: string }>;
  };
  expect(read.messages).toEqual([]);
});
