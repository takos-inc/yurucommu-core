import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import {
  accountDeletions,
  accountDeletionTargets,
  actors,
  objectRecipients,
  objects,
} from "../../db/index.ts";
import { canViewerReadObjectFull } from "../lib/post-visibility.ts";
import { createTestDb, readMigration } from "./helpers/d1-semantics.ts";

const MIGRATION = "0044_former_recipient_names.sql";
const id = (name: string) => `https://instance.example.test/ap/users/${name}`;
const REMOTE = "https://remote.example.test/users/peer";

async function fixture() {
  const { db, client } = await createTestDb({
    through: "0043_takosumi_oidc_issuer.sql",
  });
  const account = (name: string, createdAt: string, deletedAt?: string) => ({
    apId: id(name),
    preferredUsername: name,
    inbox: `${id(name)}/inbox`,
    outbox: `${id(name)}/outbox`,
    followersUrl: `${id(name)}/followers`,
    followingUrl: `${id(name)}/following`,
    publicKeyPem: `public-${name}`,
    privateKeyPem: "private",
    createdAt,
    deletedAt,
  });
  await db.insert(actors).values([
    account("author", "2026-01-01T00:00:00.000Z"),
    account("steady", "2026-01-01T00:00:00.000Z"),
    // Reused in place: the row kept the first holder's creation time.
    account("revived", "2026-01-01T00:00:00.000Z"),
    // Registered again after the old row had been removed.
    account("recreated", "2026-06-01T00:00:00.000Z"),
    account("gone", "2026-01-01T00:00:00.000Z", "2026-05-01T00:00:00.000Z"),
  ]);
  return { db, client };
}

const note = (
  name: string,
  to: string[],
  more: Partial<typeof objects.$inferInsert> = {},
) => ({
  apId: `https://instance.example.test/ap/objects/${name}`,
  attributedTo: id("author"),
  content: name,
  visibility: "direct",
  conversation: `conversation-${name}`,
  toJson: JSON.stringify(to),
  published: "2026-03-01T00:00:00.000Z",
  ...more,
});

test("0044 closes earlier messages to a reused name and keeps everything else", async () => {
  const { db, client } = await fixture();
  try {
    const rows = [
      note("old-dm", [id("revived")]),
      note("old-recreated-dm", [id("recreated")]),
      note("old-mention", [`${id("author")}/followers`], {
        visibility: "followers",
        conversation: null,
        ccJson: JSON.stringify([id("steady"), id("recreated"), REMOTE]),
      }),
      note("current-dm", [id("revived")]),
      note("steady-dm", [id("steady")]),
      note("steady-direct-post", [id("steady")], { conversation: null }),
      note("to-remote", [REMOTE]),
      note("to-gone", [id("gone")]),
      note("from-remote", [id("steady")], {
        attributedTo: REMOTE,
        isLocal: 0,
        // A peer chooses its own timestamp; an early one proves nothing.
        published: "2020-01-01T00:00:00.000Z",
      }),
      note("public", [id("recreated")], {
        visibility: "public",
        conversation: null,
      }),
      note("malformed", [], { toJson: "not json" }),
    ];
    for (const row of rows) await db.insert(objects).values(row);
    await db.insert(objectRecipients).values(
      (
        [
          ["current-dm", "revived"],
          ["steady-dm", "steady"],
          ["from-remote", "steady"],
        ] as const
      ).map(([name, recipient]) => ({
        objectApId: note(name, []).apId,
        recipientApId: id(recipient),
        type: "to",
      })),
    );
    const all = () => db.select().from(objects).orderBy(objects.apId);
    const before = await all();

    const sql = await readMigration(MIGRATION);
    await client.executeMultiple(sql);
    const after = await all();
    const changed = new Map(
      after
        .filter((row, index) => !Bun.deepEquals(row, before[index]))
        .map((row) => [row.content, row]),
    );
    expect([...changed.keys()].sort()).toEqual([
      "old-dm",
      "old-mention",
      "old-recreated-dm",
    ]);
    expect(changed.get("old-dm")!.toJson).toBe(
      JSON.stringify([`${id("revived")}#former`]),
    );
    expect(changed.get("old-mention")!.ccJson).toBe(
      JSON.stringify([id("steady"), `${id("recreated")}#former`, REMOTE]),
    );
    for (const row of changed.values()) {
      const old = before.find((candidate) => candidate.apId === row.apId)!;
      expect({ ...row, toJson: "", ccJson: "" }).toEqual({
        ...old,
        toJson: "",
        ccJson: "",
      });
    }

    const reads = async (name: string, viewer: string) =>
      canViewerReadObjectFull(
        db,
        after.find((row) => row.content === name)!,
        id(viewer),
      );
    expect(await reads("old-dm", "revived")).toBe(false);
    expect(await reads("old-recreated-dm", "recreated")).toBe(false);
    expect(await reads("old-mention", "recreated")).toBe(false);
    expect(await reads("old-dm", "author")).toBe(true);
    expect(await reads("old-mention", "steady")).toBe(true);
    expect(await reads("current-dm", "revived")).toBe(true);
    expect(await reads("steady-dm", "steady")).toBe(true);
    expect(await reads("steady-direct-post", "steady")).toBe(true);
    expect(await reads("from-remote", "steady")).toBe(true);

    // Interrupted before its ledger row: a second run changes nothing.
    await client.executeMultiple(sql);
    expect(await all()).toEqual(after);
    expect(
      (
        await client.execute(
          "SELECT name FROM sqlite_master WHERE name = 'former_recipient_names'",
        )
      ).rows,
    ).toHaveLength(0);
  } finally {
    client.close();
  }
});

test("0044 applies while an account deletion holds its write fence", async () => {
  const { db, client } = await fixture();
  try {
    await db
      .insert(objects)
      .values([note("fenced", [id("revived")]), note("open", [REMOTE])]);
    await db.insert(accountDeletions).values({
      id: "op",
      rootActorApId: id("author"),
      rootPublicKeyPem: "public-author",
      workerToken: "worker",
      leaseExpiresAt: "2026-01-01T00:00:00.000Z",
    });
    await db.insert(accountDeletionTargets).values({
      actorApId: id("author"),
      operationId: "op",
      publicKeyPem: "public-author",
      followersUrl: `${id("author")}/followers`,
      deleteActivityApId: "https://instance.example.test/ap/activities/delete",
    });
    await expect(
      db
        .update(objects)
        .set({ toJson: "[]" })
        .where(eq(objects.content, "fenced"))
        .execute(),
    ).rejects.toThrow();
    await client.executeMultiple(await readMigration(MIGRATION));
    const row = await db
      .select()
      .from(objects)
      .where(eq(objects.content, "fenced"))
      .get();
    expect(row!.toJson).toBe(JSON.stringify([id("revived")]));
  } finally {
    client.close();
  }
});
