-- Test-fixture PREP blocks. These are loaded only when tests open the DB
-- via openMigrated() (which scans test/intg/ in addition to migrations + src).
-- Production boot (bin/plurnk-service.ts) does NOT include this directory,
-- so test fixtures stay out of production.

-- PREP: test_checkpoint
PRAGMA wal_checkpoint(TRUNCATE);

-- PREP: test_insert_workspace
INSERT INTO workspaces (id, name)
VALUES (MAX(COALESCE((SELECT MAX(id) FROM workspaces), 0), COALESCE((SELECT seq FROM entity_sequences WHERE name = 'workspaces'), 0)) + 1, $name)
RETURNING id;

-- PREP: test_insert_session
INSERT INTO sessions (id, workspace_id, name, parent_session_id, origin)
VALUES (MAX(COALESCE((SELECT MAX(id) FROM sessions), 0), COALESCE((SELECT seq FROM entity_sequences WHERE name = 'sessions'), 0)) + 1, $workspace_id, $name, $parent_session_id, $origin)
RETURNING id;

-- PREP: test_insert_loop
INSERT INTO loops (id, session_id, sequence, prompt, max_turns)
VALUES (MAX(COALESCE((SELECT MAX(id) FROM loops), 0), COALESCE((SELECT seq FROM entity_sequences WHERE name = 'loops'), 0)) + 1, $session_id, $sequence, $prompt, -1)
RETURNING id;

-- PREP: test_insert_queued_loop
INSERT INTO loops (id, session_id, sequence, prompt, status, max_turns)
VALUES (MAX(COALESCE((SELECT MAX(id) FROM loops), 0), COALESCE((SELECT seq FROM entity_sequences WHERE name = 'loops'), 0)) + 1, $session_id, $sequence, $prompt, 100, -1)
RETURNING id;

-- PREP: test_get_loop_claimed_at
SELECT claimed_at FROM loops WHERE id = $id;

-- PREP: test_insert_turn
-- Minimal turn with a caller-supplied packet state.
INSERT INTO turns (id, loop_id, sequence, producer, kind, status, packet)
VALUES (MAX(COALESCE((SELECT MAX(id) FROM turns), 0), COALESCE((SELECT seq FROM entity_sequences WHERE name = 'turns'), 0)) + 1, $loop_id, $sequence, 'model', 'inference', $status, $packet)
RETURNING id;

-- PREP: test_open_inference_turn
-- {§packet}: an open model inference turn at a chosen sequence, ready for
-- Turn.recordInference — the only path that stores a packet with its sections.
INSERT INTO turns (id, loop_id, sequence, producer, kind, status, completed_at, packet)
VALUES (MAX(COALESCE((SELECT MAX(id) FROM turns), 0), COALESCE((SELECT seq FROM entity_sequences WHERE name = 'turns'), 0)) + 1, $loop_id, $sequence, 'model', 'inference', 102, NULL, NULL)
RETURNING id;

-- PREP: test_turn_items
-- {§packet}: the items a turn's sections reference, in composition order.
SELECT tsi.section, tsi.position, c.hash AS item_hash, c.content AS text
FROM turn_section_items tsi JOIN contents c ON c.id = tsi.content_id
WHERE tsi.turn_id = $turn_id
ORDER BY tsi.section, tsi.position;

-- PREP: test_packet_item_count
SELECT COUNT(*) AS n FROM contents;

-- PREP: test_insert_operation_turn
INSERT INTO turns (id, loop_id, sequence, producer, kind, status)
VALUES (MAX(COALESCE((SELECT MAX(id) FROM turns), 0), COALESCE((SELECT seq FROM entity_sequences WHERE name = 'turns'), 0)) + 1, $loop_id, $sequence, $producer, 'operation', $status)
RETURNING id;

-- Generic data-access PREPs for test setup/assertion. Avoid one-off SQL in
-- test bodies — add a PREP here, name it test_*, and call it.

-- PREP: test_count_log_entries_by_turn
SELECT COUNT(*) AS n FROM log_entries WHERE turn_id = $turn_id;

-- PREP: test_log_sequencees_by_turn
SELECT sequence, status_rx, pathname, op FROM log_entries
WHERE turn_id = $turn_id
ORDER BY sequence;

-- PREP: test_get_log_folded
SELECT projection.folded
FROM log_entries le
JOIN log_entry_projections projection ON projection.log_entry_id = le.id
JOIN turns t ON t.id = le.turn_id
JOIN loops l ON l.id = t.loop_id
WHERE l.session_id = $session_id AND l.sequence = $loop_seq AND t.sequence = $turn_seq AND le.sequence = $sequence;

-- PREP: test_get_log_projection
SELECT le.id, projection.active, projection.folded
FROM log_entries le
JOIN log_entry_projections projection ON projection.log_entry_id = le.id
JOIN turns t ON t.id = le.turn_id
JOIN loops l ON l.id = t.loop_id
WHERE l.session_id = $session_id
  AND l.sequence = $loop_seq
  AND t.sequence = $turn_seq
  AND le.sequence = $sequence;

-- PREP: test_log_curation_effects_by_session
SELECT effect.operation_log_entry_id, effect.target_log_entry_id,
       effect.active_before, effect.active_after,
       effect.folded_before, effect.folded_after,
       operation.op, operation.turn_id,
       operation.sequence AS operation_sequence,
       target.sequence AS target_sequence
FROM log_curation_effects effect
JOIN log_entries operation ON operation.id = effect.operation_log_entry_id
JOIN log_entries target ON target.id = effect.target_log_entry_id
WHERE operation.session_id = $session_id
ORDER BY effect.operation_log_entry_id, effect.target_log_entry_id;

-- PREP: test_get_loop_status
SELECT status FROM loops WHERE id = $id;

-- PREP: test_get_loop_execution
SELECT execution_budget_ms, execution_elapsed_ms FROM loops WHERE id = $id;

-- PREP: test_get_loop_posture
SELECT model_route_id, child_model_route_id, effort, max_turns, orphan_source_loop_id
FROM loops WHERE id = $id;

-- PREP: test_messages_by_loop
SELECT id, ordinal, source, body, open_paths, log_entry_id FROM loop_messages
WHERE loop_id = $loop_id ORDER BY ordinal;

-- PREP: test_loop_seed_message
-- {§message-arrival}: the loop's initial message, with the address a client gave it.
SELECT source, address FROM loop_messages WHERE loop_id = $loop_id AND ordinal = 1;

-- PREP: test_messages_by_session
SELECT m.id, m.loop_id, m.ordinal, m.source, m.body, m.open_paths, m.log_entry_id
FROM loop_messages m JOIN loops l ON l.id = m.loop_id
WHERE l.session_id = $session_id ORDER BY m.id;
-- PREP: test_get_turn
-- {§packet}: the packet assembled, as every whole-packet reader sees it.
SELECT id, loop_id, sequence, producer, kind, status, completed_at,
       finish_reason, model, packet
FROM turn_packets WHERE id = $id;

-- PREP: test_turn_attempts
SELECT a.id, ic.sequence, ic.state, a.accepted, r.response,
       mc.failure, a.parse_errors,
       ic.attributions, mc.finish_reason,
       COALESCE(mc.response_model, ic.request_model) AS model,
       ic.timestamp, ic.completed_at
FROM turn_attempts a
JOIN model_calls mc ON mc.id = a.model_call_id
JOIN inference_calls ic ON ic.id = mc.id
LEFT JOIN model_call_responses r ON r.id = mc.id
WHERE ic.turn_id = $turn_id
ORDER BY ic.sequence;

-- PREP: test_model_calls
SELECT mc.id, ic.sequence, ic.kind, ic.state, r.response, mc.failure, mc.capacity,
       ic.attributions, mc.finish_reason,
       COALESCE(mc.response_model, ic.request_model) AS model,
       ic.timestamp, ic.completed_at,
       le.id AS log_entry_id
FROM model_calls mc
JOIN inference_calls ic ON ic.id = mc.id
LEFT JOIN model_call_responses r ON r.id = mc.id
LEFT JOIN log_entries le ON le.model_call_id = mc.id
WHERE ic.turn_id = $turn_id
ORDER BY ic.sequence;

-- PREP: test_provider_requests
SELECT pr.id, a.id AS turn_attempt_id, ic.sequence AS attempt_sequence, pr.sequence,
       pr.provider, pr.model, pr.state, pr.outcome, pr.status,
       pr.usage_input, pr.usage_output, pr.usage_total,
       pr.usage_input_no_cache, pr.usage_input_cache_read, pr.usage_input_cache_write,
       pr.usage_output_text, pr.usage_output_reasoning,
       pr.cost_kind, pr.cost_amount, pr.cost_currency, pr.cost_usd_equivalent,
       pr.cost_source, pr.cost_reason, pr.started_at, pr.completed_at, pr.evidence
FROM provider_requests pr
JOIN inference_calls ic ON ic.id = pr.inference_call_id
LEFT JOIN turn_attempts a ON a.model_call_id = ic.id
WHERE ic.turn_id = $turn_id
ORDER BY ic.sequence, pr.sequence;

-- PREP: test_inference_calls_by_workspace
SELECT id, workspace_id, turn_id, sequence, kind, state,
       attributions, request_model, timestamp, completed_at
FROM inference_calls
WHERE workspace_id = $workspace_id
ORDER BY id;

-- PREP: test_terminalize_inference_call_without_evidence
UPDATE inference_calls
SET state = $state,
    completed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE id = $id;

-- PREP: test_insert_model_call_specialization
INSERT INTO model_calls (id) VALUES ($id);

-- PREP: test_model_call_bodies
-- {§content-store} witnesses: which of a loop's settled calls still hold a body.
SELECT mc.id, ic.state, r.response IS NOT NULL AS has_body, mc.capacity IS NOT NULL AS has_capacity
FROM model_calls mc
JOIN inference_calls ic ON ic.id = mc.id
JOIN turns t ON t.id = ic.turn_id
LEFT JOIN model_call_responses r ON r.id = mc.id
WHERE t.loop_id = $loop_id
ORDER BY mc.id;

-- PREP: test_update_model_call_response
UPDATE model_call_responses SET response = $response WHERE id = $id;

-- PREP: test_delete_model_call_specialization
DELETE FROM model_calls WHERE id = $id;

-- PREP: test_provider_requests_by_inference_call
SELECT id, inference_call_id, sequence, provider, model, state, outcome,
       status, usage_input, usage_output, usage_total,
       cost_kind, cost_amount, cost_currency, cost_source, cost_reason
FROM provider_requests
WHERE inference_call_id = $inference_call_id
ORDER BY sequence;

-- PREP: test_get_log_entry_by_id
SELECT id, status_rx, state, outcome, attrs, rx
FROM log_entries WHERE id = $id;

-- PREP: test_count_turns
SELECT COUNT(*) AS n FROM turns;

-- PREP: test_count_provider_requests
SELECT COUNT(*) AS n FROM provider_requests;

-- PREP: test_count_entries_by_workspace
SELECT COUNT(*) AS n
FROM entries e WHERE e.workspace_id = $workspace_id;

-- PREP: test_count_entries_by_workspace_scheme
SELECT COUNT(*) AS n
FROM entries e WHERE e.workspace_id = $workspace_id AND e.scheme = $scheme;

-- PREP: test_get_entry_by_path
SELECT e.id, e.attributes
FROM entries e WHERE e.workspace_id = $workspace_id AND e.scheme = $scheme AND e.pathname = $pathname;

-- PREP: test_get_channel
SELECT content, mimetype, weight, state FROM entry_channels
WHERE entry_id = $entry_id AND name = $name;

-- PREP: test_get_channel_terminal
SELECT state, producer_result FROM entry_channels
WHERE entry_id = $entry_id AND name = $name;

-- PREP: test_get_subscription
SELECT id, session_id, entry_id, scheme, handle, closed_at, close_status, close_result, channel_results
FROM subscriptions WHERE id = $id;

-- PREP: test_subscription_reassign_source
UPDATE subscriptions SET source = $source WHERE id = $id;

-- PREP: test_stream_observation_source
SELECT s.source FROM log_entries le
JOIN subscription_publications sp ON sp.id = le.subscription_publication_id
JOIN subscriptions s ON s.id = sp.subscription_id
WHERE le.id = $id;

-- PREP: test_get_subscription_by_entry
SELECT id, session_id, entry_id, scheme, handle, closed_at, close_status, close_result, channel_results
FROM subscriptions WHERE session_id = $session_id AND entry_id = $entry_id;

-- PREP: test_count_active_subscriptions
SELECT COUNT(*) AS n FROM subscriptions WHERE closed_at IS NULL;

-- PREP: test_count_open_subs_by_scheme
-- Open (un-closed) subscriptions for a workspace's scheme — the deterministic
-- "the backgrounded exec is live and killable" signal a cancel test waits on,
-- instead of racing a fixed sleep against the spawn.
SELECT COUNT(*) AS n FROM subscriptions s
JOIN entries e ON e.id = s.entry_id
WHERE e.workspace_id = $workspace_id AND s.scheme = $scheme AND s.closed_at IS NULL;

-- PREP: test_exec_close_status_by_workspace
-- The close_status the registry recorded for a workspace's most-recently-closed
-- stream of a scheme — proves the registry-routed reap ({§session-causal-admission})
-- closed the subscription at 499, not just that a notification fired.
SELECT s.close_status FROM subscriptions s
JOIN entries e ON e.id = s.entry_id
WHERE e.workspace_id = $workspace_id AND s.scheme = $scheme AND s.closed_at IS NOT NULL
ORDER BY s.closed_at DESC LIMIT 1;

-- PREP: test_seed_entry_workspace
-- Tests bypass scheme handlers when seeding state for visibility / render tests.
INSERT INTO entries (id, workspace_id, scheme, authority, pathname, attributes, default_channel, output)
VALUES (
    MAX(COALESCE((SELECT MAX(id) FROM entries), 0), COALESCE((SELECT seq FROM entity_sequences WHERE name = 'entries'), 0)) + 1,
    $workspace_id, $scheme, $authority, $pathname, COALESCE($attributes, '{}'), COALESCE($default_channel, 'body'), COALESCE($output, 0)
)
RETURNING id;

-- PREP: test_seed_channel
INSERT INTO entry_channels (entry_id, name, content, mimetype, weight, state)
VALUES ($entry_id, $name, $content, $mimetype, content_weight($content), $state);

-- PREP: test_get_packet
SELECT packet FROM turn_packets WHERE id = $id;

-- PREP: test_get_turn_status
SELECT status FROM turns WHERE id = $id;

-- PREP: test_list_turns_in_loop
SELECT id, sequence, producer, kind, status, completed_at, packet
FROM turn_packets WHERE loop_id = $loop_id ORDER BY sequence;

-- PREP: test_latest_model_turn_in_loop
-- Packetless chronology is a turn but not a model turn. A logical model call
-- identifies the latest inference turn even while its packet is still open.
SELECT t.id, t.sequence, t.status, t.packet, t.finish_reason, t.model, t.meta
FROM turn_packets t
WHERE t.loop_id = $loop_id
  AND EXISTS (SELECT 1 FROM inference_calls ic WHERE ic.turn_id = t.id AND ic.kind = 'emission')
ORDER BY t.sequence DESC
LIMIT 1;

-- PREP: test_log_entries_by_turn
SELECT le.id, le.sequence, le.status_rx, le.pathname, le.scheme, le.hostname, le.port,
       le.fragment, le.op, le.origin, le.source, le.signal, le.tx, le.rx,
       le.attrs, le.initial_folded, projection.folded, projection.active, le.weight, le.model_call_id
FROM log_entries le
JOIN log_entry_projections projection ON projection.log_entry_id = le.id
WHERE le.turn_id = $turn_id
ORDER BY le.sequence;

-- PREP: test_log_entries_by_session
SELECT id, ambient_event_id, op, pathname, scheme, sequence, turn_id, loop_id, status_rx, origin, source
FROM log_entries WHERE session_id = $session_id ORDER BY id;

-- PREP: test_log_entries_by_loop
-- The model loop's own entries, independent of which session owns it
-- ({§connection-lifecycle}), so a test queries by the loopId it holds.
-- origin is the writer tier (model | client | _plurnk) — lets a test assert an engine foist
-- (origin='_plurnk') vs a model op without a second query.
SELECT le.id, le.op, le.pathname, le.scheme, le.hostname, le.sequence, le.turn_id,
       le.loop_id, le.status_rx, le.signal, le.tx, le.rx, le.initial_folded, projection.folded,
       projection.active, le.origin, le.source, le.lineMarker, le.attrs
FROM log_entries le
JOIN log_entry_projections projection ON projection.log_entry_id = le.id
WHERE le.loop_id = $loop_id
ORDER BY le.id;

-- PREP: test_get_session_id_by_loop
-- Resolve which session owns a loop — model loops belong to model sessions.
SELECT session_id FROM loops WHERE id = $loop_id;

-- PREP: test_session_lineage
-- A session's workspace + fork parent — for proving a fork is a new session in the same workspace.
SELECT workspace_id, parent_session_id FROM sessions WHERE id = $id;

-- PREP: test_get_log_rx_by_session_op
-- Forensic read-back for read-only ops in live tests: the latest rx the engine
-- recorded for a given op in a session (e.g. what a read<L> actually sliced).
SELECT rx FROM log_entries WHERE session_id = $session_id AND op = $op ORDER BY id DESC LIMIT 1;

-- PREP: test_count_log_entries
SELECT COUNT(*) AS n FROM log_entries;

-- PREP: test_count_entries
SELECT COUNT(*) AS n FROM entries;

-- PREP: test_count_channels_for_entry
SELECT COUNT(*) AS n FROM entry_channels WHERE entry_id = $entry_id;

-- PREP: test_list_channels_for_entry
SELECT name, content, mimetype, state FROM entry_channels WHERE entry_id = $entry_id ORDER BY name;

-- PREP: test_channel_hashes_for_entry
SELECT name, deep_hash, content_hash FROM entry_channels WHERE entry_id = $entry_id ORDER BY name;

-- PREP: test_set_entry_updated_at
UPDATE entries SET updated_at = $updated_at WHERE id = $entry_id;

-- PREP: test_entry_updated_at
SELECT updated_at FROM entries WHERE id = $entry_id;

-- PREP: test_count_log_entries_by_session
SELECT COUNT(*) AS n FROM log_entries WHERE session_id = $session_id;

-- PREP: test_get_entry_by_id
SELECT e.workspace_id, e.scheme, e.authority, e.pathname
FROM entries e WHERE e.id = $id;

-- PREP: test_first_log_entry_for_turn
SELECT * FROM log_entries WHERE turn_id = $turn_id ORDER BY sequence LIMIT 1;

-- PREP: test_set_loop_status
UPDATE loops
SET status = $status,
    terminal_result = $terminal_result
WHERE id = $id;

-- PREP: test_set_workspace_project_root
-- Sets workspaces.project_root for File-scheme intg tests.
UPDATE workspaces SET project_root = $project_root WHERE id = $id;

-- PREP: test_read_log_entries_for_turn_by_op
SELECT status_rx FROM log_entries WHERE turn_id = $turn_id AND op = $op;

-- PREP: test_delete_entry
DELETE FROM entries WHERE id = $id;

-- PREP: test_delete_session
DELETE FROM sessions WHERE id = $id;

-- PREP: test_count_subscriptions_for_entry
SELECT COUNT(*) AS n FROM subscriptions WHERE entry_id = $entry_id;

-- PREP: test_count_subscriptions_for_session
SELECT COUNT(*) AS n FROM subscriptions WHERE session_id = $session_id;

-- PREP: test_latest_subscription_for_session
SELECT entry_id, close_status FROM subscriptions
WHERE session_id = $session_id
ORDER BY id DESC
LIMIT 1;

-- PREP: test_get_entry_id_by_pathname
SELECT id FROM entries WHERE pathname = $pathname;

-- PREP: test_get_entry_by_pathname_scheme
SELECT id, scheme, authority, pathname FROM entries WHERE pathname = $pathname AND scheme = $scheme;

-- PREP: test_get_entry_by_coordinate
SELECT id, scheme, authority, pathname
FROM entries
WHERE scheme = $scheme
  AND authority = $authority
  AND pathname = $pathname;

-- PREP: test_get_channel_by_pathname
SELECT ec.content, ec.mimetype, ec.state
FROM entries e
JOIN entry_channels ec ON ec.entry_id = e.id
WHERE e.pathname = $pathname AND ec.name = $name
LIMIT 1;

-- PREP: test_get_channel_by_pathname_scheme
SELECT ec.content, ec.mimetype, ec.state
FROM entries e
JOIN entry_channels ec ON ec.entry_id = e.id
WHERE e.pathname = $pathname AND e.scheme = $scheme AND ec.name = $name
LIMIT 1;

-- PREP: test_list_entry_schemes
SELECT scheme FROM entries ORDER BY scheme;

-- PREP: test_invalid_subscription_only_closed_at
-- Used to verify the closed_at + close_status pairing CHECK constraint.
INSERT INTO subscriptions (session_id, entry_id, scheme, handle, closed_at)
VALUES ($session_id, $entry_id, 'sse', 'h', '2026-01-01T00:00:00Z');

-- PREP: test_invalid_subscription_only_close_status
INSERT INTO subscriptions (session_id, entry_id, scheme, handle, close_status)
VALUES ($session_id, $entry_id, 'sse', 'h', 200);

-- PREP: test_first_log_entry
SELECT id, session_id, origin, op, status_rx FROM log_entries
WHERE origin = 'client'
ORDER BY id LIMIT 1;

-- PREP: test_get_body_by_pathname
SELECT ec.content
FROM entry_channels ec
JOIN entries e ON e.id = ec.entry_id
WHERE e.pathname = $pathname AND ec.name = 'body';

-- PREP: test_list_workspaces
SELECT name FROM workspaces;

-- PREP: test_get_loop_by_session
SELECT id FROM loops WHERE session_id = $session_id LIMIT 1;

-- PREP: test_count_loops_by_session
SELECT COUNT(*) AS n FROM loops WHERE session_id = $session_id;

-- PREP: test_loop_queue_by_session
SELECT id, sequence, status, prompt
FROM loops WHERE session_id = $session_id
ORDER BY sequence;

-- PREP: test_list_channel_names
SELECT name FROM entry_channels WHERE entry_id = $entry_id ORDER BY name;

-- PREP: test_get_entry_id_by_scheme_pathname
SELECT id FROM entries WHERE scheme = $scheme AND pathname = $pathname;

-- PREP: test_list_entries_by_workspace_workspace_pathname
SELECT e.scheme, e.pathname
FROM entries e WHERE e.workspace_id = $workspace_id
ORDER BY e.scheme, e.pathname;

-- PREP: test_count_log_entries_session_origin
SELECT COUNT(*) AS n FROM log_entries WHERE session_id = $session_id AND origin = $origin;

-- PREP: test_fts_search
SELECT e.pathname FROM derivation_fts f
JOIN derivations d ON d.id = f.rowid
JOIN entry_channels ec ON ec.deep_hash = d.deep_hash AND ec.name = 'body'
JOIN entries e ON e.id = ec.entry_id
WHERE f.content MATCH $query AND e.workspace_id = $workspace_id
ORDER BY e.pathname;


-- PREP: test_all_loops
SELECT id, session_id, model_route_id, child_model_route_id, effort, status FROM loops ORDER BY id;

-- PREP: test_sessions_with_parent
-- Deterministic topology identity: real child sessions, their names, and their parent edge.
SELECT id, name, parent_session_id, origin FROM sessions ORDER BY id;

-- PREP: test_sessions_with_model
-- {§session-model-selection} — every session's durable model and persistent child override.
SELECT id, name, model_route_id, child_model_route_id, effort FROM sessions ORDER BY id;

-- PREP: test_edit_states
-- {§session-ownership} — a delegated child's edit settles through its inherited owner.
SELECT pathname, state FROM log_entries WHERE op = 'edit' AND origin = 'model' ORDER BY id;

-- PREP: test_all_packets
-- {§operation-results} — every stored packet, to prove no section carries strike state.
SELECT packet FROM turn_packets WHERE packet IS NOT NULL;

-- PREP: test_deep_hash
-- A workspace body's stamped deep hash (any body: the warm-completion proof).
SELECT ec.deep_hash FROM entry_channels ec
JOIN entries e ON e.id = ec.entry_id
WHERE e.workspace_id = $workspace_id AND ec.name = 'body' AND ec.deep_hash IS NOT NULL
LIMIT 1;

-- PREP: test_ops_by_loop
-- {§log-history-projection} — every model-origin op row with its status.
SELECT op, status_rx FROM log_entries WHERE origin = 'model' ORDER BY id;

-- PREP: test_set_workspace_settings
-- Set the workspaces.settings JSON bag (client open-context) for a test.
UPDATE workspaces SET settings = $settings WHERE id = $id;

-- PREP: test_open_subscription_for_session
-- ($session_id unused: the honesty tests' db holds exactly one spawn)
SELECT s.id FROM subscriptions s WHERE s.closed_at IS NULL AND $session_id IS NOT NULL LIMIT 1;

-- PREP: test_entries_by_scheme_prefix
SELECT e.id, e.pathname
FROM entries e WHERE e.workspace_id = $workspace_id AND e.scheme = $scheme AND e.pathname LIKE $prefix
ORDER BY e.pathname;

-- PREP: test_entries_with_hash_by_scheme_prefix
SELECT e.pathname, ec.deep_hash FROM entries e
JOIN entry_channels ec ON ec.entry_id = e.id AND ec.name = 'body'
WHERE e.workspace_id = $workspace_id AND e.scheme = $scheme AND e.pathname LIKE $prefix
ORDER BY e.pathname;

-- PREP: test_artifact_counts
SELECT count(DISTINCT d.id) AS artifacts, count(f.rowid) AS indexed
FROM derivations d
LEFT JOIN derivation_fts f ON f.rowid = d.id
WHERE d.deep_hash = $deep_hash AND d.state = 'complete';

-- PREP: test_artifact_insertion_order
SELECT e.pathname, MIN(d.id) AS first_rowid
FROM entries e
JOIN entry_channels ec ON ec.entry_id = e.id AND ec.name = 'body'
JOIN derivations d ON d.deep_hash = ec.deep_hash AND d.state = 'complete'
GROUP BY e.pathname;

-- PREP: test_symbol_names_for_hash
SELECT name
FROM symbol_defs
WHERE derivation_id = (SELECT id FROM derivations WHERE deep_hash = $deep_hash)
ORDER BY name;

-- PREP: test_derivation_interruption_state
SELECT ec.deep_hash,
       (SELECT count(*) FROM derivations WHERE state = 'building') AS building,
       (SELECT count(*) FROM derivations WHERE state = 'complete') AS complete
FROM entries e
JOIN entry_channels ec ON ec.entry_id = e.id AND ec.name = 'body'
WHERE e.workspace_id = $workspace_id AND e.pathname = '/interrupted.md';

-- PREP: test_derivation_state_counts
SELECT count(*) FILTER (WHERE state = 'building') AS building,
       count(*) FILTER (WHERE state = 'complete') AS complete
FROM derivations;

-- PREP: test_entries_by_pathname
SELECT id, scheme, authority, pathname FROM entries WHERE pathname = $pathname;

-- PREP: test_derivation_for_entry
SELECT d.id
FROM entries e
JOIN entry_channels ec ON ec.entry_id = e.id AND ec.name = 'body'
JOIN derivations d ON d.deep_hash = ec.deep_hash
WHERE e.id = $entry_id;

-- PREP: test_derivation_disposition
SELECT d.disposition, d.reason, ec.deep_hash
FROM entries e
JOIN entry_channels ec ON ec.entry_id = e.id AND ec.name = 'body'
JOIN derivations d ON d.deep_hash = ec.deep_hash
WHERE e.id = $entry_id;

-- PREP: test_get_log_entry_attrs_by_turn
SELECT attrs FROM log_entries WHERE turn_id = $turn_id AND op = $op ORDER BY id DESC LIMIT 1;

-- PREP: test_insert_shared_edit_at
-- Cursor-contract fixture: two occurrences may deliberately share an arbitrary
-- wall-clock stamp. Delivery identity must come from the ambient event, not `at`.
INSERT INTO log_entries (
    session_id, loop_id, turn_id, sequence, at, origin, op,
    scheme, pathname, tx, mimetype_tx, rx, mimetype_rx, status_rx
) VALUES (
    $session_id, $loop_id, $turn_id, $sequence, $at, 'model', 'edit',
    'workspace', $pathname, '', 'text/plain', $rx, 'application/json', 201
)
RETURNING (SELECT id FROM log_entry_rows WHERE turn_id = log_entries.turn_id AND sequence = log_entries.sequence) AS id;

-- PREP: test_log_entries_by_session_op
SELECT hostname, pathname, source, weight, attrs FROM log_entries WHERE session_id = $session_id AND op = $op ORDER BY id;

-- PREP: test_model_source_rows
SELECT id, turn_id, sequence, op, attrs FROM log_entries
WHERE session_id = $session_id
  AND op IS NULL
  AND json_extract(attrs, '$.kind') = 'emissionAttempt'
ORDER BY id;

-- PREP: test_turn_sources
SELECT s.turn_id, s.kind, s.sequence, s.content, s.model_call_id, s.deep_hash,
       t.producer, l.sequence AS loop_seq, t.sequence AS turn_seq
FROM turn_sources s JOIN turns t ON t.id = s.turn_id JOIN loops l ON l.id = t.loop_id
WHERE l.session_id = $session_id
ORDER BY l.sequence, t.sequence, s.kind, s.sequence;

-- PREP: test_count_entries_by_scheme
SELECT count(*) AS n FROM entries WHERE scheme = $scheme;

-- PREP: test_subscription_published_channel
SELECT published_channel FROM subscriptions WHERE id = $id;

-- PREP: test_subscription_publications
SELECT channel, published_end, terminal_published
FROM subscription_publications
WHERE subscription_id = $id
ORDER BY channel;

-- PREP: test_log_entries_by_session_op_signal
SELECT signal FROM log_entries WHERE session_id = $session_id AND op = $op ORDER BY id;

-- PREP: test_log_entries_by_session_op_full
SELECT scheme, hostname, pathname, fragment, tx, rx, mimetype_rx, status_rx, attrs, origin
FROM log_entries WHERE session_id = $session_id AND op = $op ORDER BY id;

-- PREP: test_error_rows_for_session
SELECT rx, weight FROM log_entries WHERE session_id = $session_id AND op = 'error';

-- PREP: test_disposition_rows_for_session
SELECT rx, tx, status_rx FROM log_entries WHERE session_id = $session_id AND op = 'wait' AND origin = 'model' ORDER BY id;

-- PREP: test_sessions_by_workspace
SELECT id, name, origin, parent_session_id
FROM sessions WHERE workspace_id = $workspace_id ORDER BY id;

-- PREP: test_first_turn_for_loop
SELECT packet FROM turn_packets WHERE loop_id = $loop_id ORDER BY sequence LIMIT 1;

-- PREP: test_arrival_folded
SELECT projection.folded
FROM log_entries le
JOIN log_entry_projections projection ON projection.log_entry_id = le.id
WHERE le.op = 'send' AND le.origin = '_plurnk' AND json_extract(le.attrs, '$.kind') = 'message'
LIMIT 1;
-- PREP: test_turn_id_by_seq
SELECT id FROM turns WHERE loop_id = $loop_id AND sequence = $sequence;

-- PREP: test_count_op
SELECT COUNT(*) n FROM log_entries WHERE op = $op;

-- PREP: test_set_workspace_root
UPDATE workspaces SET project_root = $project_root WHERE id = $id;

-- PREP: test_list_loops_all
SELECT id, session_id, status, terminated_at, terminal_result, terminated_by FROM loops ORDER BY id;

-- PREP: test_get_entry_attributes
SELECT e.attributes
FROM entries e WHERE e.workspace_id = $workspace_id AND e.scheme = $scheme AND e.pathname = $pathname;

-- PREP: test_seed_channel_hashed
INSERT INTO entry_channels (entry_id, name, content, mimetype, weight, content_hash, state, producer_result)
VALUES ($entry_id, $name, $content, $mimetype, COALESCE($weight, content_weight($content)), $content_hash, $state, $producer_result);

-- PREP: test_set_entry_attributes
UPDATE entries SET attributes = $attributes WHERE id = $entry_id;

-- PREP: test_count_stamped_deep_hash
SELECT COUNT(*) AS n FROM entry_channels ec
JOIN entries e ON e.id = ec.entry_id
WHERE e.workspace_id = $workspace_id AND ec.name = 'body' AND ec.deep_hash IS NOT NULL;

-- PREP: test_get_turn_meta
SELECT meta FROM turns WHERE id = $id;

-- PREP: test_schema_version
SELECT user_version AS v FROM pragma_user_version;

-- PREP: test_provider_accounting_table_info
SELECT name, type FROM pragma_table_info($table) ORDER BY cid;

-- PREP: test_count_entry_rows
SELECT COUNT(*) AS n
FROM entries e WHERE e.workspace_id = $workspace_id AND e.pathname = $pathname;

-- PREP: test_file_pathnames
SELECT e.pathname
FROM entries e WHERE e.workspace_id = $workspace_id AND e.scheme = 'file';

-- PREP: test_first_session_for_ws
SELECT id FROM sessions WHERE workspace_id = $workspace_id ORDER BY id LIMIT 1;

-- PREP: test_last_log_row
SELECT pathname, tx FROM log_entries WHERE loop_id = $loop_id ORDER BY id DESC LIMIT 1;

-- PREP: test_entry_deep_hash_by_path
SELECT ec.deep_hash
FROM entries e
JOIN entry_channels ec ON ec.entry_id = e.id AND ec.name = 'body'
WHERE e.workspace_id = $workspace_id
  AND e.scheme = $scheme
  AND e.pathname = $pathname
LIMIT 1;

-- PREP: test_log_deep_hash_by_turn_sequence
SELECT deep_hash
FROM log_entries
WHERE turn_id = $turn_id
  AND sequence = $sequence
LIMIT 1;

-- PREP: test_set_origin
UPDATE entries
SET membership_origin = $membership_origin
WHERE id IN (
    SELECT e.id FROM entries e
    WHERE e.workspace_id = $workspace_id AND e.pathname = $pathname
);

-- PREP: test_count_rows_for_pathname
SELECT COUNT(*) AS n FROM entries WHERE scheme = 'file' AND pathname = $pathname;

-- PREP: test_get_origin
SELECT e.membership_origin
FROM entries e WHERE e.workspace_id = $workspace_id AND e.pathname = $pathname;

-- PREP: test_entries_by_coordinate_workspaces
-- Every owner holding one textual coordinate, with its body — the
-- {§scheme-address} isolation probe for independent Sessions.
SELECT e.id, e.workspace_id, ec.content
FROM entries e
LEFT JOIN entry_channels ec ON ec.entry_id = e.id AND ec.name = 'body'
WHERE e.scheme = $scheme
  AND e.authority = $authority
  AND e.pathname = $pathname
ORDER BY e.workspace_id;

-- PREP: test_first_packet_turn_by_session_name
-- The first packet-bearing turn of the named session's loops (the child's first model turn).
SELECT t.id
FROM turns t JOIN loops l ON l.id = t.loop_id JOIN sessions w ON w.id = l.session_id
WHERE w.workspace_id = $workspace_id AND w.name = $name AND t.packet IS NOT NULL
ORDER BY t.id LIMIT 1;

-- PREP: test_children_of_session
-- {§session-scheme} tests: every child of a session, live or concluded, by name.
SELECT id, name FROM sessions WHERE parent_session_id = $session_id ORDER BY id;

-- PREP: test_fork_loops
-- A session's loops as a fork copies them ({§machine-processes}).
SELECT id, sequence, status, prompt, model_route_id, child_model_route_id,
       effort, max_turns, terminal_result
FROM loops WHERE session_id = $session_id ORDER BY id;

-- PREP: test_fork_log_entries
-- A session's log rows with their current projection, as a fork copies them.
SELECT id, loop_id, turn_id, sequence, at, origin, source, op, signal,
       ambient_event_id,
       scheme, username, password, hostname, port, pathname, query, fragment,
       lineMarker, tx, mimetype_tx, rx, mimetype_rx, status_rx, weight,
       state, outcome, attrs, initial_folded,
       projection.active AS projection_active,
       projection.folded AS projection_folded
FROM log_entries
JOIN log_entry_projections projection ON projection.log_entry_id = log_entries.id
WHERE session_id = $session_id
ORDER BY id;

-- PREP: test_fork_scratch_entries
-- A session's named scratch with its liveness, as a fork selects it.
SELECT e.id, e.scheme, e.authority, e.pathname, e.attributes,
       EXISTS (
           SELECT 1 FROM entry_channels c
           WHERE c.entry_id = e.id AND c.state = 'active'
       ) AS active
FROM entries e
JOIN sessions w ON w.workspace_id = e.workspace_id AND w.name = e.authority
WHERE w.id = $session_id AND e.scheme IN ('session', 'prompt')
ORDER BY e.id;

-- PREP: test_insert_log_curation_effect
INSERT INTO log_curation_effects (
    operation_log_entry_id, target_log_entry_id,
    active_before, active_after, folded_before, folded_after
)
VALUES (
    $operation_log_entry_id, $target_log_entry_id,
    $active_before, $active_after, $folded_before, $folded_after
);

-- PREP: test_bag_of_turn
-- {§packet}: the bag exactly as turns.packet stores it, sections not assembled.
SELECT packet FROM turns WHERE id = $id;

-- PREP: test_set_channel_content
-- {§content-store} witnesses: rewrite a channel's body so its derivation is superseded.
UPDATE entry_channels SET content = $content WHERE entry_id = $entry_id AND name = 'body';

-- PREP: test_fts_count
SELECT COUNT(*) AS n FROM derivation_fts;

-- PREP: test_turn_sections_count
SELECT COUNT(*) AS n FROM turn_sections WHERE turn_id = $turn_id;

-- PREP: test_complete_turn_at
-- {§content-store} witnesses: backdate a turn's completion.
UPDATE turns SET completed_at = $completed_at WHERE id = $id;

-- PREP: test_open_subscription_detached
-- {§loop-completion} witnesses: an open stream, detached or not, on an entry of the session's.
INSERT INTO subscriptions (id, session_id, entry_id, scheme, handle, detached)
VALUES (
    MAX(COALESCE((SELECT MAX(id) FROM subscriptions), 0), COALESCE((SELECT seq FROM entity_sequences WHERE name = 'subscriptions'), 0)) + 1,
    $session_id, $entry_id, 'sh', 'sh: sleep', $detached
)
RETURNING id;

-- PREP: test_close_subscription
-- {§loop-completion} witnesses: settle a stream with a plain success.
UPDATE subscriptions
SET closed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), close_status = 200, close_result = '{"status":200}', channel_results = '{}'
WHERE id = $id;

-- PREP: test_strike_streak
-- {§engine-rails} — the loop's persisted strike streak, the rail's own truth.
SELECT strike_streak FROM loops WHERE id = $loop_id;
-- PREP: test_last_loop_reply
-- {§message-completion}: the latest nonempty reply the loop gave to the message that started it (ordinal 1),
-- or the latest reply in the loop when no originating message was answered.
SELECT COALESCE(
    (SELECT r.content
     FROM log_responses r
     JOIN sessions producer ON producer.id = r.session_id
     JOIN json_each(r.rx, '$.repliedTo') reply
     JOIN message_sources m ON m.key_path = reply.value AND m.workspace_id = producer.workspace_id
     WHERE m.loop_id = $loop_id AND m.ordinal = 1 AND length(r.content) > 0
     ORDER BY r.id DESC LIMIT 1),
    (SELECT content FROM message_responses WHERE loop_id = $loop_id AND length(content) > 0
     ORDER BY id DESC LIMIT 1)
) AS content;

-- PREP: test_content_store_count
SELECT COUNT(*) AS n, SUM(length(content)) AS bytes FROM contents;

-- PREP: test_loop_termination_events
SELECT rx FROM ambient_events WHERE kind = 'loop_termination' AND recipient_session_id = $recipient_session_id ORDER BY id;
-- PREP: test_edit_rows_by_session
-- {§digest-forensic-fidelity}: a session's model-authored edits with the scope and pattern they authored.
SELECT id, pathname, status_rx, lineMarker AS line_marker,
       CASE WHEN json_valid(tx) THEN json_extract(tx, '$.matcher.raw') END AS pattern
FROM log_entries WHERE session_id = $session_id AND op = 'edit' AND origin = 'model' ORDER BY id;

-- PREP: test_emission_rows_by_session
-- {§turn-source-resources}: a session's emission announcements with their coordinates and projection state.
SELECT l.sequence || '/' || t.sequence || '/' || le.sequence AS coordinate,
       le.origin, le.op, le.scheme, le.hostname, le.pathname, le.attrs, le.rx, le.initial_folded,
       projection.active, projection.folded
FROM log_entries le
JOIN turns t ON t.id = le.turn_id
JOIN loops l ON l.id = le.loop_id
JOIN log_entry_projections projection ON projection.log_entry_id = le.id
WHERE le.session_id = $session_id AND json_extract(le.attrs, '$.kind') = 'emission'
ORDER BY le.id;

-- PREP: test_turn_sources_by_turn
SELECT kind, content FROM turn_sources WHERE turn_id = $turn_id ORDER BY kind;

-- PREP: test_open_message_from
-- {§loop-completion}: the newest message a named session sent in a workspace that has no completion yet.
SELECT m.path FROM message_sources m
WHERE m.workspace_id = $workspace_id AND m.source = $source
  AND NOT EXISTS (SELECT 1 FROM message_completions c WHERE c.message_id = m.id)
ORDER BY m.id DESC LIMIT 1;

-- PREP: test_message_completions_from
-- {§message-completion}: the completions of a named session's messages, with optional completing log row provenance.
SELECT c.status, c.response_id, le.origin FROM message_completions c
JOIN message_sources m ON m.id = c.message_id
LEFT JOIN log_entries le ON le.id = c.response_id
WHERE m.workspace_id = $workspace_id AND m.source = $source
ORDER BY c.message_id ASC;

-- PREP: test_message_completions_by_loop
SELECT m.id AS message_id, m.ordinal, m.source, c.status, c.response_id
FROM loop_messages m
LEFT JOIN message_completions c ON c.message_id = m.id
WHERE m.loop_id = $loop_id
ORDER BY m.ordinal ASC;

-- PREP: test_ambient_replies_to_session
SELECT ae.op, ae.status_rx, ae.rx, ae.attrs, s.wake_revision
FROM ambient_events ae
JOIN sessions s ON s.id = ae.recipient_session_id
WHERE ae.recipient_session_id = $recipient_session_id AND ae.kind = 'reply'
ORDER BY ae.id ASC;

-- PREP: test_session_fork_provenance
SELECT id, name, parent_session_id, fork_source_session_id, fork_through_log_entry_id, persona, model_route_id, effort
FROM sessions
WHERE id = $id;

-- EXEC: test_refuse_recovery_turn_settlement
-- {§session-causal-admission}: fail after the loop transition, inside durable settlement.
CREATE TRIGGER test_refuse_recovery_turn_settlement
BEFORE UPDATE OF completed_at ON turns
WHEN NEW.status = 500
BEGIN
    SELECT RAISE(ABORT, 'recovery settlement fixture');
END;

-- PREP: test_mutate_session_capability_scope
UPDATE sessions
SET capability_scope = $capability_scope
WHERE id = $id;

-- PREP: test_raw_turns_inline_replay_count
SELECT COUNT(*) AS inline_count
FROM turns
WHERE loop_id = $loop_id
  AND packet IS NOT NULL
  AND json_type(packet, '$.assistantReplay') IS NOT NULL;

-- PREP: test_turn_assistant_replays_stats
SELECT COUNT(*) AS row_count, COUNT(DISTINCT tar.content_id) AS distinct_contents
FROM turn_assistant_replays tar
JOIN turns t ON t.id = tar.turn_id
WHERE t.loop_id = $loop_id;
