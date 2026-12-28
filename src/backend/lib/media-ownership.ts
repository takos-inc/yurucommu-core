import { and, inArray, ne } from "drizzle-orm";
import {
  mediaBlobDeletionJobs,
  mediaUploadAttempts,
  mediaUploads,
  type Database,
} from "../../db/index.ts";
import { chunkForInClause } from "./chunk.ts";

// Mirrors the 67-entry escape table and 4-pass normalization in
// migrations/0034_staged_media_retention.sql (`media_staged_normalized` +
// `media_staged_filename_candidates`) so every string that the SQL trigger
// would journal into `media_staged_references` is checked for uploader
// ownership before the HTTP route commits the write.
const ESCAPES: readonly (readonly [string, string])[] = [
  ...Array.from(
    { length: 10 },
    (_, i) => [`%${(0x30 + i).toString(16)}`, String(i)] as const,
  ),
  ...Array.from({ length: 26 }, (_, i) => {
    const ch = String.fromCharCode(0x61 + i);
    return [
      [`%${(0x41 + i).toString(16)}`, ch] as const,
      [`%${(0x61 + i).toString(16)}`, ch] as const,
    ];
  }).flat(),
  ["%2e", "."],
  ["%09", "\t"],
  ["%0a", "\n"],
  ["%0d", "\r"],
  ["%25", "%"],
];

const HEX64_RE = /^[0-9a-f]{64}$/;
const THREE_CHAR_EXTS = new Set(["jpg", "png", "gif", "mp4"]);
const FOUR_CHAR_EXTS = new Set(["webm", "webp"]);
const MAX_SCALARS = 512;

function normalizeScalarLikeMediaStaged(raw: string): string {
  let value = raw.toLowerCase();
  for (let pass = 0; pass < 4 && value.includes("%"); pass++) {
    for (const [encoded, decoded] of ESCAPES) {
      if (value.includes(encoded)) {
        value = value.replaceAll(encoded, decoded).toLowerCase();
      }
    }
  }
  return value.replaceAll("\t", "").replaceAll("\n", "").replaceAll("\r", "");
}

function collectScalars(value: unknown, out: string[]): void {
  if (out.length >= MAX_SCALARS) return;
  if (typeof value === "string") {
    out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectScalars(item, out);
      if (out.length >= MAX_SCALARS) return;
    }
    return;
  }
  if (value && typeof value === "object") {
    for (const [key, entry] of Object.entries(
      value as Record<string, unknown>,
    )) {
      out.push(key);
      if (out.length >= MAX_SCALARS) return;
      collectScalars(entry, out);
      if (out.length >= MAX_SCALARS) return;
    }
  }
}

/**
 * Extract all `uploads/<key>` candidates referenced by `value`, matching both
 * `0034`'s exact 64-hex filename extraction (after 4-pass percent decoding)
 * and explicit `/media/<name>` or `uploads/<name>` paths (for legacy keys).
 */
export function extractReferencedMediaKeys(value: unknown): {
  canonicalKeys: string[];
  allKeys: string[];
} {
  const scalars: string[] = [];
  collectScalars(value, scalars);
  const canonicalKeys = new Set<string>();
  const allKeys = new Set<string>();

  for (const raw of scalars) {
    // Explicit /media/<file> or uploads/<file> references (covers legacy keys).
    for (const match of raw.matchAll(
      /(?:\/media\/|uploads\/)([^/?#\s"'\\]+)/g,
    )) {
      const filename = match[1];
      if (filename && !filename.includes("..")) {
        allKeys.add(`uploads/${filename}`);
      }
    }

    const normalized = normalizeScalarLikeMediaStaged(raw);
    let pos = normalized.indexOf(".");
    while (pos !== -1) {
      if (pos >= 64) {
        const stem = normalized.slice(pos - 64, pos);
        if (HEX64_RE.test(stem)) {
          const ext4 = normalized.slice(pos + 1, pos + 5);
          const ext3 = normalized.slice(pos + 1, pos + 4);
          if (FOUR_CHAR_EXTS.has(ext4)) {
            const key = `uploads/${stem}.${ext4}`;
            canonicalKeys.add(key);
            allKeys.add(key);
          } else if (THREE_CHAR_EXTS.has(ext3)) {
            const key = `uploads/${stem}.${ext3}`;
            canonicalKeys.add(key);
            allKeys.add(key);
          }
        }
      }
      pos = normalized.indexOf(".", pos + 1);
    }
  }

  return {
    canonicalKeys: [...canonicalKeys],
    allKeys: [...allKeys],
  };
}

/**
 * Return `true` when `value` references any uploaded media blob owned by a
 * different account than `actorApId`. Prevents an authenticated actor from
 * pinning another actor's blob in `media_staged_references` and blocking
 * victim media reclamation or account deletion.
 */
export async function hasForeignMediaReference(
  db: Database,
  actorApId: string,
  value: unknown,
): Promise<boolean> {
  const { canonicalKeys, allKeys } = extractReferencedMediaKeys(value);
  if (allKeys.length === 0) return false;

  for (const chunk of chunkForInClause(allKeys)) {
    const foreignUpload = await db
      .select({ id: mediaUploads.id })
      .from(mediaUploads)
      .where(
        and(
          inArray(mediaUploads.r2Key, chunk),
          ne(mediaUploads.uploaderApId, actorApId),
        ),
      )
      .limit(1)
      .get();
    if (foreignUpload) return true;
  }

  // Also check in-flight upload attempts and pending deletion jobs for
  // canonical 64-hex keys so pre-0035 jobs without media_uploads metadata or
  // concurrent uploads cannot be pinned by another actor either.
  for (const chunk of chunkForInClause(canonicalKeys)) {
    const [foreignJob, foreignAttempt] = await Promise.all([
      db
        .select({ r2Key: mediaBlobDeletionJobs.r2Key })
        .from(mediaBlobDeletionJobs)
        .where(
          and(
            inArray(mediaBlobDeletionJobs.r2Key, chunk),
            ne(mediaBlobDeletionJobs.uploaderApId, actorApId),
          ),
        )
        .limit(1)
        .get(),
      db
        .select({ id: mediaUploadAttempts.id })
        .from(mediaUploadAttempts)
        .where(
          and(
            inArray(mediaUploadAttempts.r2Key, chunk),
            ne(mediaUploadAttempts.uploaderApId, actorApId),
          ),
        )
        .limit(1)
        .get(),
    ]);
    if (foreignJob || foreignAttempt) return true;
  }

  return false;
}
