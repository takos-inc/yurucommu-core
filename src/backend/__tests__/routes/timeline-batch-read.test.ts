import { expect, test } from "bun:test";
import type {
  D1Database as NativeD1Database,
  D1Result,
} from "@cloudflare/workers-types";
import type { InArgs, ResultSet } from "@libsql/client";
import { drizzle as drizzleD1 } from "drizzle-orm/d1";
import { drizzle as drizzleLibSql } from "drizzle-orm/libsql";
import { createClient } from "@libsql/client";

import * as schema from "../../../db/schema.ts";
import {
  actorCache,
  actors,
  bookmarks,
  announces,
  likes,
  type Database,
} from "../../../db/index.ts";
import {
  resolveAndFormatPosts,
  selectTimelineRows,
} from "../../lib/timeline-feed-page.ts";
import type { PostFeedRow } from "../../lib/post-feed-fields.ts";

const APP_URL = "https://yuru-batch.test";
const VIEWER = `${APP_URL}/ap/users/viewer`;
const LOCAL = `${APP_URL}/ap/users/shared`;
const CACHED = "https://remote.test/users/shared";
const MIGRATIONS = [
  "0001_init.sql",
  "0002_social_remote_actor_edges.sql",
  "0003_activity_remote_object_edges.sql",
  "0004_blocklist.sql",
  "0008_actor_fields_aka.sql",
  "0009_object_tags.sql",
];

type Lane = "libsql" | "d1";
type BatchProbe = {
  calls: number;
  statements: number[];
  params: number[][];
  nativeCalls: number;
};

function asD1Result(result: ResultSet): D1Result {
  return {
    success: true,
    results: result.rows.map((row) =>
      Object.fromEntries(result.columns.map((column) => [column, row[column]])),
    ),
    meta: {
      changes: result.rowsAffected,
      last_row_id: Number(result.lastInsertRowid ?? 0),
      duration: 0,
      changed_db: result.rowsAffected > 0,
      rows_read: 0,
      rows_written: result.rowsAffected,
      size_after: 0,
    },
  };
}

async function freshDb(
  lane: Lane,
): Promise<{ db: Database; probe: BatchProbe }> {
  const client = createClient({ url: ":memory:" });
  const root = new URL("../../../../migrations/", import.meta.url);
  for (const file of MIGRATIONS) {
    await client.executeMultiple(
      await (
        await import("node:fs/promises")
      ).readFile(new URL(file, root), "utf8"),
    );
  }
  const probe: BatchProbe = {
    calls: 0,
    statements: [],
    params: [],
    nativeCalls: 0,
  };
  let db: Database;
  if (lane === "libsql") {
    db = drizzleLibSql(client, { schema }) as unknown as Database;
  } else {
    const prepared = new WeakMap<
      object,
      { sql: string; args: readonly unknown[] }
    >();
    const prepare = (statement: string, args: readonly unknown[] = []) => {
      const item = {
        bind(...bound: unknown[]) {
          return prepare(statement, bound);
        },
        all: async () =>
          asD1Result(
            await client.execute({ sql: statement, args: args as InArgs }),
          ),
        raw: async () => {
          const result = await client.execute({
            sql: statement,
            args: args as InArgs,
          });
          return result.rows.map((row) =>
            result.columns.map((column) => row[column]),
          );
        },
        run: async () =>
          asD1Result(
            await client.execute({ sql: statement, args: args as InArgs }),
          ),
      };
      prepared.set(item, { sql: statement, args });
      return item;
    };
    const native = {
      prepare(statement: string) {
        return prepare(statement);
      },
      async batch(items: readonly object[]) {
        probe.nativeCalls++;
        const statements = items.map((item) => {
          const value = prepared.get(item);
          if (!value) throw new Error("unknown D1 batch statement");
          return { sql: value.sql, args: value.args as InArgs };
        });
        return (await client.batch(statements)).map(asD1Result);
      },
    } as unknown as NativeD1Database;
    db = drizzleD1(native, { schema }) as unknown as Database;
  }
  const batchDb = db as Database & {
    batch: (items: readonly unknown[]) => Promise<unknown[]>;
  };
  const original = batchDb.batch.bind(db);
  batchDb.batch = async (items) => {
    probe.calls++;
    probe.statements.push(items.length);
    probe.params.push(
      items.map((item) => {
        const query = item as {
          _prepare?: () => { getQuery?: () => { params?: readonly unknown[] } };
        };
        return query._prepare?.().getQuery?.().params?.length ?? -1;
      }),
    );
    return await original(items);
  };
  return { db, probe };
}

function feedRow(apId: string, attributedTo: string): PostFeedRow {
  return {
    apId,
    type: "Note",
    attributedTo,
    content: apId,
    summary: null,
    attachmentsJson: "[]",
    inReplyTo: null,
    visibility: "public",
    communityApId: null,
    likeCount: 0,
    replyCount: 0,
    announceCount: 0,
    published: "2026-12-28T00:00:00.000Z",
    updated: null,
  } as PostFeedRow;
}

async function seedActors(db: Database) {
  await db.insert(actors).values({
    apId: VIEWER,
    type: "Person",
    preferredUsername: "viewer",
    inbox: `${VIEWER}/inbox`,
    outbox: `${VIEWER}/outbox`,
    followersUrl: `${VIEWER}/followers`,
    followingUrl: `${VIEWER}/following`,
    publicKeyPem: "pub",
    privateKeyPem: "priv",
  });
  await db.insert(actors).values({
    apId: LOCAL,
    type: "Person",
    preferredUsername: "local-name",
    name: "Local display",
    inbox: `${LOCAL}/inbox`,
    outbox: `${LOCAL}/outbox`,
    followersUrl: `${LOCAL}/followers`,
    followingUrl: `${LOCAL}/following`,
    publicKeyPem: "pub",
    privateKeyPem: "priv",
  });
  await db.insert(actors).values({
    apId: CACHED,
    type: "Person",
    preferredUsername: "remote-local",
    name: "Remote local row",
    inbox: `${CACHED}/inbox`,
    outbox: `${CACHED}/outbox`,
    followersUrl: `${CACHED}/followers`,
    followingUrl: `${CACHED}/following`,
    publicKeyPem: "pub",
    privateKeyPem: "priv",
  });
  await db.insert(actorCache).values({
    apId: LOCAL,
    type: "Person",
    preferredUsername: "cached-name",
    name: "Cached display",
    inbox: `${LOCAL}/inbox`,
    rawJson: "{}",
  });
  await db.insert(actorCache).values({
    apId: CACHED,
    type: "Person",
    preferredUsername: "remote-name",
    name: "Remote display",
    inbox: `${CACHED}/inbox`,
    rawJson: "{}",
  });
}

for (const lane of ["libsql", "d1"] as const) {
  test(`${lane}: timeline post enrichment is one bounded batch and preserves precedence/interactions`, async () => {
    const { db, probe } = await freshDb(lane);
    await seedActors(db);
    const first = `${APP_URL}/ap/objects/one`;
    const second = `${APP_URL}/ap/objects/two`;
    await db.insert(schema.objects).values([
      { apId: first, attributedTo: LOCAL, content: "one" },
      { apId: second, attributedTo: CACHED, content: "two", isLocal: 0 },
    ]);
    await db.insert(likes).values({ actorApId: VIEWER, objectApId: first });
    await db
      .insert(bookmarks)
      .values({ actorApId: VIEWER, objectApId: second });
    await db.insert(announces).values({ actorApId: VIEWER, objectApId: first });

    const result = await resolveAndFormatPosts(
      db,
      [
        feedRow(first, LOCAL),
        feedRow(first, LOCAL), // duplicate object/author ids are collapsed for lookup
        feedRow(second, CACHED),
        feedRow(
          `${APP_URL}/ap/objects/missing-author`,
          "https://missing.test/a",
        ),
      ],
      VIEWER,
    );

    expect(probe.calls).toBe(1);
    expect(probe.statements).toEqual([5]);
    expect(result).toHaveLength(4);
    expect((result[0]?.author as { name: string }).name).toBe("Local display");
    expect(result[0]).toMatchObject({
      liked: true,
      bookmarked: false,
      reposted: true,
    });
    expect(result[1]).toMatchObject({ liked: true, reposted: true });
    expect(result[2]).toMatchObject({
      bookmarked: true,
      liked: false,
      reposted: false,
    });
    expect(result[2]?.author).toMatchObject({ name: "Remote local row" });
    expect(result[3]?.author).toMatchObject({ name: null, icon_url: null });
    expect(probe.params[0]?.every((count) => count <= 91)).toBe(true);
    if (lane === "d1") expect(probe.nativeCalls).toBe(1);
  });

  test(`${lane}: guest and empty pages avoid interaction queries`, async () => {
    const { db, probe } = await freshDb(lane);
    await seedActors(db);
    const result = await resolveAndFormatPosts(
      db,
      [feedRow(`${APP_URL}/ap/objects/guest`, LOCAL)],
      "",
    );
    expect(result[0]).toMatchObject({
      liked: false,
      bookmarked: false,
      reposted: false,
    });
    expect(probe.calls).toBe(1);
    expect(probe.statements).toEqual([2]);
    expect(probe.nativeCalls).toBe(lane === "d1" ? 1 : 0);

    probe.calls = 0;
    await expect(resolveAndFormatPosts(db, [], VIEWER)).resolves.toEqual([]);
    expect(probe.calls).toBe(0);
  });

  test(`${lane}: the 90-row boundary stays one batch with at most 91 binds per statement`, async () => {
    const { db, probe } = await freshDb(lane);
    const rows = Array.from({ length: 90 }, (_, index) =>
      feedRow(
        `${APP_URL}/ap/objects/${index}`,
        `https://authors.test/${index}`,
      ),
    );
    const result = await resolveAndFormatPosts(db, rows, VIEWER);
    expect(result).toHaveLength(90);
    expect(probe.calls).toBe(1);
    expect(probe.statements).toEqual([5]);
    expect(probe.params[0]?.every((count) => count <= 91)).toBe(true);
    expect(probe.params[0]).toContain(91); // viewer id + 90 object ids
    if (lane === "d1") expect(probe.nativeCalls).toBe(1);
  });

  test(`${lane}: over a hundred authors and posts are bounded and preserve order`, async () => {
    const { db, probe } = await freshDb(lane);
    const posts = Array.from({ length: 101 }, (_, i) =>
      feedRow(`${APP_URL}/posts/${i}`, `https://authors.test/${i}`),
    );
    const rows = await resolveAndFormatPosts(db, posts, VIEWER);
    expect(rows.map((row) => row.ap_id)).toEqual(
      posts.map((post) => post.apId),
    );
    expect(probe.statements).toEqual([5, 5]);
    expect(probe.params.flat().every((count) => count <= 91)).toBe(true);
  });

  test(`${lane}: enrichment leaves ordered page boundaries intact`, async () => {
    const { db, probe } = await freshDb(lane);
    await seedActors(db);
    await db.insert(schema.objects).values(
      [0, 1, 2].map((index) => ({
        apId: `${APP_URL}/ap/objects/page-${index}`,
        attributedTo: LOCAL,
        content: `page ${index}`,
        published: `2026-12-28T00:00:0${index}.000Z`,
      })),
    );
    const firstPage = await selectTimelineRows(db, [], 2, 0);
    expect(firstPage).toHaveLength(3);
    const firstPosts = await resolveAndFormatPosts(
      db,
      firstPage.slice(0, 2),
      "",
    );
    expect(firstPosts.map((post) => post.ap_id)).toEqual([
      `${APP_URL}/ap/objects/page-2`,
      `${APP_URL}/ap/objects/page-1`,
    ]);
    const secondPage = await selectTimelineRows(db, [], 2, 2);
    const secondPosts = await resolveAndFormatPosts(
      db,
      secondPage.slice(0, 2),
      "",
    );
    expect(secondPosts.map((post) => post.ap_id)).toEqual([
      `${APP_URL}/ap/objects/page-0`,
    ]);
    expect(probe.calls).toBe(2);
    expect(probe.statements).toEqual([2, 2]);
  });
}

test("an adapter without batch keeps the existing parallel read path", async () => {
  const { db } = await freshDb("libsql");
  const withoutBatch = new Proxy(db as object, {
    get(target, key, receiver) {
      if (key === "batch") return undefined;
      const value = Reflect.get(target, key, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as Database;
  const result = await resolveAndFormatPosts(
    withoutBatch,
    [feedRow(`${APP_URL}/ap/objects/fallback`, "https://missing.test/a")],
    "",
  );
  expect(result).toHaveLength(1);
  expect(result[0]).toMatchObject({
    liked: false,
    bookmarked: false,
    reposted: false,
  });
});

test("a partial batch result is never retried or presented as an empty feed", async () => {
  const { db } = await freshDb("libsql");
  let calls = 0;
  const incomplete = new Proxy(db, {
    get(target, key, receiver) {
      if (key === "batch")
        return async () => {
          calls++;
          return [[], []];
        };
      return Reflect.get(target, key, receiver);
    },
  });
  await expect(
    resolveAndFormatPosts(
      incomplete,
      [feedRow(`${APP_URL}/post`, LOCAL)],
      VIEWER,
    ),
  ).rejects.toThrow("Incomplete timeline lookup");
  expect(calls).toBe(1);
});
