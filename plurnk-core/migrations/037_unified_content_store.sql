-- MIGRATE: 37 unify packet_items into contents and deduplicate turns.packet assistantRaw
-- Released in 12.1.0 and frozen ({§db-migrations}).
-- {§db-migrations} {§content-store} {§packet}
CREATE TEMP TABLE IF NOT EXISTS _support_floor_probe (id INTEGER);
CREATE TEMP TRIGGER _support_floor_guard BEFORE INSERT ON _support_floor_probe
WHEN EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'workspaces')
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'workspaces_project_root')
BEGIN
    SELECT RAISE(ABORT, 'database schema (version ' || (SELECT user_version FROM pragma_user_version) || ') precedes the 8.0.0 support floor (schema version 25); point PLURNK_SERVICE_DB_PATH at a new file or move the database and its -wal and -shm sidecars aside once every daemon holding it has stopped ({§db-migrations})');
END;
INSERT INTO _support_floor_probe (id) VALUES (1);
DROP TABLE _support_floor_probe;

INSERT OR IGNORE INTO contents (hash, content)
SELECT hash, text FROM packet_items;

DROP TRIGGER IF EXISTS sessions_fork_copies_history;
DROP TRIGGER IF EXISTS turn_inference_evidence_insert;
DROP VIEW IF EXISTS turn_inference_evidence;
DROP VIEW IF EXISTS turn_packets;
DROP INDEX IF EXISTS turn_section_items_item_hash;

CREATE TABLE turn_section_items_new (
    turn_id    INTEGER NOT NULL,
    section    INTEGER NOT NULL,
    position   INTEGER NOT NULL CHECK (position >= 0),
    content_id INTEGER NOT NULL REFERENCES contents(id),
    PRIMARY KEY (turn_id, section, position),
    FOREIGN KEY (turn_id, section) REFERENCES turn_sections(turn_id, position) ON DELETE CASCADE
) STRICT, WITHOUT ROWID;

INSERT INTO turn_section_items_new (turn_id, section, position, content_id)
SELECT tsi.turn_id, tsi.section, tsi.position, c.id
FROM turn_section_items tsi
JOIN contents c ON c.hash = tsi.item_hash;

DROP TABLE turn_section_items;
ALTER TABLE turn_section_items_new RENAME TO turn_section_items;
CREATE INDEX turn_section_items_content_id ON turn_section_items (content_id);
DROP TABLE packet_items;

UPDATE turns
SET packet = json_remove(packet, '$.assistantReplay')
WHERE packet IS NOT NULL
  AND json_type(packet, '$.assistantReplay') IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM turn_sections ts WHERE ts.turn_id = turns.id);

UPDATE turns
SET packet = json_set(packet, '$.assistantRaw', json('null'))
WHERE packet IS NOT NULL
  AND json_type(packet, '$.assistant') = 'object'
  AND json_type(packet, '$.assistantRaw') != 'null'
  AND EXISTS (
      SELECT 1
      FROM inference_calls ic
      JOIN turn_attempts a ON a.model_call_id = ic.id AND a.accepted = 1
      JOIN model_call_responses r ON r.id = ic.id
      WHERE ic.turn_id = turns.id AND ic.kind = 'emission'
  );

CREATE VIEW turn_inference_evidence AS
SELECT NULL AS turn_id, NULL AS packet, NULL AS sections,
       NULL AS usage_curation_budget, NULL AS finish_reason, NULL AS model, NULL AS meta
WHERE 0;

CREATE TRIGGER turn_inference_evidence_insert
INSTEAD OF INSERT ON turn_inference_evidence
BEGIN
    SELECT RAISE(ABORT, 'turn is not an open model inference turn')
    WHERE NOT EXISTS (
        SELECT 1 FROM turns
        WHERE id = NEW.turn_id AND producer = 'model' AND kind = 'inference'
          AND completed_at IS NULL AND packet IS NULL
    );
    SELECT RAISE(ABORT, 'packet sections must be a JSON array of {name, slot, header, weight, items}')
    WHERE json_type(NEW.sections) IS NOT 'array';
    INSERT OR IGNORE INTO contents (hash, content)
    SELECT sha256(item.value), item.value
    FROM json_each(NEW.sections) AS section, json_each(section.value, '$.items') AS item;
    INSERT INTO turn_sections (turn_id, position, name, slot, header, weight)
    SELECT NEW.turn_id, section.key,
           json_extract(section.value, '$.name'), json_extract(section.value, '$.slot'),
           json_extract(section.value, '$.header'), json_extract(section.value, '$.weight')
    FROM json_each(NEW.sections) AS section;
    INSERT INTO turn_section_items (turn_id, section, position, content_id)
    SELECT NEW.turn_id, section.key, item.key,
           (SELECT c.id FROM contents c WHERE c.hash = sha256(item.value))
    FROM json_each(NEW.sections) AS section, json_each(section.value, '$.items') AS item;
    UPDATE turns
    SET packet = NEW.packet,
        usage_curation_budget = NEW.usage_curation_budget,
        finish_reason = NEW.finish_reason,
        model = NEW.model,
        meta = NEW.meta
    WHERE id = NEW.turn_id;
END;

CREATE VIEW turn_packets AS
SELECT t.id, t.loop_id, t.sequence, t.timestamp, t.producer, t.kind, t.status, t.completed_at,
       t.usage_curation_budget, t.finish_reason, t.model, t.meta,
       CASE WHEN t.packet IS NULL THEN NULL ELSE json_set(
           CASE
               WHEN json_type(t.packet, '$.assistant') = 'object'
                AND json_type(t.packet, '$.assistantRaw') = 'null'
               THEN json_set(
                   t.packet,
                   '$.assistantRaw',
                   json(COALESCE((
                       SELECT r.response -> '$.assistantRaw'
                       FROM inference_calls ic
                       JOIN turn_attempts a ON a.model_call_id = ic.id AND a.accepted = 1
                       JOIN model_call_responses r ON r.id = ic.id
                       WHERE ic.turn_id = t.id AND ic.kind = 'emission'
                       ORDER BY ic.sequence DESC LIMIT 1
                   ), 'null'))
               )
               ELSE t.packet
           END,
           '$.sections',
           json((
               SELECT COALESCE(json_group_array(json_object(
                   'name', ts.name, 'slot', ts.slot, 'header', ts.header, 'weight', ts.weight,
                   'content', COALESCE((
                       SELECT group_concat(c.content, char(10) || char(10) ORDER BY tsi.position)
                       FROM turn_section_items tsi JOIN contents c ON c.id = tsi.content_id
                       WHERE tsi.turn_id = ts.turn_id AND tsi.section = ts.position
                   ), '')
               ) ORDER BY ts.position), '[]')
               FROM turn_sections ts WHERE ts.turn_id = t.id
           ))
       ) END AS packet
FROM turns t;
