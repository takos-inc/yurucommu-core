import { expect, test } from "bun:test";
import { actors, takosumiOidcIssuer } from "../../../db/index.ts";
import { acceptsTakosumiIssuer } from "../../lib/takosumi-oidc-issuer.ts";
import { createTestDb, readMigration } from "../helpers/d1-semantics.ts";

const primary = "https://login.example.test";
const changed = "https://elsewhere.example.test";
const migration = "0042_takosumi_oidc_issuer.sql";

test("a concurrent first login cannot bind two OIDC namespaces", async () => {
  const { db, client } = await createTestDb();
  try {
    const answers = await Promise.all(
      [primary, changed].map((issuer) => acceptsTakosumiIssuer(db, issuer)),
    );
    expect(answers.filter(Boolean)).toHaveLength(1);
    const winner = answers[0] ? primary : changed;
    expect(await db.select().from(takosumiOidcIssuer)).toEqual([
      { slot: 1, issuer: winner },
    ]);
    expect(await acceptsTakosumiIssuer(db, winner + "/")).toBe(true);
    expect(await acceptsTakosumiIssuer(db, winner + "/other")).toBe(false);
    await expect(
      db.insert(takosumiOidcIssuer).values({ slot: 2, issuer: changed }).run(),
    ).rejects.toThrow();
  } finally {
    client.close();
  }
});

test("0042 never derives an issuer from a pre-existing Takosumi subject", async () => {
  const { db, client } = await createTestDb({
    through: "0041_call_sessions_actor_scope.sql",
  });
  try {
    const apId = "https://instance.example.test/ap/users/alice";
    await db.insert(actors).values({
      apId,
      preferredUsername: "alice",
      inbox: apId + "/inbox",
      outbox: apId + "/outbox",
      followersUrl: apId + "/followers",
      followingUrl: apId + "/following",
      publicKeyPem: "fixture-public",
      privateKeyPem: "fixture-private",
      role: "owner",
      takosUserId: "takos:alice",
    });
    const before = await db.select().from(actors);
    await client.executeMultiple(await readMigration(migration));
    await client.executeMultiple(await readMigration(migration));
    for (const current of [changed, primary])
      expect(await acceptsTakosumiIssuer(db, current)).toBe(false);
    expect(await db.select().from(takosumiOidcIssuer)).toEqual([]);
    // An operator verified the previous deployment of this exact database.
    await db.insert(takosumiOidcIssuer).values({ slot: 1, issuer: primary });
    await client.executeMultiple(await readMigration(migration));
    expect(await acceptsTakosumiIssuer(db, changed)).toBe(false);
    expect(await acceptsTakosumiIssuer(db, primary)).toBe(true);
    expect(await db.select().from(actors)).toEqual(before);
  } finally {
    client.close();
  }
});

test("an invalid source cannot consume the issuer slot", async () => {
  const { db, client } = await createTestDb();
  try {
    for (const issuer of ["", "x".repeat(2049)])
      await expect(
        db.insert(takosumiOidcIssuer).values({ slot: 1, issuer }).run(),
      ).rejects.toThrow();
    for (const value of ["", "/", " ", primary + "\n", "x".repeat(2049)])
      expect(await acceptsTakosumiIssuer(db, value)).toBe(false);
    expect(await db.select().from(takosumiOidcIssuer)).toEqual([]);
  } finally {
    client.close();
  }
});
