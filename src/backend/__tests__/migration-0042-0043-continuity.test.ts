import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { actors, objects, takosumiOidcIssuer } from "../../db/index.ts";
import { acceptsTakosumiIssuer } from "../lib/takosumi-oidc-issuer.ts";
import { createTestDb, readMigration } from "./helpers/d1-semantics.ts";

test("existing owner and local media survive both migrations while remote objects lose local blob authority", async () => {
  const { db, client, applied } = await createTestDb({
    through: "0041_call_sessions_actor_scope.sql",
  });
  try {
    expect(applied.at(-1)).toBe("0041_call_sessions_actor_scope.sql");
    const owner = "https://instance.example.test/ap/users/alice";
    const localId = `${owner}/objects/local`;
    const remoteId = `${owner}/objects/remote-copy`;
    const localKey = `uploads/${"a".repeat(64)}.png`;
    const remoteKey = `uploads/${"b".repeat(64)}.png`;
    const attachment = (r2Key: string) =>
      JSON.stringify({ attachment: { r2_key: r2Key } });

    await db.insert(actors).values({
      apId: owner,
      preferredUsername: "alice",
      inbox: `${owner}/inbox`,
      outbox: `${owner}/outbox`,
      followersUrl: `${owner}/followers`,
      followingUrl: `${owner}/following`,
      publicKeyPem: "fixture-public",
      privateKeyPem: "fixture-private",
      role: "owner",
      takosUserId: "takos:alice",
    });
    await db.insert(objects).values([
      {
        apId: localId,
        attributedTo: owner,
        attachmentsJson: attachment(localKey),
        isLocal: 1,
      },
      {
        apId: remoteId,
        attributedTo: owner,
        attachmentsJson: attachment(remoteKey),
        isLocal: 0,
      },
    ]);
    const references = async () =>
      (
        await client.execute(
          "SELECT r2_key, source_id FROM media_staged_references WHERE source_kind = 'object' ORDER BY source_id",
        )
      ).rows.map((row) => ({ r2Key: row.r2_key, sourceId: row.source_id }));
    expect(await references()).toEqual([
      { r2Key: localKey, sourceId: localId },
      { r2Key: remoteKey, sourceId: remoteId },
    ]);
    await client.execute({
      sql: "INSERT INTO media_staged_ambiguity(source_kind, source_id) VALUES ('object', ?)",
      args: [remoteId],
    });

    await client.executeMultiple(
      await readMigration("0042_scoped_media_staged_references.sql"),
    );
    await client.executeMultiple(
      await readMigration("0043_takosumi_oidc_issuer.sql"),
    );
    expect(await references()).toEqual([
      { r2Key: localKey, sourceId: localId },
    ]);
    expect(
      (await client.execute("SELECT * FROM media_staged_ambiguity")).rows,
    ).toHaveLength(0);
    expect(await db.select().from(objects)).toHaveLength(2);

    await db
      .update(objects)
      .set({ attachmentsJson: attachment(localKey) })
      .where(eq(objects.apId, remoteId));
    expect(await references()).toEqual([
      { r2Key: localKey, sourceId: localId },
    ]);

    expect(await acceptsTakosumiIssuer(db, "https://issuer.example.test")).toBe(
      false,
    );
    expect(await db.select().from(takosumiOidcIssuer)).toEqual([]);
    await db.insert(takosumiOidcIssuer).values({
      slot: 1,
      issuer: "https://issuer.example.test",
    });
    expect(await acceptsTakosumiIssuer(db, "https://issuer.example.test")).toBe(
      true,
    );
    expect(await acceptsTakosumiIssuer(db, "https://other.example.test")).toBe(
      false,
    );
    expect((await db.select().from(actors))[0]?.takosUserId).toBe(
      "takos:alice",
    );
    expect(await references()).toEqual([
      { r2Key: localKey, sourceId: localId },
    ]);
  } finally {
    client.close();
  }
});
