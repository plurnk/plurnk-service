-- MIGRATE: 43 content_addressed_assistant_replay
-- Released in 14.5.0 and frozen ({§db-migrations})
-- {§db-migrations} {§content-store} {§packet} {§emission-history}

CREATE TABLE turn_assistant_replays (
    turn_id      INTEGER NOT NULL REFERENCES turns(id) ON DELETE CASCADE,
    section_name TEXT    NOT NULL CHECK (length(section_name) > 0),
    content_id   INTEGER NOT NULL REFERENCES contents(id),
    PRIMARY KEY (turn_id, section_name)
) STRICT, WITHOUT ROWID;

CREATE INDEX idx_turn_assistant_replays_content ON turn_assistant_replays(content_id);

INSERT OR IGNORE INTO contents (hash, content)
SELECT sha256(json(r.value)), json(r.value)
FROM turns t, json_each(t.packet, '$.assistantReplay') AS r
WHERE t.packet IS NOT NULL AND json_type(t.packet, '$.assistantReplay') = 'object';

INSERT INTO turn_assistant_replays (turn_id, section_name, content_id)
SELECT t.id, r.key, (SELECT c.id FROM contents c WHERE c.hash = sha256(json(r.value)))
FROM turns t, json_each(t.packet, '$.assistantReplay') AS r
WHERE t.packet IS NOT NULL AND json_type(t.packet, '$.assistantReplay') = 'object';

UPDATE turns
SET packet = json_remove(packet, '$.assistantReplay')
WHERE packet IS NOT NULL AND json_type(packet, '$.assistantReplay') IS NOT NULL;

DROP TRIGGER IF EXISTS turn_inference_evidence_insert;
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
    INSERT OR IGNORE INTO contents (hash, content)
    SELECT sha256(json(replay.value)), json(replay.value)
    FROM json_each(CASE WHEN json_type(NEW.packet, '$.assistantReplay') = 'object' THEN NEW.packet ELSE '{}' END, '$.assistantReplay') AS replay;
    INSERT INTO turn_assistant_replays (turn_id, section_name, content_id)
    SELECT NEW.turn_id, replay.key,
           (SELECT c.id FROM contents c WHERE c.hash = sha256(json(replay.value)))
    FROM json_each(CASE WHEN json_type(NEW.packet, '$.assistantReplay') = 'object' THEN NEW.packet ELSE '{}' END, '$.assistantReplay') AS replay;
    UPDATE turns
    SET packet = json_remove(NEW.packet, '$.assistantReplay'),
        usage_curation_budget = NEW.usage_curation_budget,
        finish_reason = NEW.finish_reason,
        model = NEW.model,
        meta = NEW.meta
    WHERE id = NEW.turn_id;
END;

DROP VIEW IF EXISTS turn_packets;
CREATE VIEW turn_packets AS
SELECT t.id, t.loop_id, t.sequence, t.timestamp, t.producer, t.kind, t.status, t.completed_at,
       t.usage_curation_budget, t.finish_reason, t.model, t.meta,
       CASE WHEN t.packet IS NULL THEN NULL ELSE json_set(
           CASE
               WHEN EXISTS (SELECT 1 FROM turn_assistant_replays tar WHERE tar.turn_id = t.id)
               THEN json_set(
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
                   '$.assistantReplay',
                   json((
                       SELECT json_group_object(tar.section_name, json(c.content))
                       FROM turn_assistant_replays tar
                       JOIN contents c ON c.id = tar.content_id
                       WHERE tar.turn_id = t.id
                   ))
               )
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
