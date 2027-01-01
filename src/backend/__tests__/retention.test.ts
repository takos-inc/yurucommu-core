import { expect, test } from "bun:test";
import type {
  ExecutionContext,
  ScheduledController,
} from "@cloudflare/workers-types";

import worker, {
  runYurucommuRetention,
  YurucommuRetentionError,
} from "../public.ts";
import {
  accountDeletions,
  accountDeletionTargets,
  activities,
  actors,
  communities,
  deliveryFanouts,
  deliveryQueue,
  follows,
  mediaBlobDeletionJobs,
} from "../../db/index.ts";
import { persistDeliveryFanoutJob } from "../lib/delivery/fanout-outbox.ts";
import { eq } from "drizzle-orm";
import type { DeliveryQueueMessageV1 } from "../lib/delivery/types.ts";
import {
  CANONICAL_ORIGIN_KV_KEY,
  resetObservedPublicOrigin,
} from "../runtime/public-origin.ts";
import type { IQueueProducer } from "../runtime/queue.ts";
import type { Env } from "../types.ts";
import { createTestDb } from "./helpers/d1-semantics.ts";

test("one bounded retention pass reuses the canonical empty-ledger cleanup paths", async () => {
  const { db } = await createTestDb();

  await expect(
    runYurucommuRetention({ DB_INSTANCE: db } as Env),
  ).resolves.toEqual({
    resumedAccountDeletions: 0,
    drainedMediaUploadAttempts: 0,
    claimedStagedMedia: 0,
    expiredStories: 0,
    reapedTombstones: 0,
    reapedRemoteActorFetchFailures: 0,
    endedPrivateCommunityFollows: 0,
    enqueuedDeliveryFanoutJobs: 0,
    enqueuedDeliveryEndpointJobs: 0,
    enqueuedDeliveryResolutionJobs: 0,
    enqueuedNotificationPushJobs: 0,
    drainedMediaBlobDeletionJobs: 0,
  });
});

test("scheduled retention republishes a durable fanout after Queue recovery", async () => {
  const { db } = await createTestDb();
  const activityId = "https://yuru.test/ap/activities/retention-fanout";
  const followeeApId = "https://yuru.test/ap/users/alice";
  await persistDeliveryFanoutJob(db, {
    kind: "followers",
    activityId,
    targetApId: followeeApId,
  });

  const sent: DeliveryQueueMessageV1[] = [];
  const queue: IQueueProducer<DeliveryQueueMessageV1> = {
    async send(body) {
      sent.push(body);
    },
    async sendBatch(messages) {
      sent.push(...messages.map((message) => message.body));
    },
  };

  const result = await runYurucommuRetention({
    APP_URL: "https://yuru.test",
    DB_INSTANCE: db,
    DELIVERY_QUEUE: queue,
    DELIVERY_DLQ: queue as never,
  } as unknown as Env);

  expect(result.enqueuedDeliveryFanoutJobs).toBe(1);
  expect(sent).toEqual([
    expect.objectContaining({
      type: "fanout_followers",
      activityId,
      followeeApId,
    }),
  ]);
  expect(await db.select().from(deliveryFanouts).get()).toMatchObject({
    status: "published",
    publications: 1,
  });
});

test("retention fails closed when its database authority is missing", async () => {
  await expect(runYurucommuRetention({} as Env)).rejects.toThrow(
    "Yurucommu retention requires DB_INSTANCE",
  );
});

test("retention reports and rethrows the exact failing step", async () => {
  const invalidDatabase = {} as Env["DB_INSTANCE"];

  try {
    await runYurucommuRetention({
      DB_INSTANCE: invalidDatabase,
    } as Env);
    throw new Error("expected retention to reject");
  } catch (error) {
    expect(error).toBeInstanceOf(YurucommuRetentionError);
    expect(error).toMatchObject({
      name: "YurucommuRetentionError",
      step: "expired_stories",
    });
    expect((error as YurucommuRetentionError).cause).toBeInstanceOf(TypeError);
  }
});

test("media deletion failure is reported as the final retention step", async () => {
  const { db } = await createTestDb();
  await db.insert(mediaBlobDeletionJobs).values({
    r2Key: "uploads/retention-failure.jpg",
    uploaderApId: "https://yuru.test/ap/users/retention-owner",
  });

  try {
    await runYurucommuRetention({ DB_INSTANCE: db } as Env);
    throw new Error("expected media deletion retention to reject");
  } catch (error) {
    expect(error).toBeInstanceOf(YurucommuRetentionError);
    expect(error).toMatchObject({
      name: "YurucommuRetentionError",
      step: "media_blob_deletion",
    });
    expect(await db.select().from(mediaBlobDeletionJobs)).toHaveLength(1);
  }
});

test("published Worker default exposes the scheduled retention handler", () => {
  expect(typeof worker.scheduled).toBe("function");
});

test("scheduled accepts the materialized runtime used by product wrappers", async () => {
  const { db } = await createTestDb();

  await expect(
    worker.scheduled(
      {} as ScheduledController,
      { DB_INSTANCE: db } as Env,
      {} as ExecutionContext,
    ),
  ).resolves.toBeUndefined();
});

test("scheduled retention resolves KV-pinned public origin for abandoned account deletions and fails closed when unpinned", async () => {
  const pinnedOrigin = "https://pinned-retention.test";
  const seedAbandonedDeletion = async () => {
    const { db } = await createTestDb();
    const ownerApId = `${pinnedOrigin}/ap/users/owner`;
    const followerApId = `${pinnedOrigin}/ap/users/localfan`;
    const communityApId = `${pinnedOrigin}/ap/groups/sole`;
    await db.insert(actors).values([
      {
        apId: ownerApId,
        type: "Person",
        preferredUsername: "owner",
        name: "Owner",
        inbox: `${ownerApId}/inbox`,
        outbox: `${ownerApId}/outbox`,
        followersUrl: `${ownerApId}/followers`,
        followingUrl: `${ownerApId}/following`,
        publicKeyPem: "owner-pub",
        privateKeyPem: "owner-priv",
        takosUserId: "local:owner",
        role: "owner",
      },
      {
        apId: followerApId,
        type: "Person",
        preferredUsername: "localfan",
        name: "Local Fan",
        inbox: `${followerApId}/inbox`,
        outbox: `${followerApId}/outbox`,
        followersUrl: `${followerApId}/followers`,
        followingUrl: `${followerApId}/following`,
        publicKeyPem: "fan-pub",
        privateKeyPem: "fan-priv",
        takosUserId: "local:localfan",
        role: "member",
      },
    ]);
    await db.insert(follows).values({
      followerApId,
      followingApId: ownerApId,
      status: "accepted",
    });
    await db.insert(communities).values({
      apId: communityApId,
      preferredUsername: "sole",
      name: "Sole Owned",
      inbox: `${communityApId}/inbox`,
      outbox: `${communityApId}/outbox`,
      followersUrl: `${communityApId}/followers`,
      visibility: "public",
      publicKeyPem: "comm-pub",
      privateKeyPem: "comm-priv",
      createdBy: ownerApId,
    });
    await db.insert(accountDeletions).values({
      id: "abandoned-op-1",
      rootActorApId: ownerApId,
      rootPublicKeyPem: "owner-pub",
      workerToken: "expired-lease",
      leaseExpiresAt: "2020-01-01T00:00:00.000Z",
    });
    await db.insert(accountDeletionTargets).values({
      actorApId: ownerApId,
      operationId: "abandoned-op-1",
      publicKeyPem: "owner-pub",
      followersUrl: `${ownerApId}/followers`,
      deleteActivityApId: `${pinnedOrigin}/ap/activities/delete-owner`,
      cascadeComplete: false,
    });
    return { db, ownerApId };
  };

  // Unpinned KV with unset APP_URL must fail closed instead of minting undefined/ap/activities/...
  resetObservedPublicOrigin();
  try {
    {
      const { db } = await seedAbandonedDeletion();
      const emptyKv = {
        async get() {
          return null;
        },
        async put() {},
        async delete() {},
      };
      await expect(
        worker.scheduled(
          {} as ScheduledController,
          { DB_INSTANCE: db, KV: emptyKv } as unknown as Env,
          {} as ExecutionContext,
        ),
      ).rejects.toThrow(/public origin/i);
      const badActivities = await db.select().from(activities);
      expect(badActivities.some((a) => a.apId.includes("undefined"))).toBe(
        false,
      );
    }

    // KV-pinned public origin with unset APP_URL resolves APP_URL cleanly:
    // community retirement activity uses pinnedOrigin (never undefined), and
    // local followers are NOT misclassified as remote federation endpoints.
    {
      const { db, ownerApId } = await seedAbandonedDeletion();
      const pinnedKv = {
        async get(key: string) {
          return key === CANONICAL_ORIGIN_KV_KEY ? pinnedOrigin : null;
        },
        async put() {},
        async delete() {},
      };
      await worker.scheduled(
        {} as ScheduledController,
        { DB_INSTANCE: db, KV: pinnedKv } as unknown as Env,
        {} as ExecutionContext,
      );
      const ownerRow = await db
        .select({ deletedAt: actors.deletedAt })
        .from(actors)
        .where(eq(actors.apId, ownerApId))
        .get();
      expect(ownerRow?.deletedAt).toBeTruthy();
      const allActivities = await db.select().from(activities);
      expect(allActivities.length).toBeGreaterThan(0);
      for (const act of allActivities) {
        expect(act.apId.startsWith(`${pinnedOrigin}/ap/activities/`)).toBe(
          true,
        );
        expect(act.apId).not.toContain("undefined");
      }
      expect(await db.select().from(deliveryQueue)).toHaveLength(0);
    }
  } finally {
    resetObservedPublicOrigin();
  }
});
