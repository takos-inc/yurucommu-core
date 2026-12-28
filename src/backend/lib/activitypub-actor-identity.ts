/**
 * Preserve the legacy canonical spelling used by persisted actor keys.
 *
 * URL parsing folds scheme/host/default ports and fragments are removed. The
 * historical terminal-string slash rule also collapses a query ending in "/".
 * Authority comparisons must use isSameActivityPubActor, which checks queries
 * separately. Changing this stored representation needs its own data/key
 * compatibility work; an authority fix must not silently rewrite those keys.
 */
export function normalizeActivityPubActorId(value: string): string | null {
  try {
    const url = new URL(value);
    url.hash = "";
    let normalized = `${url.protocol}//${url.host}${url.pathname}${url.search}`;
    if (normalized.endsWith("/")) normalized = normalized.slice(0, -1);
    return normalized;
  } catch {
    return null;
  }
}

/**
 * Canonicalize an HTTP(S) ActivityPub actor URL to WHATWG URL form while
 * preserving any trailing `/` inside a non-empty query string. Resolves scheme
 * and host case, default ports (including zero-padded spellings like `:0443`),
 * path dot-segments, backslashes, empty `?`, `#fragment`, and a single
 * trailing path `/` when no query is present.
 */
export function canonicalizeActivityPubActorId(value: string): string | null {
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    url.hash = "";
    let pathname = url.pathname;
    if (!url.search && pathname.endsWith("/")) {
      pathname = pathname.slice(0, -1);
    }
    return `${url.protocol}//${url.host}${pathname}${url.search}`;
  } catch {
    return null;
  }
}

/**
 * True when `value` is an HTTP(S) URL whose SQL-normalized form (folding only
 * scheme/host case, literal `:443`/`:80`, `#fragment`, and a single trailing
 * path `/`) equals its WHATWG canonical URL. Rejects path dot-segments,
 * backslashes, trailing empty `?`, and non-standard default port spellings
 * such as `:0443` that would otherwise diverge between JS and SQL matchers.
 */
export function isSqlCompatibleActivityPubActorId(value: string): boolean {
  const canonical = canonicalizeActivityPubActorId(value);
  if (!canonical) return false;
  let cleaned = value;
  const hashIdx = cleaned.indexOf("#");
  if (hashIdx >= 0) cleaned = cleaned.slice(0, hashIdx);
  if (cleaned.endsWith("/") && !cleaned.includes("?")) {
    cleaned = cleaned.slice(0, -1);
  }
  const sep = cleaned.indexOf("://");
  if (sep <= 0) return false;
  const scheme = cleaned.slice(0, sep).toLowerCase();
  if (scheme !== "http" && scheme !== "https") return false;
  const tail = cleaned.slice(sep + 3);
  const slashIdx = tail.indexOf("/");
  const queryIdx = tail.indexOf("?");
  let boundary = -1;
  if (slashIdx === -1) boundary = queryIdx;
  else if (queryIdx === -1) boundary = slashIdx;
  else boundary = Math.min(slashIdx, queryIdx);
  let authority = (
    boundary === -1 ? tail : tail.slice(0, boundary)
  ).toLowerCase();
  if (authority.length === 0 || authority.includes("@")) return false;
  if (scheme === "https" && authority.endsWith(":443")) {
    authority = authority.slice(0, -4);
  } else if (scheme === "http" && authority.endsWith(":80")) {
    authority = authority.slice(0, -3);
  }
  const pathQuery =
    boundary === -1
      ? ""
      : tail[boundary] === "?"
        ? `/${tail.slice(boundary)}`
        : tail.slice(boundary);
  return `${scheme}://${authority}${pathQuery}` === canonical;
}

/**
 * Compare two actor IRIs using exactly the equivalence accepted when binding
 * an Activity actor to its verified HTTP-signature key owner.
 */
export function isSameActivityPubActor(
  left: string | null | undefined,
  right: string | null | undefined,
): boolean {
  if (!left || !right) return false;
  if (left === right) return true;
  // Legacy canonical strings are persisted as keys. Do not change those keys
  // when enforcing the stricter, documented actor-authority comparison.
  try {
    if (new URL(left).search !== new URL(right).search) return false;
  } catch {
    return false;
  }
  const normalizedLeft = normalizeActivityPubActorId(left);
  const normalizedRight = normalizeActivityPubActorId(right);
  return (
    normalizedLeft !== null &&
    normalizedRight !== null &&
    normalizedLeft === normalizedRight
  );
}

/**
 * Extract the actor URL from a keyId (strips the fragment, e.g. "#main-key").
 */
export function signingActorFromKeyId(
  keyId: string | undefined,
): string | undefined {
  if (!keyId) return undefined;
  return keyId.includes("#") ? keyId.split("#")[0] : keyId;
}

/**
 * Check whether the verified HTTP-signature key owner differs from the
 * claimed actor. Actor-scoped operations require this identity binding.
 *
 * Two actors on the same server can hold distinct signing keys. Accepting
 * one actor's key for another actor requires independent verification of
 * the forwarded object's integrity, which inbox and RTC ingress do not do.
 */
export function isActorMismatch(
  signingActorUrl: string | undefined,
  actor: string,
): boolean {
  if (!signingActorUrl) return true;
  return !isSameActivityPubActor(signingActorUrl, actor);
}
