import { and, eq, type SQL } from "drizzle-orm";
import { actors, notDeleted } from "../../db/index.ts";

/**
 * The one rule for "is this row a local account?".
 *
 * Deletion keeps the `actors` row, its AP id and its signing key until the
 * queued Delete has drained. That row is signing material, not an account:
 * every lookup that addresses, serves, notifies, relates to or signs for a
 * local account goes through this predicate. The deliberate exceptions read
 * the row as a tombstone: deletion itself, the reaper, handle revival, the
 * Delete signer, and display joins over rows that already exist.
 */
export function liveLocalActor(...conditions: (SQL | undefined)[]): SQL {
  return and(notDeleted(actors), ...conditions)!;
}

/** The live local account with exactly this AP id. */
export function liveLocalActorById(apId: string): SQL {
  return liveLocalActor(eq(actors.apId, apId));
}
