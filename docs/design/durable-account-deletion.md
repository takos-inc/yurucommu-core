# Durable local account deletion

Core reserves the exact signing-key incarnations of a local account and its
owned personas before teardown. This is a shared lifecycle guarantee, not a
single-owner registration policy. Yurucommu opts into its own single-owner
composition; generic Core and Yurumeet retain their principal semantics.

Migration `0031_account_deletion_reservations.sql` adds the operation, target,
authored-object snapshot, atomic assertion and upload-attempt tables and write
fences. It does not rebuild or discard existing product tables. Both product
consumers must apply the owning migration before serving the updated engine.

## Reservation and retry

The durable operation records the root signing key, all live owned personas,
and one stable outbound Delete intent per target. A child deleting itself
reserves only that child. Target discovery uses one set-based atomic batch,
including legacy families larger than the current persona-creation limit.

The renewable two-minute lease authorizes one worker. Expiry transfers execution
with a compare-and-swap; it never removes the reservation or permits login,
revival, persona creation, or ordinary writes. Every destructive database batch
asserts the current token, lease and signing-key incarnation atomically with its
payload. Authenticated requests admitted before reservation must recheck their
identity and reservation at write time. Raw driver/prepared-write escapes on
that request facade fail closed.

Trusted lifecycle SQL uses a lazy driver-prepared batch item. Drizzle 0.45.2's
raw `db.run(SQL)` batch item lacks the prepared statement required by native
D1 for bound parameters; libsql/proxy tests alone do not expose that difference.
The engine helper retains the driver's raw result mapping and constructs no
SQL effect before batch execution. It requires the owning unguarded session,
which a request facade refuses to expose. Lifecycle items are still submitted
through the token-guarded batch. Requalify this pinned internal ORM contract
when upgrading Drizzle.

Failures preserve the operation and targets. All actors stay live and original
sessions remain deletion-only retry authority until every cascade completes.
The final atomic batch tombstones all targets, removes their sessions and then
releases the plan. Retention resumes up to two expired operations per pass even
after login sessions expire. Migration0035 removes the target's authored/profile
source references before
claiming supported media keys. Metadata is removed at the atomic permanent key
claim; provider success acknowledges only the matching durable deletion jobs.
Surviving community/foreign references or unsupported historical keys preserve
metadata/bytes and block cascade completion for explicit reconciliation. A stale
worker cannot acknowledge a successor's work.

## Upload coordination

An upload commits an immutable uploader/signing-key/blob-key attempt in phase
`putting` before calling ObjectStore.put. New attempts are refused once the
actor or its owner is reserved. After the put promise settles successfully,
metadata adoption and attempt removal happen in one guarded atomic batch. An
admission or database failure rolls back that adoption.

After any settled put failure, including a provider rejection that may already
have written bytes, a narrow request cleanup capability changes only that exact
attempt to `cleanup`. Object-store deletion must succeed before its row can be
acknowledged. A failed storage delete or acknowledgment retains the key for
retry. Retention drains up to 50 cleanup attempts, and account deletion also
reconciles attempts for every target, including already-completed cascades.
Any remaining attempt blocks final tombstoning and plan release.

**Recovery limit:** A process may disappear after persisting `putting`, or after
put settlement without persisting its transition. ObjectStore has no external
write fence or cancellation guarantee. Neither attempt age nor deletion-lease
expiry proves that a delayed put cannot still land. Core therefore never expires
or deletes a putting attempt, and does not report completed account erasure in
that state. Automatic abandoned-operation recovery covers retryable cascades
and settled cleanup, not an unknown external-write outcome.

Such a row needs an operator/provider reconciliation contract: retain its exact
attempt/key/actor identity, establish that every writer capable of putting that
key has terminated or that storage fences it, then durably mark settlement and
retry deletion. A timestamp or one successful blob delete is insufficient proof.
This source change provides no public mutation endpoint or automatic override
for that operation. Operator authorization, backup/restore evidence, and proof
of write quiescence remain separate requirements.

## Hosted apps

A person can deploy apps with an access token (`POST /api/apps/:name/deploy`).
The files are stored and served below `hosted/<subject>/`, where the subject is
the one in the person's `takos:<subject>` id. No table records them.
`src/backend/lib/hosted-apps.ts` is the only code that builds this prefix, and
it refuses a subject that is not one plain path segment.

Each target's cascade removes its hosted files before its media, and every run
looks for them again before the final batch. The prefix comes from the live
actor row, because the tombstone no longer has the subject. Each page lists what
is left from the beginning, so an interrupted run leaves no position to record
and a repeat is harmless. One run removes at most 5 pages of 100 files for each
target; an account with more keeps its reservation and the next run continues.
The worker renews its lease before each listing and each deletion, because the
same person may sign in again afterwards and deploy to the same keys.

A deploy records one attempt in `media_upload_attempts` before its first put and
removes it after its last one. The same trigger therefore refuses a deploy to a
reserved or deleted account, and a deletion cannot finish while a deploy writes.
The recovery limit above applies to this attempt too. Its key names no object.

`ObjectStore.list` is optional. R2, `edge.objects`, the managed object bucket
and the Bun file store implement it; the S3 fetch adapter does not, because its
host supplies requests for single objects only. A store without it accepts no
deploy. A deletion on such a store continues and logs
`actors.account.hosted_files_unlisted`, because files that an older version
stored there cannot be told from none.

Accounts deleted before this rule kept their hosted files, and nothing in the
database leads to them. An operator can compare the subjects below `hosted/`
with the `takos:` ids of actors that are not deleted. Do this only while the
instance accepts no sign-in and no deploy: the comparison does not stop a person
from returning with the same subject.

## What the retained row is not

After the final batch the `actors` row, its AP id and its signing key remain
until the queued Delete has drained. The row is signing material, not an
account. `src/backend/lib/live-local-actor.ts` holds the one predicate for "is
this a local account"; every lookup that addresses, serves, relates to or signs
for a local account uses it. A deleted account's inbox, collections, actor
document and WebFinger answer 404, the shared inbox answers 422 for an activity
that names only that account, and local follows and direct messages answer 404.

The delivery worker still resolves the retained key, but only for `Delete`
activities. Any other queued activity ends as `failed` /
`signing_actor_deleted` without a request. Core serves no ActivityPub
`Tombstone` document for an actor: peers verify the Delete with the key they
already hold.

An AP id is derived from the handle, so registering a freed handle reuses the
id, whether the old row is still retained or already reaped. The batch that
claims the id therefore removes follows in both directions (with counterparty
counts), inbox and recipient rows, community invitations and join requests, and
activities still keyed by it, and community memberships with their count. Other
accounts' blocks and mutes of the id stay.

Objects by other authors that name the id in `to`/`cc` are retained, and the
read gate honours those names. The same batch renames the id there to
`<id>#former-<random>`, which no account can hold. Posts, messages, replies,
interactions and attachments addressed to the previous account therefore stay
closed to the new one, and the author keeps them as a separate thread. Content
and mention links are not changed. If one of these objects is reserved by a
deletion in progress, the registration fails and can be retried afterwards.
Migration 0044 covers names reused before this; see
[migrations](../../migrations/README.md#migration-0044-and-reused-names).

## Evidence boundary

Portable SQLite tests establish local ordering and rollback; native D1 tests
must separately qualify trigger behavior, batch atomicity, affected-row metadata
and migration preservation. Synthetic storage failure/timing tests do not prove
a real provider's put/deletion behavior. Existing operator data update/restore,
published-package adoption and public issuer/runtime qualification are separate.

SQL cannot retract an already signed or in-flight ActivityPub Delete. Immediate
reuse of the same AP ID requires an explicit federation identity/quiescence
policy; a local operation lease does not prove remote non-reuse safety.
