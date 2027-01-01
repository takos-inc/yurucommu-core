import { isLocal } from "./ap-ids.ts";
import { isSafeRemoteUrl } from "./ssrf.ts";

export const MAX_REMOTE_ACTIVITY_ID_LENGTH = 2_048;

/** A bounded HTTP(S) Activity IRI suitable for an indexed/local lookup. */
export function isBoundedHttpActivityId(value: string): boolean {
  if (
    value.length === 0 ||
    value.length > MAX_REMOTE_ACTIVITY_ID_LENGTH ||
    value.trim() !== value ||
    /[\u0000-\u001f\u007f]/u.test(value)
  ) {
    return false;
  }
  try {
    const parsed = new URL(value);
    return (
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      !parsed.username &&
      !parsed.password
    );
  } catch {
    return false;
  }
}

/**
 * The id that the peer knows a stored inbound Follow by. The ledger keeps an
 * internal id as its key; the original envelope has the id that an Accept or a
 * Reject must name.
 */
export function peerFollowActivityId(
  requesterApId: string,
  storedActivityApId: string,
  rawJson: string | null | undefined,
): string {
  if (!rawJson) return storedActivityApId;
  try {
    const parsed: unknown = JSON.parse(rawJson);
    const wireId =
      parsed && typeof parsed === "object"
        ? (parsed as { id?: unknown }).id
        : undefined;
    return typeof wireId === "string" &&
      isTrustedRemoteActivityId(wireId, requesterApId)
      ? wireId
      : storedActivityApId;
  } catch {
    return storedActivityApId;
  }
}

/**
 * Return whether a peer-controlled Activity id is safe to reuse in an
 * outbound protocol reference.
 *
 * HTTP-signature verification binds the envelope actor, not an arbitrary id.
 * A reusable id must therefore be a bounded, credential-free HTTP(S) URL on
 * that actor's exact URL origin. Comparing only `host` is insufficient: it
 * treats an HTTPS downgrade, a non-HTTP scheme, and credential-bearing URL
 * spellings as if the actor had authority over them.
 */
export function isTrustedRemoteActivityId(
  value: string,
  actorApId: string,
  localBaseUrl?: string,
): boolean {
  if (
    !isBoundedHttpActivityId(value) ||
    actorApId.length === 0 ||
    actorApId.length > MAX_REMOTE_ACTIVITY_ID_LENGTH ||
    actorApId.trim() !== actorApId ||
    /[\u0000-\u001f\u007f]/u.test(actorApId) ||
    !isSafeRemoteUrl(value) ||
    !isSafeRemoteUrl(actorApId)
  ) {
    return false;
  }
  if (localBaseUrl && isLocal(value, localBaseUrl)) return false;

  try {
    return new URL(value).origin === new URL(actorApId).origin;
  } catch {
    return false;
  }
}
