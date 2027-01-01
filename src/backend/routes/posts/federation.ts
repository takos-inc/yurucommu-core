import { eq } from "drizzle-orm";

import {
  activities,
  objects,
  type D1Statement,
  type Database,
} from "../../../db/index.ts";
import { OBJECT_CONTEXT } from "../../lib/ap-context.ts";
import {
  activityApId,
  formatUsername,
  generateId,
  isLocal,
  safeJsonParse,
} from "../../lib/ap-ids.ts";
import { isSafeRemoteUrl } from "../../lib/ssrf.ts";
import { toApAttachments } from "../../lib/activitypub-helpers.ts";
import {
  filterDeliveryAudience,
  resolveDeliveryAudience,
} from "../../lib/delivery/audience.ts";
import { enqueueDeliveryToActor } from "../../lib/delivery/queue.ts";
import { prepareDeliveryResolutionJobs } from "../../lib/delivery/resolution-outbox.ts";
import { logger } from "../../lib/logger.ts";
import type { Env } from "../../types.ts";
import {
  persistPostMentionProjections,
  resolvePostMentions,
  type MentionFailure,
  type ProcessMentionsResult,
} from "../../lib/post-mentions.ts";
import {
  buildAddressing,
  buildCommunityObjectAddressing,
  mergeCc,
  preparePersistAndFanout,
  preparePersistAndFanoutToCommunity,
  type CommunityAddressingTarget,
} from "./activity-fanout.ts";
import type { PostAttachment, PostTag } from "../../lib/post-content-types.ts";

const log = logger.child({ component: "posts.federation" });
const PUBLIC_COLLECTION = "https://www.w3.org/ns/activitystreams#Public";

export type CreatedPostFederationInput = {
  db: Database;
  env: Env;
  actorApId: string;
  objectApId: string;
  content: string;
  summary: string | null;
  attachments?: PostAttachment[];
  inReplyTo: string | null;
  parentAuthor: string | null;
  visibility: string;
  community: CommunityAddressingTarget | null;
  published: string;
};

export type PreparedCreatedPostFederation = {
  readonly to: string[];
  readonly cc: string[];
  readonly audience: string[];
  readonly tags: PostTag[];
  readonly statements: readonly D1Statement[];
  complete(): Promise<{ mentionFailures: MentionFailure[] }>;
};

/**
 * Resolve and prepare a post's outbound Create without writing anything. The
 * caller co-commits these statements with the local Note/counter mutation,
 * then invokes complete() for best-effort Queue wakeups and notifications.
 */
export async function prepareCreatedPostFederation(
  input: CreatedPostFederationInput,
): Promise<PreparedCreatedPostFederation> {
  const {
    db,
    env,
    actorApId,
    objectApId: postApId,
    content,
    summary,
    attachments,
    inReplyTo,
    parentAuthor,
    visibility,
    community,
    published,
  } = input;
  const baseUrl = env.APP_URL;

  const {
    failures: mentionFailures,
    tags: mentionTags,
    mentionedActorApIds,
    remoteMentionedActorApIds,
  } = await resolvePostMentions(db, {
    content,
    actorApId,
    baseUrl,
  });
  const resolvedMentions: ProcessMentionsResult = {
    failures: mentionFailures,
    tags: mentionTags,
    mentionedActorApIds,
    remoteMentionedActorApIds,
  };

  // A non-direct reply must reach its parent author's instance even when the
  // body does not repeat an @mention. Direct reach remains explicit-only.
  const recipients = [...mentionedActorApIds];
  const remoteRecipients = [...remoteMentionedActorApIds];
  const tags = [...mentionTags];
  if (
    inReplyTo &&
    parentAuthor &&
    parentAuthor !== actorApId &&
    visibility !== "direct" &&
    !recipients.includes(parentAuthor)
  ) {
    recipients.push(parentAuthor);
    tags.push({
      type: "Mention",
      href: parentAuthor,
      name: `@${formatUsername(parentAuthor)}`,
    });
    if (!isLocal(parentAuthor, baseUrl)) remoteRecipients.push(parentAuthor);
  }

  // A plain direct Note with no resolved recipient has no federation reach.
  let to: string[];
  let cc: string[];
  let audience: string[] | undefined;
  if (visibility === "direct") {
    to = [];
    cc = [];
  } else if (community) {
    const addressing = buildCommunityObjectAddressing(visibility, community);
    to = addressing.to;
    cc = addressing.cc;
    audience = addressing.audience;
  } else {
    ({ to, cc } = buildAddressing(visibility, `${actorApId}/followers`));
  }
  cc = mergeCc(cc, recipients);

  const tag = tags.length > 0 ? tags : undefined;
  const createActivity = {
    "@context": OBJECT_CONTEXT,
    id: activityApId(baseUrl, generateId()),
    type: "Create",
    actor: actorApId,
    published,
    to,
    cc,
    ...(audience ? { audience } : {}),
    ...(tag ? { tag } : {}),
    object: {
      "@context": OBJECT_CONTEXT,
      id: postApId,
      type: "Note",
      attributedTo: actorApId,
      content,
      summary,
      ...(summary ? { sensitive: true } : {}),
      attachment: toApAttachments(attachments || [], baseUrl),
      inReplyTo,
      published,
      to,
      cc,
      ...(audience ? { audience } : {}),
      ...(tag ? { tag } : {}),
    },
  };

  let statements: readonly D1Statement[] = [];
  let publish = async () => {};
  // A plain direct Note with no resolved recipient has no federation reach and
  // therefore no outbound Activity. The local object still commits below.
  if (visibility === "direct" && mentionedActorApIds.length === 0) {
    statements = [];
  } else if (visibility === "direct") {
    statements = [
      db.insert(activities).values({
        apId: createActivity.id,
        type: createActivity.type,
        actorApId: createActivity.actor,
        objectApId: postApId,
        rawJson: JSON.stringify(createActivity),
        direction: "outbound",
      }) as D1Statement,
    ];
  } else if (community) {
    const prepared = await preparePersistAndFanoutToCommunity(
      db,
      env,
      createActivity,
      postApId,
      community.apId,
    );
    statements = prepared.statements;
    publish = prepared.publish;
  } else {
    const prepared = await preparePersistAndFanout(
      db,
      env,
      createActivity,
      postApId,
    );
    statements = prepared.statements;
    publish = prepared.publish;
  }

  return {
    to,
    cc,
    audience: audience ?? [],
    tags,
    statements,
    async complete() {
      await publish();

      const persistedMentionFailures = await persistPostMentionProjections(db, {
        result: resolvedMentions,
        postApId,
        actorApId,
        parentAuthor,
        baseUrl,
        now: published,
      });

      const allowedRecipients =
        remoteRecipients.length === 0
          ? []
          : await filterDeliveryAudience(
              db,
              await resolveDeliveryAudience(db, {
                type: createActivity.type,
                actorApId,
                objectApId: postApId,
                wire: createActivity,
                object: {
                  visibility,
                  communityApId: community?.apId ?? null,
                },
              }),
              [...new Set(remoteRecipients)],
            );
      for (const recipient of allowedRecipients) {
        try {
          await enqueueDeliveryToActor(env, createActivity.id, recipient);
        } catch (error) {
          log.error("Failed to enqueue explicit Create delivery", {
            event: "posts.create.delivery_enqueue_failed",
            activityId: createActivity.id,
            recipient,
            error,
          });
        }
      }

      return {
        mentionFailures: [...mentionFailures, ...persistedMentionFailures],
      };
    },
  };
}

/** The stored post that an edit or a deletion changes. */
export type FederatedPost = {
  apId: string;
  inReplyTo: string | null;
  visibility: string;
  communityApId: string | null;
  toJson: string;
  ccJson: string;
  audienceJson: string;
};

export type PreparedPostChangeFederation = {
  readonly statements: readonly [D1Statement, ...D1Statement[]];
  /** Best-effort Queue wakeups after the statements have committed. */
  complete(): Promise<void>;
};

/**
 * Prepare the Update or Delete of a stored post for the audience that the post
 * had: the addressed actors, plus the community or the author's followers when
 * the post was sent to one of them.
 */
export async function preparePostChangeFederation(input: {
  db: Database;
  env: Env;
  activity: {
    id: string;
    type: "Update" | "Delete";
    actor: string;
    [key: string]: unknown;
  };
  post: FederatedPost;
}): Promise<PreparedPostChangeFederation> {
  const { db, env, activity, post } = input;
  const baseUrl = env.APP_URL;
  const explicitRecipients = new Set<string>();

  for (const iri of [
    ...safeJsonParse<string[]>(post.toJson, []),
    ...safeJsonParse<string[]>(post.ccJson, []),
  ]) {
    if (
      iri &&
      iri !== PUBLIC_COLLECTION &&
      !iri.endsWith("/followers") &&
      !isLocal(iri, baseUrl) &&
      isSafeRemoteUrl(iri)
    ) {
      explicitRecipients.add(iri);
    }
  }

  if (post.inReplyTo) {
    const parent = await db
      .select({ attributedTo: objects.attributedTo })
      .from(objects)
      .where(eq(objects.apId, post.inReplyTo))
      .get();
    if (
      parent?.attributedTo &&
      !isLocal(parent.attributedTo, baseUrl) &&
      isSafeRemoteUrl(parent.attributedTo)
    ) {
      explicitRecipients.add(parent.attributedTo);
    }
  }

  const audience = await resolveDeliveryAudience(db, {
    type: activity.type,
    actorApId: activity.actor,
    objectApId: post.apId,
    wire: activity,
    object: post,
  });
  const recipients = await filterDeliveryAudience(db, audience, [
    ...explicitRecipients,
  ]);

  let statements: readonly [D1Statement, ...D1Statement[]];
  let publish = async () => {};
  if (audience !== null && audience.memberOf.length === 0) {
    // The post was sent to its addressed actors only. A fan-out here would
    // disclose it. The activity and its exact recipients must survive together
    // with the local change; a lost Queue wakeup is repaired from the durable
    // outbox.
    const prepared = await prepareDeliveryResolutionJobs(
      db,
      recipients.map((recipientActorApId) => ({
        activityId: activity.id,
        recipientActorApId,
      })),
    );
    statements = [
      db.insert(activities).values({
        apId: activity.id,
        type: activity.type,
        actorApId: activity.actor,
        objectApId: post.apId,
        rawJson: JSON.stringify(activity),
        direction: "outbound",
      }) as D1Statement,
      ...prepared.statements,
    ];
  } else {
    const prepared = post.communityApId
      ? await preparePersistAndFanoutToCommunity(
          db,
          env,
          activity,
          post.apId,
          post.communityApId,
        )
      : await preparePersistAndFanout(db, env, activity, post.apId);
    statements = prepared.statements;
    publish = prepared.publish;
  }

  return {
    statements,
    async complete() {
      await publish();
      for (const recipient of recipients) {
        try {
          await enqueueDeliveryToActor(env, activity.id, recipient);
        } catch (error) {
          log.error("Failed to enqueue explicit delivery of a post change", {
            event: `posts.${activity.type.toLowerCase()}.delivery_enqueue_failed`,
            activityId: activity.id,
            recipient,
            error,
          });
        }
      }
    },
  };
}

/** Prepare a Tombstone Delete so its owner can co-commit local removal. */
export async function prepareDeletedPostFederation(input: {
  db: Database;
  env: Env;
  actorApId: string;
  post: FederatedPost;
}): Promise<PreparedPostChangeFederation> {
  const { db, env, actorApId, post } = input;
  const to = safeJsonParse<string[]>(post.toJson, []);
  const cc = safeJsonParse<string[]>(post.ccJson, []);
  return await preparePostChangeFederation({
    db,
    env,
    post,
    activity: {
      "@context": "https://www.w3.org/ns/activitystreams",
      id: activityApId(env.APP_URL, generateId()),
      type: "Delete",
      actor: actorApId,
      // The object is gone when the queue checks the recipients, so a Delete
      // of a community object must name the community itself. A Story has no
      // stored addressing.
      to:
        to.length === 0 && cc.length === 0 && post.communityApId
          ? [`${post.communityApId}/followers`]
          : to,
      cc,
      object: { id: post.apId, type: "Tombstone" },
    },
  });
}
