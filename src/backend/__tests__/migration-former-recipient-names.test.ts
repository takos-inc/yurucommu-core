import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import {
  accountDeletions,
  accountDeletionTargets,
  activities,
  actors,
  follows,
  inbox,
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
      // Nothing stored tells this apart from a message whose recipient row was
      // never written, so it stays with the current account.
      note("no-row-dm", [id("revived")]),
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
      "old-mention",
      "old-recreated-dm",
    ]);
    expect(changed.get("old-recreated-dm")!.toJson).toBe(
      JSON.stringify([`${id("recreated")}#former`]),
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
    expect(await reads("no-row-dm", "revived")).toBe(true);
    expect(await reads("old-recreated-dm", "recreated")).toBe(false);
    expect(await reads("old-mention", "recreated")).toBe(false);
    expect(await reads("old-recreated-dm", "author")).toBe(true);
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

/** Runs 0044 and returns the content of every object it changed. */
async function changedBy(
  { db, client }: Awaited<ReturnType<typeof fixture>>,
  rows: ReturnType<typeof note>[],
) {
  for (const row of rows) await db.insert(objects).values(row);
  await client.executeMultiple(await readMigration(MIGRATION));
  const after = await db.select().from(objects);
  return rows
    .filter((row) => {
      const now = after.find((candidate) => candidate.apId === row.apId)!;
      return now.toJson !== row.toJson || now.ccJson !== (row.ccJson ?? "[]");
    })
    .map((row) => row.content)
    .sort();
}

const receipt = (name: string, createdAt: string) => ({
  apId: `https://remote.example.test/activities/${name}`,
  type: "Create",
  actorApId: REMOTE,
  objectApId: note(name, []).apId,
  rawJson: "{}",
  direction: "inbound",
  createdAt,
});

test("0044 keeps delivered messages that older releases stored without a recipient row", async () => {
  const fx = await fixture();
  const { db, client } = fx;
  try {
    // v1.0.0 logged a failed recipient insert and still delivered; through
    // v1.2.6 the message and its recipient row were separate writes; a deletion
    // that stopped half-way removed the rows of an account that still exists.
    await db
      .insert(activities)
      .values([
        receipt("delivered-without-row", "2026-03-01 00:00:00"),
        receipt("remote-without-row", "2026-03-01 00:00:00.000"),
      ]);
    expect(
      await changedBy(fx, [
        note("delivered-without-row", [id("steady")]),
        note("conversation-reply-without-row", [id("steady")]),
        note("remote-without-row", [id("steady")], {
          attributedTo: REMOTE,
          isLocal: 0,
          published: "2020-01-01T00:00:00.000Z",
        }),
      ]),
    ).toEqual([]);
  } finally {
    client.close();
  }
});

test("0044 compares instants, not the two stored timestamp formats", async () => {
  const fx = await fixture();
  const { db, client } = fx;
  try {
    const set = (name: string, createdAt: string) =>
      db
        .update(actors)
        .set({ createdAt })
        .where(eq(actors.apId, id(name)));
    await set("steady", "2026-06-01T08:00:00.000Z");
    await set("recreated", "2026-06-01 08:00:00.000");
    await set("revived", "not a time");
    expect(
      await changedBy(fx, [
        // Later the same day, although ' ' sorts before 'T'.
        note("same-day-after", [id("steady")], {
          published: "2026-06-01 09:00:00",
        }),
        note("same-day-before", [id("recreated")], {
          published: "2026-06-01T07:00:00.000Z",
        }),
        // Within the allowance for two clocks that disagree slightly.
        note("clock-skew", [id("recreated")], {
          published: "2026-06-01T07:59:30.000Z",
        }),
        note("unreadable-time", [id("revived")]),
      ]),
    ).toEqual(["same-day-before"]);
  } finally {
    client.close();
  }
});

// Every deletion path removes these rows, so one that is older than the account
// row means the row was rebuilt (restore, owner bootstrap), not reused.
for (const trace of ["inbox", "recipient", "post", "follow"] as const) {
  test(`0044 leaves a rebuilt account alone when its earlier ${trace} remains`, async () => {
    const fx = await fixture();
    const { db, client } = fx;
    const createdAt = "2026-02-01 00:00:00";
    try {
      const rows = [
        note("before-rebuild", [id("recreated")]),
        note("mention-before-rebuild", [id("recreated")], {
          conversation: null,
        }),
      ];
      if (trace === "post")
        rows.push(
          note("own-post", [REMOTE], { attributedTo: id("recreated") }),
        );
      if (trace === "follow")
        await db.insert(follows).values({
          followerApId: id("recreated"),
          followingApId: REMOTE,
          status: "accepted",
          createdAt,
        });
      if (trace === "inbox") {
        await db.insert(activities).values(receipt("other", createdAt));
        await db.insert(inbox).values({
          actorApId: id("recreated"),
          activityApId: receipt("other", createdAt).apId,
          createdAt,
        });
      }
      if (trace === "recipient") {
        await db.insert(objects).values(note("other", [id("recreated")]));
        await db.insert(objectRecipients).values({
          objectApId: note("other", []).apId,
          recipientApId: id("recreated"),
          type: "to",
          createdAt,
        });
      }
      expect(await changedBy(fx, rows)).toEqual([]);
    } finally {
      client.close();
    }
  });
}

test("0044 uses the local receipt time of a remote conversation message", async () => {
  const fx = await fixture();
  const { db, client } = fx;
  try {
    const remote = { attributedTo: REMOTE, isLocal: 0 };
    const to = [id("recreated")];
    await db
      .insert(activities)
      .values([
        receipt("received-before", "2026-03-01 00:00:00.000"),
        receipt("received-after", "2026-07-01 00:00:00.000"),
        receipt("readdressed", "2026-03-01 00:00:00.000"),
        receipt("not-a-conversation", "2026-03-01 00:00:00.000"),
      ]);
    await db.insert(objects).values(note("readdressed", to, remote));
    // An Update that addresses the current account writes its recipient row.
    await db.insert(objectRecipients).values({
      objectApId: note("readdressed", []).apId,
      recipientApId: id("recreated"),
      type: "to",
      createdAt: "2026-07-02 00:00:00.000",
    });
    expect(
      await changedBy(fx, [
        note("received-before", to, remote),
        note("received-after", to, remote),
        note("no-receipt", to, remote),
        note("not-a-conversation", to, { ...remote, conversation: null }),
      ]),
    ).toEqual(["received-before"]);
    const kept = await db
      .select()
      .from(objects)
      .where(eq(objects.content, "readdressed"))
      .get();
    expect(kept!.toJson).toBe(JSON.stringify(to));
  } finally {
    client.close();
  }
});

test("0044 applies while an account deletion holds its write fence", async () => {
  const { db, client } = await fixture();
  try {
    await db
      .insert(objects)
      .values([note("fenced", [id("recreated")]), note("open", [REMOTE])]);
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
    expect(row!.toJson).toBe(JSON.stringify([id("recreated")]));
  } finally {
    client.close();
  }
});
