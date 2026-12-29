-- Forensic read queries for bin/digest.ts. Opened via SqlRiteSync against an
-- existing plurnk*.db initialized from the schema baseline — NO `-- INIT:` blocks, these
-- compile against its schema and never alter it. The digest reads a quiescent
-- DB (a kept test .db or a post-workspace plurnk.db), so each PREP is its own read.

-- PREP: digest_workspaces
SELECT * FROM workspaces ORDER BY id;

-- PREP: digest_sessions
SELECT * FROM sessions ORDER BY id;

-- PREP: digest_loops
-- `*` so a database made before {§session-wait-timing} still digests; its loops simply carry no claim.
SELECT * FROM loops ORDER BY session_id, sequence;

-- PREP: digest_turns
SELECT t.id, t.loop_id, t.sequence, t.producer, t.kind, t.status, t.completed_at,
       t.packet IS NOT NULL AS has_packet, t.finish_reason, t.model, t.meta, t.timestamp,
       EXISTS (SELECT 1 FROM turn_sources WHERE turn_id = t.id AND kind = 'reasoning' AND payloads_purged_at IS NULL) AS has_reasoning,
       (SELECT CASE WHEN payloads_purged_at IS NULL THEN content ELSE NULL END FROM turn_sources WHERE turn_id = t.id AND kind = 'ops') AS program,
       COALESCE(
           (SELECT json_extract(r.response, '$.assistant.content')
            FROM inference_calls ic
            JOIN turn_attempts a ON a.model_call_id = ic.id AND a.accepted = 1
            JOIN model_call_responses r ON r.id = ic.id
            WHERE ic.turn_id = t.id AND ic.kind = 'emission'
            ORDER BY ic.sequence DESC LIMIT 1),
           json_extract(t.packet, '$.assistant.content')
       ) AS assistant_content
FROM turns t ORDER BY t.loop_id, t.sequence;

-- PREP: digest_turn_reasoning
SELECT CASE WHEN payloads_purged_at IS NULL THEN content ELSE NULL END AS content FROM turn_sources WHERE turn_id = $turn_id AND kind = 'reasoning';

-- PREP: digest_turn_packet
-- {§packet}: only the requested packet is assembled; retain its exact bag on validation failure.
SELECT tp.packet, t.packet AS packet_bag
FROM turn_packets tp JOIN turns t ON t.id = tp.id WHERE tp.id = $turn_id;

-- PREP: digest_model_response
SELECT response FROM model_call_responses WHERE id = $model_call_id;

-- PREP: digest_turn_attempts
SELECT a.id, mc.id AS model_call_id, ic.turn_id, ic.sequence, ic.kind,
       ic.state, a.accepted, mc.failure,
       a.parse_errors, ic.attributions,
       mc.finish_reason, COALESCE(mc.response_model, ic.request_model) AS model,
       ic.request_model, mc.response_model, ic.timestamp, ic.completed_at
FROM turn_attempts a
JOIN model_calls mc ON mc.id = a.model_call_id
JOIN inference_calls ic ON ic.id = mc.id
ORDER BY ic.turn_id, ic.sequence;

-- PREP: digest_inference_calls
SELECT id, workspace_id, turn_id, sequence, kind, state, attributions,
       request_model, timestamp, completed_at
FROM inference_calls
ORDER BY workspace_id, timestamp, id;

-- PREP: digest_model_calls
SELECT mc.id, ic.workspace_id, ic.turn_id, ic.sequence, ic.kind, ic.state,
       mc.failure, mc.capacity, ic.attributions,
       mc.finish_reason, COALESCE(mc.response_model, ic.request_model) AS model,
       ic.request_model, mc.response_model, ic.timestamp, ic.completed_at,
       a.id AS turn_attempt_id, a.accepted, a.parse_errors,
       le.id AS log_entry_id
FROM model_calls mc
JOIN inference_calls ic ON ic.id = mc.id
LEFT JOIN turn_attempts a ON a.model_call_id = mc.id
LEFT JOIN log_entries le ON le.model_call_id = mc.id
ORDER BY ic.workspace_id, ic.timestamp, ic.id;

-- PREP: digest_provider_requests
-- Cardinal physical-request ledger with ownership coordinates for derived
-- workspace/session/loop/turn projections.
SELECT pr.id, pr.inference_call_id, a.id AS turn_attempt_id, ic.kind,
       ic.turn_id, t.loop_id, l.session_id, ic.workspace_id,
       pr.sequence, pr.provider, pr.model, pr.state, pr.outcome, pr.status,
       pr.usage_input, pr.usage_output, pr.usage_total,
       pr.usage_input_no_cache, pr.usage_input_cache_read, pr.usage_input_cache_write,
       pr.usage_output_text, pr.usage_output_reasoning,
       pr.cost_kind, pr.cost_amount, pr.cost_currency, pr.cost_usd_equivalent,
       pr.cost_source, pr.cost_reason, pr.started_at, pr.completed_at, ic.payloads_retired_at
FROM provider_requests pr
JOIN inference_calls ic ON ic.id = pr.inference_call_id
LEFT JOIN turn_attempts a ON a.model_call_id = ic.id
LEFT JOIN turns t ON t.id = ic.turn_id
LEFT JOIN loops l ON l.id = t.loop_id
ORDER BY ic.workspace_id, ic.timestamp, ic.id, pr.sequence;

-- PREP: digest_provider_request_evidence
-- Read one heavy record at a time. SELECT * also reads historical databases
-- whose provider_requests predates the optional evidence column.
SELECT * FROM provider_requests WHERE id = $request_id;

-- PREP: digest_log_entries
SELECT id, session_id, loop_id, turn_id, sequence, at, origin, source, model_call_id,
       inherited_history, ambient_event_id,
       op, signal,
       scheme, hostname, port, pathname, query, fragment,
       CASE WHEN le.payloads_purged_at IS NULL AND scheme IS NULL AND mimetype_tx = 'application/json' AND json_valid(tx)
            THEN coalesce(json_extract(tx, '$.source.target'), json_extract(tx, '$.target')) END AS target_tx,
       CASE WHEN le.payloads_purged_at IS NULL THEN tx ELSE NULL END AS tx, mimetype_tx,
       CASE WHEN le.payloads_purged_at IS NULL THEN rx ELSE NULL END AS rx, status_rx, mimetype_rx,
       state, outcome, attrs, initial_folded,
       le.payloads_purged_at,
       projection.active AS projection_active,
       projection.folded AS projection_folded
FROM log_entries le
JOIN log_entry_projections projection ON projection.log_entry_id = le.id
ORDER BY loop_id, turn_id, sequence;

-- PREP: digest_proposal_decisions
SELECT log_entry_id, decision, resolver, body, outcome, decided_at FROM proposal_decisions;

-- PREP: digest_session_rollups
-- Structural per-session aggregates. Accounting is derived through the shared
-- exact-decimal provider contract rather than SQLite numeric arithmetic.
SELECT
    r.id AS session_id,
    COUNT(DISTINCT l.id) AS loops,
    COUNT(t.id) AS turns,
    (SELECT t2.status FROM turns t2 JOIN loops l2 ON t2.loop_id = l2.id
     WHERE l2.session_id = r.id ORDER BY t2.id DESC LIMIT 1) AS last_status
FROM sessions r
LEFT JOIN loops l ON l.session_id = r.id
LEFT JOIN turns t ON t.loop_id = l.id
GROUP BY r.id
ORDER BY r.id;

-- PREP: digest_session_op_mix
-- Per-session op histogram (GROUP BY session, op), pre-sorted by frequency.
SELECT session_id, op, COUNT(*) AS n
FROM log_entries
WHERE op IS NOT NULL
  -- {§turn-source-resources}: harness announcement rows for turn sources are not model-authored operations.
  AND NOT (origin = '_plurnk' AND op = 'read' AND scheme IN ('ops', 'reasoning'))
GROUP BY session_id, op
ORDER BY session_id, n DESC, op;

-- PREP: digest_emissions
-- {§turn-source-resources}: every emission a session's rows announced, retired ones included: a stored request
-- places exactly the emission rows its own log section carried ({§packet-assembly}).
SELECT le.session_id,
       l.sequence || '/' || t.sequence || '/' || le.sequence AS coordinate,
       json_extract(le.rx, '$.content') AS content,
       projection.active AS active
FROM log_entries le
JOIN turns t ON t.id = le.turn_id
JOIN loops l ON l.id = le.loop_id
JOIN log_entry_projections projection ON projection.log_entry_id = le.id
WHERE json_extract(le.attrs, '$.kind') = 'emission'
ORDER BY le.id;

-- PREP: digest_edit_statements
-- {§digest-forensic-fidelity}: every model-authored edit with the scope it authored, the pattern the
-- durable statement carried, and how it landed. tx is the statement (application/json).
SELECT id, session_id, loop_id, turn_id, sequence, pathname, status_rx,
       lineMarker AS line_marker,
       CASE WHEN json_valid(tx) THEN json_extract(tx, '$.matcher.raw') END AS pattern
FROM log_entries
WHERE op = 'edit' AND origin = 'model'
ORDER BY session_id, turn_id, sequence;

-- PREP: digest_curation_effects
SELECT operation_log_entry_id, target_log_entry_id,
       active_before, active_after,
       folded_before, folded_after
FROM log_curation_effects
ORDER BY operation_log_entry_id, target_log_entry_id;

-- PREP: digest_channel_search_state
SELECT COUNT(*) AS channel_entries,
       COUNT(ec.deep_hash) AS derivation_complete,
       COUNT(*) - COUNT(ec.deep_hash) AS unfinished
FROM entries e
JOIN entry_channels ec ON ec.entry_id = e.id;

-- PREP: digest_channel_disposition_counts
SELECT d.disposition, COUNT(*) AS n
FROM entries e
JOIN entry_channels ec ON ec.entry_id = e.id
JOIN derivations d ON d.deep_hash = ec.deep_hash
GROUP BY d.disposition
ORDER BY d.disposition;

-- PREP: digest_channel_dispositions
SELECT e.scheme, e.authority, e.pathname, ec.name AS channel, d.disposition, d.reason
FROM entries e
JOIN entry_channels ec ON ec.entry_id = e.id
JOIN derivations d ON d.deep_hash = ec.deep_hash
WHERE d.disposition <> 'indexed'
ORDER BY d.disposition, e.scheme, e.authority, e.pathname, channel;

-- PREP: digest_derivation_state
SELECT COALESCE(SUM(CASE WHEN state = 'complete' THEN 1 ELSE 0 END), 0) AS complete,
       COALESCE(SUM(CASE WHEN state = 'building' THEN 1 ELSE 0 END), 0) AS building
FROM derivations;

-- PREP: digest_execution_environments
-- {§execution-output-identity} — each output's recorded environment, keyed the way the log row's
-- `attrs.stream` names it (scheme://pathname), so the waterfall renders it beside the operation.
SELECT e.workspace_id, (e.scheme || '://' || e.pathname) AS stream, json_extract(e.attributes, '$.env') AS env
FROM entries e
WHERE e.output = 1 AND json_type(e.attributes, '$.env') = 'object';

-- PREP: digest_execution_outputs
-- {§execution-output-identity} {§atif-trajectory-export} — retained execution stream channels keyed by `attrs.stream`.
SELECT e.workspace_id, (e.scheme || '://' || e.pathname) AS stream,
       ec.name AS channel, ec.content, ec.state, ec.producer_result
FROM entries e
JOIN entry_channels ec ON ec.entry_id = e.id
WHERE e.output = 1 AND ec.content IS NOT NULL AND length(ec.content) > 0
ORDER BY e.workspace_id, e.id, ec.name;

-- PREP: digest_storage
-- {§share-packet-names} The file's health: its size, the free pages it holds, and its vacuum mode.
SELECT pc.page_count * ps.page_size AS bytes,
       fc.freelist_count * ps.page_size AS free_bytes,
       av.auto_vacuum AS auto_vacuum
FROM pragma_page_count() pc, pragma_page_size() ps, pragma_freelist_count() fc, pragma_auto_vacuum() av;

-- PREP: digest_storage_tables
-- {§share-packet-names} The largest tables and indexes by allocated bytes.
SELECT name, SUM(pgsize) AS bytes FROM dbstat GROUP BY name ORDER BY bytes DESC LIMIT 6;
