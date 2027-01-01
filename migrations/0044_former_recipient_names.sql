-- Separate retained private objects from a later account that reuses the name
-- of the account they were written to.
--
-- A local actor id is derived from its handle, and the read gate honours the
-- ids in to_json / cc_json. Registration now renames a previous holder's id in
-- those lists. This file does the same once for names reused before that, and
-- only where the stored data shows that the current account was not the
-- addressee:
--   * a conversation message without the recipient row that every delivery to a
--     local account commits with the message (registration removed that row);
--   * a local private object published before the current account was created.
--
-- No row is deleted and no content changes. The author keeps the conversation
-- as a separate thread. Re-running after an interruption is safe: a renamed id
-- no longer equals any account id.
CREATE TABLE IF NOT EXISTS former_recipient_names (
  object_ap_id TEXT NOT NULL,
  recipient_ap_id TEXT NOT NULL,
  PRIMARY KEY (object_ap_id, recipient_ap_id)
);

INSERT OR IGNORE INTO former_recipient_names (object_ap_id, recipient_ap_id)
SELECT o.ap_id, a.ap_id
FROM objects AS o
JOIN json_each(CASE WHEN json_valid(o.to_json) THEN o.to_json ELSE '[]' END) AS named
JOIN actors AS a ON a.ap_id = named.value AND a.deleted_at IS NULL
WHERE o.visibility IN ('direct', 'followers')
  AND named.type = 'text'
  AND a.ap_id <> o.attributed_to
  AND (
    (o.is_local = 1 AND o.published < a.created_at)
    OR (
      o.visibility = 'direct' AND o.type = 'Note'
      AND o.conversation IS NOT NULL AND o.community_ap_id IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM object_recipients AS r
        WHERE r.object_ap_id = o.ap_id AND r.recipient_ap_id = a.ap_id AND r.type = 'to'
      )
    )
  );

INSERT OR IGNORE INTO former_recipient_names (object_ap_id, recipient_ap_id)
SELECT o.ap_id, a.ap_id
FROM objects AS o
JOIN json_each(CASE WHEN json_valid(o.cc_json) THEN o.cc_json ELSE '[]' END) AS named
JOIN actors AS a ON a.ap_id = named.value AND a.deleted_at IS NULL
WHERE o.visibility IN ('direct', 'followers')
  AND named.type = 'text'
  AND a.ap_id <> o.attributed_to
  AND (
    (o.is_local = 1 AND o.published < a.created_at)
    OR (
      o.visibility = 'direct' AND o.type = 'Note'
      AND o.conversation IS NOT NULL AND o.community_ap_id IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM object_recipients AS r
        WHERE r.object_ap_id = o.ap_id AND r.recipient_ap_id = a.ap_id AND r.type = 'to'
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
