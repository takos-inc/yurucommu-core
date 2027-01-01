import { expect, test } from "bun:test";
import { copyFile, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { applyMigrations } from "../scripts/apply-takosumi-migrations.ts";
import { openBunMigrationDatabase } from "../src/backend/runtime/bun-migrations.ts";

const MIGRATIONS_DIR = join(import.meta.dir, "../migrations");
const SCOPED_MEDIA_MIGRATION = "0042_scoped_media_staged_references.sql";
const ISSUER_MIGRATION = "0043_takosumi_oidc_issuer.sql";
const FORMER_RECIPIENT_MIGRATION = "0044_former_recipient_names.sql";

function sqliteExecutor(
  db: ReturnType<typeof openBunMigrationDatabase>,
  failBeforeLedgerAck?: string,
) {
  return async (
    sourceSql: string,
    context: { purpose: string; migration?: string },
  ) => {
    if (context.purpose === "ledger-read") {
      return { rows: db.query("SELECT name FROM yurucommu_migrations").all() };
    }
    const sql =
      context.migration === failBeforeLedgerAck
        ? sourceSql.replace(
            /INSERT INTO yurucommu_migrations \(name, applied_at\) VALUES \('[^']+', '[^']+'\);/u,
            "INSERT INTO injected_migration_ack_failure (name) VALUES ('fail');",
          )
        : sourceSql;
    try {
      db.exec(sql);
      return { success: true, results: [] };
    } catch (error) {
      // D1 executes each wrapped migration atomically. Bun's sqlite exec leaves
      // an explicit transaction open on statement failure, so model its rollback.
      try {
        db.exec("ROLLBACK");
      } catch {
        // The SQL may have failed before opening its transaction.
      }
      throw error;
    }
  };
}

async function migrationPrefix(root: string, count: number): Promise<string> {
  const dir = join(root, `prefix-${count}`);
  await mkdir(dir, { recursive: true });
  const files = (await readdir(MIGRATIONS_DIR))
    .filter((name) => /^\d{4}_.+\.sql$/u.test(name))
    .sort();
  for (const file of files.slice(0, count)) {
    await copyFile(join(MIGRATIONS_DIR, file), join(dir, file));
  }
  return dir;
}

function appliedNames(
  db: ReturnType<typeof openBunMigrationDatabase>,
): string[] {
  return db
    .query<{ name: string }, []>(
      "SELECT name FROM yurucommu_migrations ORDER BY id",
    )
    .all()
    .map(({ name }) => name);
}

function stagedReferences(
  db: ReturnType<typeof openBunMigrationDatabase>,
): Array<{ r2_key: string; source_id: string }> {
  return db
    .query<{ r2_key: string; source_id: string }, []>(
      "SELECT r2_key, source_id FROM media_staged_references WHERE source_kind='object' ORDER BY source_id, r2_key",
    )
    .all();
}

test("production migration activation preserves scoped media through 0042 and resumes an interrupted ledger write", async () => {
  const root = await mkdtemp(join(tmpdir(), "yurucommu-0042-runner-"));
  const db = openBunMigrationDatabase(join(root, "upgrade.sqlite"));
  try {
    const executeSql = sqliteExecutor(db, SCOPED_MEDIA_MIGRATION);
    const prefix = await applyMigrations({
      resource: "sqlite-fixture",
      migrationsDir: await migrationPrefix(root, 32),
      executeSql,
    });
    expect(prefix.applied).toHaveLength(32);
    expect(appliedNames(db).at(-1)).toBe("0033_delivery_reconciliation.sql");

    const prior = await applyMigrations({
      resource: "sqlite-fixture",
      migrationsDir: await migrationPrefix(root, 40),
      executeSql,
    });
    expect(prior.skipped).toEqual(prefix.applied);
    expect(prior.applied).toHaveLength(8);
    expect(appliedNames(db)).toHaveLength(40);
    expect(appliedNames(db).at(-1)).toBe("0041_call_sessions_actor_scope.sql");

    const owner = "https://instance.example.test/ap/users/alice";
    const localId = `${owner}/objects/local`;
    const remoteId = `${owner}/objects/remote-copy`;
    const localKey = `uploads/${"a".repeat(64)}.png`;
    const remoteKey = `uploads/${"b".repeat(64)}.png`;
    const updatedRemoteKey = `uploads/${"c".repeat(64)}.png`;
    const attachment = (key: string) =>
      JSON.stringify({ attachment: { r2_key: key } });

    db.query(
      `INSERT INTO actors (
        ap_id, preferred_username, inbox, outbox, followers_url, following_url,
        public_key_pem, private_key_pem, role, takos_user_id
      ) VALUES (?, 'alice', ?, ?, ?, ?, 'fixture-public', 'fixture-private', 'owner', 'takos:alice')`,
    ).run(
      owner,
      `${owner}/inbox`,
      `${owner}/outbox`,
      `${owner}/followers`,
      `${owner}/following`,
    );
    db.query(
      `INSERT INTO objects (ap_id, attributed_to, attachments_json, is_local)
       VALUES (?, ?, ?, 1), (?, ?, ?, 0)`,
    ).run(
      localId,
      owner,
      attachment(localKey),
      remoteId,
      owner,
      attachment(remoteKey),
    );
    db.query(
      "INSERT INTO media_staged_ambiguity(source_kind, source_id) VALUES ('object', ?), ('object', ?)",
    ).run(localId, remoteId);

    expect(stagedReferences(db)).toEqual([
      { r2_key: localKey, source_id: localId },
      { r2_key: remoteKey, source_id: remoteId },
    ]);

    await expect(
      applyMigrations({
        resource: "sqlite-fixture",
        migrationsDir: MIGRATIONS_DIR,
        executeSql,
      }),
    ).rejects.toThrow("no such table: injected_migration_ack_failure");
    expect(appliedNames(db).at(-1)).toBe("0041_call_sessions_actor_scope.sql");
    expect(stagedReferences(db)).toEqual([
      { r2_key: localKey, source_id: localId },
      { r2_key: remoteKey, source_id: remoteId },
    ]);
    const preUpgradeTrigger = db
      .query<{ sql: string }, []>(
        "SELECT sql FROM sqlite_master WHERE type='trigger' AND name='media_staged_objects_insert'",
      )
      .get()?.sql;
    expect(preUpgradeTrigger).toBeDefined();
    expect(preUpgradeTrigger).not.toContain("WHEN NEW.is_local = 1");

    // A different failure happens after 0042 and its ledger mark commit.
    // A fresh activation must read the ledger before starting 0043.
    const execute = sqliteExecutor(db);
    const attempts: string[] = [];
    await expect(
      applyMigrations({
        resource: "sqlite-fixture",
        migrationsDir: MIGRATIONS_DIR,
        executeSql: async (sql, context) => {
          const result = await execute(sql, context);
          if (context.migration) attempts.push(context.migration);
          if (context.migration === SCOPED_MEDIA_MIGRATION)
            throw new Error("response lost after commit");
          return result;
        },
      }),
    ).rejects.toThrow("response lost after commit");
    expect(attempts).toEqual([SCOPED_MEDIA_MIGRATION]);
    expect(appliedNames(db)).toHaveLength(41);
    expect(appliedNames(db).at(-1)).toBe(SCOPED_MEDIA_MIGRATION);
    const resumed = await applyMigrations({
      resource: "sqlite-fixture",
      migrationsDir: MIGRATIONS_DIR,
      executeSql: sqliteExecutor(db),
    });
    expect(resumed.skipped).toEqual([
      ...prefix.applied,
      ...prior.applied,
      SCOPED_MEDIA_MIGRATION,
    ]);
    expect(resumed.applied).toEqual([
      ISSUER_MIGRATION,
      FORMER_RECIPIENT_MIGRATION,
    ]);
    expect(appliedNames(db).at(-1)).toBe(FORMER_RECIPIENT_MIGRATION);
    expect(
      db
        .query<{ sql: string }, []>(
          "SELECT sql FROM sqlite_master WHERE type='trigger' AND name='media_staged_objects_insert'",
        )
        .get()?.sql,
    ).toContain("WHEN NEW.is_local = 1");
    expect(stagedReferences(db)).toEqual([
      { r2_key: localKey, source_id: localId },
    ]);
    expect(
      db
        .query<{ source_id: string }, []>(
          "SELECT source_id FROM media_staged_ambiguity WHERE source_kind='object'",
        )
        .all(),
    ).toEqual([{ source_id: localId }]);
    expect(
      db
        .query<{ count: number }, []>(
          "SELECT count(*) AS count FROM takosumi_oidc_issuer",
        )
        .get()?.count,
    ).toBe(0);
    expect(
      db
        .query<{ takos_user_id: string }, [string]>(
          "SELECT takos_user_id FROM actors WHERE ap_id = ?",
        )
        .get(owner)?.takos_user_id,
    ).toBe("takos:alice");

    db.query("UPDATE objects SET attachments_json = ? WHERE ap_id = ?").run(
      attachment(updatedRemoteKey),
      remoteId,
    );
    db.query("UPDATE objects SET attachments_json = ? WHERE ap_id = ?").run(
      attachment(localKey),
      localId,
    );
    expect(stagedReferences(db)).toEqual([
      { r2_key: localKey, source_id: localId },
    ]);

    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(appliedNames(db)).toEqual(
      (await readdir(MIGRATIONS_DIR))
        .filter((name) => /^\d{4}_.+\.sql$/u.test(name))
        .sort(),
    );
  } finally {
    db.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("production migration activation installs the complete clean ledger", async () => {
  const root = await mkdtemp(join(tmpdir(), "yurucommu-0042-clean-"));
  const db = openBunMigrationDatabase(join(root, "clean.sqlite"));
  try {
    const result = await applyMigrations({
      resource: "sqlite-fixture",
      migrationsDir: MIGRATIONS_DIR,
      executeSql: sqliteExecutor(db),
    });
    const files = (await readdir(MIGRATIONS_DIR))
      .filter((name) => /^\d{4}_.+\.sql$/u.test(name))
      .sort();
    expect(result.applied).toEqual(files);
    expect(result.applied).toHaveLength(43);
    expect(appliedNames(db)).toEqual(files);
    expect(
      db
        .query<{ count: number }, []>(
          "SELECT count(*) AS count FROM takosumi_oidc_issuer",
        )
        .get()?.count,
    ).toBe(0);
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
  } finally {
    db.close();
    await rm(root, { recursive: true, force: true });
  }
});
