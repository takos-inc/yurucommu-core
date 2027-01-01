import { and, eq, gt, sql } from "drizzle-orm";
import {
  actors,
  objects,
  runBatch,
  type D1Statement,
  type Database,
} from "../../../db/index.ts";
import {
  prepareObjectDeleteCascade,
  purgeMediaBlobDeletionJobs,
} from "../../lib/object-delete-cascade.ts";
import type { Env } from "../../types.ts";
import { recomputeObjectReplyCount } from "../../lib/object-reply-count.ts";
import { isGroupChatMessage } from "../../lib/community-visibility.ts";
import {
  prepareDeletedPostFederation,
  type FederatedPost,
  type PreparedPostChangeFederation,
} from "./federation.ts";

type DeletionActor = { readonly ap_id: string };
type DeleteCascade = Awaited<ReturnType<typeof prepareObjectDeleteCascade>>;

/**
 * Commit an authorized deletion before purging media and completing delivery.
 * Returns false, without a change, for a group-chat message: it belongs to the
 * community chat routes, which apply the community's read scope.
 */
export async function deleteAuthorizedPost(
  db: Database,
  request: { readonly env: Env },
  actor: DeletionActor,
  post: FederatedPost,
  descriptorTiming: "eager" | "deferred",
): Promise<boolean> {
  if (await isGroupChatMessage(db, post)) return false;
  const [cascade, federation] = await Promise.all([
    prepareObjectDeleteCascade(db, post.apId, request.env.MEDIA),
    prepareDeletedPostFederation({
      db,
      env: request.env,
      actorApId: actor.ap_id,
      post,
    }),
  ]);
  const statements = buildPostDeletionBatch(
    db,
    actor,
    post,
    cascade,
    federation,
    descriptorTiming,
  );
  await runBatch(db, statements);

  // Read the purge binding only after the database has committed the removal.
  await purgeMediaBlobDeletionJobs(db, request.env.MEDIA, cascade.mediaKeys);
  await federation.complete();
  return true;
}

/** Co-commit the cascade, delivery intents, post removal and counter repair. */
function buildPostDeletionBatch(
  db: Database,
  actor: DeletionActor,
  post: FederatedPost,
  cascade: DeleteCascade,
  federation: PreparedPostChangeFederation,
  descriptorTiming: "eager" | "deferred",
): [D1Statement, ...D1Statement[]] {
  const objectExists = sql`EXISTS (SELECT 1 FROM ${objects} WHERE ${objects.apId} = ${post.apId})`;
  // EXISTS guards concurrent or retried deletes, while gt protects underflow.
  const decrementPostCount = () =>
    db
      .update(actors)
      .set({ postCount: sql`${actors.postCount} - 1` })
      .where(
        and(
          eq(actors.apId, actor.ap_id),
          gt(actors.postCount, 0),
          objectExists,
        ),
      ) as D1Statement;
  const deleteObject = () =>
    db.delete(objects).where(eq(objects.apId, post.apId)) as D1Statement;
  // HTTP eagerly builds both descriptors. Tools builds each at insertion time.
  const eager =
    descriptorTiming === "eager"
      ? { decrement: decrementPostCount(), delete: deleteObject() }
      : undefined;
  const statements: [D1Statement, ...D1Statement[]] = [...cascade.statements];
  // Direct messages never increment the author's post count.
  if (post.visibility !== "direct") {
    statements.push(eager ? eager.decrement : decrementPostCount());
  }
  statements.push(...federation.statements);
  statements.push(eager ? eager.delete : deleteObject());
  if (post.inReplyTo) {
    const parentId = post.inReplyTo;
    statements.push(recomputeObjectReplyCount(db, parentId) as D1Statement);
  }
  return statements;
}
