-- Separate retained private objects from a later account that reuses the name
-- of the account they were written to.
--
-- A local actor id is derived from its handle, and the read gate honours the
-- ids in to_json / cc_json. Registration now renames a previous holder's id in
-- those lists. This file does the same once for names reused before that, and
-- only on positive evidence: this server stored the object before the current
-- account row was created, so the id it names belonged to an earlier row.
--
-- A missing object_recipients row is NOT such evidence. Releases up to v1.2.6
-- wrote it separately from the message and could deliver without it, and an
-- interrupted deletion can remove it from an account that still exists.
--
-- No row is deleted and no content changes. The author keeps the conversation
-- as a separate thread. Re-running after an interruption is safe: a renamed id
-- no longer equals any account id.
CREATE TABLE IF NOT EXISTS former_recipient_names (
  object_ap_id TEXT NOT NULL,
  recipient_ap_id TEXT NOT NULL,
  PRIMARY KEY (object_ap_id, recipient_ap_id)
);

-- Local objects: `published` is this server's clock and no edit changes it or
-- the addressees. julianday() because the two columns use different text
-- formats; the minute allows for two writers whose clocks disagree slightly.
INSERT OR IGNORE INTO former_recipient_names (object_ap_id, recipient_ap_id)
SELECT o.ap_id, a.ap_id
FROM objects AS o
JOIN json_each(CASE WHEN json_valid(o.to_json) THEN o.to_json ELSE '[]' END) AS named
JOIN actors AS a ON a.ap_id = named.value AND a.deleted_at IS NULL
WHERE o.visibility IN ('direct', 'followers')
  AND named.type = 'text'
  AND a.ap_id <> o.attributed_to
  AND o.is_local = 1
  AND julianday(o.published) < julianday(a.created_at, '-1 minutes');

INSERT OR IGNORE INTO former_recipient_names (object_ap_id, recipient_ap_id)
SELECT o.ap_id, a.ap_id
FROM objects AS o
JOIN json_each(CASE WHEN json_valid(o.cc_json) THEN o.cc_json ELSE '[]' END) AS named
JOIN actors AS a ON a.ap_id = named.value AND a.deleted_at IS NULL
WHERE o.visibility IN ('direct', 'followers')
  AND named.type = 'text'
  AND a.ap_id <> o.attributed_to
  AND o.is_local = 1
  AND julianday(o.published) < julianday(a.created_at, '-1 minutes');

-- Remote one-to-one messages: a peer chooses `published`, so use the time this
-- server stored the Create activity. An Update can address an old message to
-- the current account, and always writes that account's recipient row.
INSERT OR IGNORE INTO former_recipient_names (object_ap_id, recipient_ap_id)
SELECT o.ap_id, a.ap_id
FROM objects AS o
JOIN json_each(CASE WHEN json_valid(o.to_json) THEN o.to_json ELSE '[]' END) AS named
JOIN actors AS a ON a.ap_id = named.value AND a.deleted_at IS NULL
WHERE o.visibility = 'direct'
  AND o.type = 'Note'
  AND o.conversation IS NOT NULL
  AND o.community_ap_id IS NULL
  AND named.type = 'text'
  AND a.ap_id <> o.attributed_to
  AND o.is_local = 0
  AND EXISTS (
    SELECT 1 FROM activities AS received
    WHERE received.object_ap_id = o.ap_id
      AND received.type = 'Create'
      AND julianday(received.created_at) < julianday(a.created_at, '-1 minutes')
  );

-- The current account was recorded as a recipient of this very object.
DELETE FROM former_recipient_names
WHERE EXISTS (
  SELECT 1 FROM object_recipients AS r
  WHERE r.object_ap_id = former_recipient_names.object_ap_id
    AND r.recipient_ap_id = former_recipient_names.recipient_ap_id
    AND r.type = 'to'
);

-- Every release removes an account's inbox, recipient rows, posts and follows
-- when it deletes the account. Any of them older than the account row means the
-- row was rebuilt (a restore or a repeated owner bootstrap), not reused: its
-- creation time proves nothing, so leave everything addressed to it alone.
DELETE FROM former_recipient_names
WHERE recipient_ap_id IN (
  SELECT a.ap_id FROM actors AS a
  WHERE a.ap_id IN (SELECT recipient_ap_id FROM former_recipient_names)
    AND (
      EXISTS (
        SELECT 1 FROM inbox AS i WHERE i.actor_ap_id = a.ap_id
          AND julianday(i.created_at) < julianday(a.created_at, '-1 minutes')
      )
      OR EXISTS (
        SELECT 1 FROM object_recipients AS r WHERE r.recipient_ap_id = a.ap_id
          AND julianday(r.created_at) < julianday(a.created_at, '-1 minutes')
      )
      OR EXISTS (
        SELECT 1 FROM objects AS own WHERE own.attributed_to = a.ap_id
          AND julianday(own.published) < julianday(a.created_at, '-1 minutes')
      )
      OR EXISTS (
        SELECT 1 FROM follows AS f
        WHERE (f.follower_ap_id = a.ap_id OR f.following_ap_id = a.ap_id)
          AND julianday(f.created_at) < julianday(a.created_at, '-1 minutes')
      )
    )
);

-- An account deletion in progress owns its objects; its write fence would
-- refuse the update and these rows are about to be removed.
DELETE FROM former_recipient_names
WHERE object_ap_id IN (
  SELECT o.ap_id FROM objects AS o
  WHERE o.attributed_to IN (SELECT actor_ap_id FROM account_deletion_targets)
    OR o.ap_id IN (SELECT object_ap_id FROM account_deletion_object_targets)
    OR o.in_reply_to IN (SELECT object_ap_id FROM account_deletion_object_targets)
);

UPDATE objects
SET to_json = CASE WHEN json_valid(to_json) THEN (
      SELECT json_group_array(renamed.value) FROM (
        SELECT CASE WHEN f.recipient_ap_id IS NULL THEN entry.value
                    ELSE entry.value || '#former' END AS value
        FROM json_each(objects.to_json) AS entry
        LEFT JOIN former_recipient_names AS f
          ON f.object_ap_id = objects.ap_id AND f.recipient_ap_id = entry.value
        ORDER BY entry.key
      ) AS renamed
    ) ELSE to_json END,
    cc_json = CASE WHEN json_valid(cc_json) THEN (
      SELECT json_group_array(renamed.value) FROM (
        SELECT CASE WHEN f.recipient_ap_id IS NULL THEN entry.value
                    ELSE entry.value || '#former' END AS value
        FROM json_each(objects.cc_json) AS entry
        LEFT JOIN former_recipient_names AS f
          ON f.object_ap_id = objects.ap_id AND f.recipient_ap_id = entry.value
        ORDER BY entry.key
      ) AS renamed
    ) ELSE cc_json END
WHERE ap_id IN (SELECT object_ap_id FROM former_recipient_names);

DROP TABLE former_recipient_names;
