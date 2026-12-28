-- Scope object media-reference journaling to local objects (is_local = 1).
-- Remote federated ActivityPub objects (is_local = 0) never own local object
-- storage blobs and must not pin local media in media_staged_references or
-- create global media_staged_ambiguity blockers.
DELETE FROM media_staged_references
WHERE source_kind = 'object'
  AND EXISTS (
    SELECT 1 FROM objects
    WHERE objects.ap_id = media_staged_references.source_id
      AND objects.is_local = 0
  );

DELETE FROM media_staged_ambiguity
WHERE source_kind = 'object'
  AND EXISTS (
    SELECT 1 FROM objects
    WHERE objects.ap_id = media_staged_ambiguity.source_id
      AND objects.is_local = 0
  );

DROP TRIGGER IF EXISTS media_staged_objects_insert;
DROP TRIGGER IF EXISTS media_staged_objects_update;

CREATE TRIGGER media_staged_objects_insert AFTER INSERT ON objects
WHEN NEW.is_local = 1
BEGIN
  INSERT INTO media_staged_source_inputs(source_kind,source_id,payload,is_json)
    VALUES('object',NEW.ap_id,coalesce(NEW.attachments_json,'[]'),1);
END;

CREATE TRIGGER media_staged_objects_update AFTER UPDATE OF ap_id,attachments_json,is_local ON objects
WHEN NEW.ap_id IS NOT OLD.ap_id
  OR NEW.attachments_json IS NOT OLD.attachments_json
  OR NEW.is_local IS NOT OLD.is_local
BEGIN
  DELETE FROM media_staged_references WHERE source_kind='object' AND source_id=OLD.ap_id;
  DELETE FROM media_staged_ambiguity WHERE source_kind='object' AND source_id=OLD.ap_id;
  INSERT INTO media_staged_source_inputs(source_kind,source_id,payload,is_json)
    SELECT 'object',NEW.ap_id,coalesce(NEW.attachments_json,'[]'),1
    WHERE NEW.is_local = 1;
END;
