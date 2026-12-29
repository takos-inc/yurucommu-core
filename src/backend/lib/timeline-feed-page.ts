import { and, desc, type SQL } from "drizzle-orm";
import { objects, type Database } from "../../db/index.ts";
import type { BatchResponse } from "drizzle-orm/batch";
import type { BatchDatabase, D1Statement } from "../../db/database.ts";
import { selectViewerPostInteractionRows } from "./post-interaction-rows.ts";
import { formatUsername } from "./ap-ids.ts";
import { chunkForInClause } from "./chunk.ts";
import { selectActorDisplayRows } from "./actor-display-info.ts";
import {
  formatPostFeedFields,
  postFeedColumns,
  type PostFeedRow,
} from "./post-feed-fields.ts";

// Explicit column projection for timeline feeds. Selecting `*` pulls the large
// `raw_json` blob (plus other unused columns like to_json/cc_json/audience_json/
// conversation/end_time) on every row only for the formatter to discard them.
const POST_FEED_COLUMNS = postFeedColumns();

// Keep the builder lazy: each feed awaits this same Drizzle thenable after
// constructing its audience, moderation, and cursor predicates.
export function selectTimelineRows(
  db: Database,
  conditions: readonly (SQL | undefined)[],
  limit: number,
  offset: number,
) {
  return db
    .select(POST_FEED_COLUMNS)
    .from(objects)
    .where(and(...conditions))
    .orderBy(desc(objects.published), desc(objects.apId))
    .limit(limit + 1)
    .offset(offset);
}

type AuthorInfo = {
  preferredUsername: string | null;
  name: string | null;
  iconUrl: string | null;
};
const NULL_AUTHOR: AuthorInfo = {
  preferredUsername: null,
  name: null,
  iconUrl: null,
};

// Drizzle preserves the query order and maps each result through its own
// projection. A driver without batch can run these independent reads together.
// Never repeat a failed batch by falling back to individual queries.
type FeedRead = D1Statement & PromiseLike<unknown>;
async function readPageDetails<T extends readonly [FeedRead, ...FeedRead[]]>(
  db: Database,
  queries: T,
): Promise<BatchResponse<T>> {
  const adapter = db as Partial<BatchDatabase>;
  const rows =
    typeof adapter.batch === "function"
      ? await adapter.batch(queries)
      : await Promise.all(queries);
  if (
    !Array.isArray(rows) ||
    rows.length !== queries.length ||
    !rows.every(Array.isArray)
  ) {
    throw new Error("Incomplete timeline lookup");
  }
  return rows as BatchResponse<T>;
}

// Format a post row and its resolved author/interaction data into the API response shape
function formatPost(
  p: PostFeedRow,
  authorMap: Map<string, AuthorInfo>,
  interactions: {
    likedSet: Set<string>;
    bookmarkedSet: Set<string>;
    repostedSet: Set<string>;
  },
): Record<string, unknown> {
  const author = authorMap.get(p.attributedTo) || NULL_AUTHOR;
  return {
    ap_id: p.apId,
    type: p.type,
    author: {
      ap_id: p.attributedTo,
      username: formatUsername(p.attributedTo, author.preferredUsername),
      preferred_username: author.preferredUsername,
      name: author.name,
      icon_url: author.iconUrl,
    },
    ...formatPostFeedFields(p),
    liked: interactions.likedSet.has(p.apId),
    bookmarked: interactions.bookmarkedSet.has(p.apId),
    reposted: interactions.repostedSet.has(p.apId),
  };
}

// Batch-resolve authors and interactions, then format posts for API response
export async function resolveAndFormatPosts(
  db: Database,
  posts: PostFeedRow[],
  viewerApId: string,
): Promise<Record<string, unknown>[]> {
  const result: Record<string, unknown>[] = [];
  // A full page may exceed D1's bind limit. Bound both the author and post
  // lists before preparing any queries, leaving room for the viewer parameter.
  for (const page of chunkForInClause(posts)) {
    const authors = [...new Set(page.map((post) => post.attributedTo))];
    const ids = [...new Set(page.map((post) => post.apId))];
    const actors = [
      selectActorDisplayRows(db, "local", authors),
      selectActorDisplayRows(db, "cached", authors),
    ] as const;
    const [local, cached, liked = [], bookmarked = [], reposted = []] =
      viewerApId
        ? await readPageDetails(db, [
            ...actors,
            selectViewerPostInteractionRows(db, "like", viewerApId, ids),
            selectViewerPostInteractionRows(db, "bookmark", viewerApId, ids),
            selectViewerPostInteractionRows(db, "announce", viewerApId, ids),
          ] as const)
        : await readPageDetails(db, actors);

    const authorMap = new Map<string, AuthorInfo>();
    for (const actor of cached) authorMap.set(actor.apId, actor);
    for (const actor of local) authorMap.set(actor.apId, actor);
    const interactions = {
      likedSet: new Set(liked.map((row) => row.objectApId)),
      bookmarkedSet: new Set(bookmarked.map((row) => row.objectApId)),
      repostedSet: new Set(reposted.map((row) => row.objectApId)),
    };
    for (const post of page)
      result.push(formatPost(post, authorMap, interactions));
  }
  return result;
}
