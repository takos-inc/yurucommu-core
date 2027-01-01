import { oauthSubject } from "./oauth-actor.ts";

/**
 * A subject becomes part of storage keys and URLs, so it must be one path
 * segment that needs no encoding. Takosumi Accounts issues `tsub_<base64url>`.
 */
export function isSafeSubject(subject: unknown): subject is string {
  return (
    typeof subject === "string" &&
    /^[A-Za-z0-9_-][A-Za-z0-9._~-]{0,254}$/.test(subject)
  );
}

/**
 * The one place that turns a subject into the storage prefix of its files. The
 * closing slash keeps one subject apart from another that it begins.
 */
function hostedPrefix(subject: string | null): string | null {
  return isSafeSubject(subject) ? `hosted/${subject}/` : null;
}

/** One app's files. The same string, below the origin, is its public path. */
export function hostedAppPrefix(
  subject: string,
  appName: string,
): string | null {
  const prefix = hostedPrefix(subject);
  return prefix !== null && /^[a-zA-Z0-9_-]{1,64}$/.test(appName)
    ? `${prefix}${appName}/`
    : null;
}

/**
 * The files of every app that an account deployed, or null for an account that
 * cannot have deployed one: a deploy needs a safe Takosumi subject.
 */
export function hostedAccountPrefix(takosUserId: string | null): string | null {
  return hostedPrefix(oauthSubject("takos", takosUserId));
}
