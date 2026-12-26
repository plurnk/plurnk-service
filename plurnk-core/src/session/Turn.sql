-- Producer-neutral turn lifecycle. A turn is an ordered durable operation
-- container; model request/response evidence is an optional specialization.

-- PREP: turn_open
INSERT INTO turns (id, loop_id, sequence, producer, kind, status, completed_at)
SELECT MAX(COALESCE((SELECT MAX(id) FROM turns), 0), COALESCE((SELECT seq FROM entity_sequences WHERE name = 'turns'), 0)) + 1,
       $loop_id,
       COALESCE(MAX(sequence), 0) + 1,
       $producer,
       $kind,
       102,
       NULL
FROM turns
WHERE loop_id = $loop_id
RETURNING id, sequence;

-- PREP: turn_record_inference
-- Preserve the exact admitted/request-only packet and provider metadata while
-- the operation sequence is still executing. Completion remains a separate
-- lifecycle transition after every admitted OP has settled. {§packet}: the
-- view's trigger stores the sections as content-addressed items and refuses a turn
-- that is not an open model inference turn.
INSERT INTO turn_inference_evidence (turn_id, packet, sections, usage_curation_budget, finish_reason, model, meta)
VALUES ($turn_id, $packet, $sections, $usage_curation_budget, $finish_reason, $model, $meta);

-- PREP: turn_complete
UPDATE turns
SET status = $status,
    completed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE id = $id
  AND completed_at IS NULL
RETURNING id;

-- PREP: turn_fail_open
-- Exception cleanup is idempotent across a run that may already have completed
-- one of several producer turns before a later sibling failed.
UPDATE turns
SET status = $status,
    completed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE id = $id
  AND completed_at IS NULL
RETURNING id, kind;

-- PREP: turn_retire_initialization_entries
-- {§session-initialization-entry}: partial rows written by an aborted or failed
-- initialization turn leave active_log_entries when the turn fails open.
UPDATE log_entry_projections
SET active = 0
WHERE active = 1
  AND log_entry_id IN (
      SELECT id FROM log_entries WHERE turn_id = $turn_id
  );

-- INIT: turns_capture_wake_revision
-- {§session-wait-timing}: each program starts independently. Inference refines
-- this boundary after materializing the evidence available to its producer.
DROP TRIGGER IF EXISTS turns_capture_wake_revision;
CREATE TRIGGER turns_capture_wake_revision
AFTER INSERT ON turns
BEGIN
    UPDATE loops
    SET observed_wake_revision = (SELECT wake_revision FROM sessions WHERE id = loops.session_id)
    WHERE id = NEW.loop_id AND status = 102;
END;

-- PREP: turn_observe_completions
-- {§session-wait-timing}: acknowledge only published evidence, atomically with
-- the revision read. An arrival beyond either observation snapshot stays owed.
UPDATE loops
SET observed_wake_revision = (SELECT wake_revision FROM sessions WHERE id = loops.session_id)
WHERE id = (SELECT loop_id FROM turns WHERE id = $turn_id AND completed_at IS NULL)
  AND status = 102
  AND NOT EXISTS (
      SELECT 1 FROM unobserved_session_completions
      WHERE session_id = loops.session_id
  );

-- PREP: turn_acknowledge_inline_spawns
-- {§op-methods-op-dispatch}: streams initiated and closed inline within their own
-- statement settlement window do not outlive the turn as asynchronous wakers; any
-- concurrent prior-stream or child completion still leaves observed_wake_revision < wake_revision.
UPDATE loops
SET observed_wake_revision = MIN(
    (SELECT wake_revision FROM sessions WHERE id = loops.session_id),
    observed_wake_revision + $count
)
WHERE id = (SELECT loop_id FROM turns WHERE id = $turn_id AND completed_at IS NULL)
  AND status = 102;

-- PREP: engine_loop_turn_seqs
-- Look up (loop_seq, turn_seq) for a given (loop_id, turn_id). Used by
-- #writeLog when an op needs to address itself by log coordinate
-- (log:///<loop_seq>/<turn_seq>/<sequence>/<op>).
SELECT l.sequence AS loop_seq, t.sequence AS turn_seq
FROM loops l, turns t
WHERE l.id = $loop_id AND t.id = $turn_id;

-- PREP: turn_open_for_loop
SELECT id, sequence, packet
FROM turns
WHERE loop_id = $loop_id
  AND producer = 'model'
  AND kind = 'inference'
  AND completed_at IS NULL
  AND packet IS NOT NULL
ORDER BY id DESC
LIMIT 1;

-- PREP: turn_active_model_timestamp
SELECT t.timestamp AS timestamp
FROM turns t
JOIN loops l ON l.id = t.loop_id
WHERE l.session_id = $session_id
  AND l.status = 102
  AND t.producer = 'model'
  AND t.kind = 'inference'
  AND t.completed_at IS NULL
ORDER BY t.id DESC
LIMIT 1;

-- PREP: turn_rehydrated_proposal
SELECT le.id AS id,
       le.sequence AS sequence,
       le.rx AS rx,
       le.attrs AS attrs,
       pd.decision AS decision,
       pd.body AS body,
       pd.outcome AS outcome
FROM log_entries le
JOIN proposal_decisions pd ON pd.log_entry_id = le.id
WHERE le.turn_id = $turn_id
  AND le.state = 'proposed'
ORDER BY le.sequence ASC
LIMIT 1;
