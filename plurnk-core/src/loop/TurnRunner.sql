-- TurnRunner: one model turn from packet to admitted emission.

-- PREP: engine_next_turn_sequence
SELECT COALESCE(MAX(sequence), 0) + 1 AS next FROM turns WHERE loop_id = $loop_id;

-- PREP: engine_loop_packet_count
-- {§notifications} The loop's number and its exact model-request chronology for client status.
-- Administrative turns and physical provider retries carry no packet and therefore do not contribute.
SELECT id, sequence,
       (SELECT COUNT(*) FROM turns WHERE loop_id = loops.id AND packet IS NOT NULL) AS count
FROM loops WHERE id = $loop_id;

-- PREP: engine_open_turn_attempt
INSERT INTO turn_attempts (id, model_call_id)
VALUES (
    MAX(COALESCE((SELECT MAX(id) FROM turn_attempts), 0), COALESCE((SELECT seq FROM entity_sequences WHERE name = 'turn_attempts'), 0)) + 1,
    $model_call_id
)
RETURNING id;

-- PREP: engine_classify_turn_attempt_response
UPDATE turn_attempts SET
    accepted = $accepted,
    parse_errors = $parse_errors
WHERE id = $id AND accepted IS NULL;

-- PREP: engine_scheme_catalog_summary
-- Per-scheme entry tally plus one-level catalog-row count (direct entries and
-- distinct first-segment `dir/**` summaries). The engine uses the latter to
-- encode a valid first-N catalog survey range ({§session-initialization-entry}) without
-- guessing how many rows the shallow projection will produce.
SELECT e.scheme AS scheme,
    COUNT(DISTINCT e.id) AS entries,
    COUNT(DISTINCT CASE
        WHEN instr(ltrim(e.pathname, '/'), '/') = 0
            THEN json_array('entry', e.authority, ltrim(e.pathname, '/'))
        ELSE json_array('scope', e.authority, substr(ltrim(e.pathname, '/'), 1, instr(ltrim(e.pathname, '/'), '/')))
    END) AS shallow_items
FROM entries e
JOIN entry_channel_rows ec ON ec.entry_id = e.id
WHERE e.workspace_id = $workspace_id
GROUP BY e.scheme
ORDER BY e.scheme;

-- PREP: engine_session_has_inference_history
-- Administrative turns may legitimately precede the first provider exchange.
-- Initialization is therefore keyed to inference history or a settled 200
-- initialization turn ({§session-initialization-entry}), never loop ordinals.
SELECT EXISTS (
    SELECT 1
    FROM turns t
    JOIN loops l ON l.id = t.loop_id
    WHERE l.session_id = $session_id
      AND (t.producer = 'model' OR (t.kind = 'initialization' AND t.status = 200))
) AS present;

-- PREP: engine_retire_aborted_initialization_entries
-- {§session-initialization-entry}: ensure any crash-reconciled or aborted
-- non-200 initialization turn leaves zero active partial rows before Turn 0 runs.
UPDATE log_entry_projections
SET active = 0
WHERE active = 1
  AND log_entry_id IN (
      SELECT le.id
      FROM log_entries le
      JOIN turns t ON t.id = le.turn_id
      JOIN loops l ON l.id = t.loop_id
      WHERE l.session_id = $session_id
        AND t.kind = 'initialization'
        AND t.status != 200
  );
