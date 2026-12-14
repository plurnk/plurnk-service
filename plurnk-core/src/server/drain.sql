-- {§session-loop-lifecycle} — the session-level loop queue: enqueue at status 100,
-- claim eligible tasks atomically (100 → 102) in FIFO order and continue draining.

-- {§session-model-selection} — resolved model routes are append-only; one row per complete
-- resolved tuple. Create-or-lookup is one owner (the drain boundary).
-- PREP: model_route_lookup
SELECT id FROM model_routes
WHERE coalesce(alias, '') = coalesce($alias, '')
  AND provider = $provider
  AND model = $model
  AND coalesce(base_url, '') = coalesce($base_url, '');

-- PREP: model_route_create
INSERT INTO model_routes (alias, provider, model, base_url)
VALUES ($alias, $provider, $model, $base_url)
ON CONFLICT (coalesce(alias, ''), provider, model, coalesce(base_url, ''))
DO UPDATE SET id = model_routes.id
RETURNING id;

-- PREP: model_route_by_id
SELECT alias, provider, model, base_url FROM model_routes WHERE id = $id;

-- PREP: drain_enqueue_loop
-- Insert a loop at queued state. Sequence is per-session, 1-based.
INSERT INTO loops (id, session_id, sequence, status, prompt, prompt_source, model_route_id, child_model_route_id, effort, max_turns, proposal_policy)
VALUES (
    MAX(COALESCE((SELECT MAX(id) FROM loops), 0), COALESCE((SELECT seq FROM entity_sequences WHERE name = 'loops'), 0)) + 1,
    $session_id, (SELECT COALESCE(MAX(sequence), 0) + 1 FROM loops WHERE session_id = $session_id), 100,
    $prompt, $prompt_source, $model_route_id, $child_model_route_id, $effort, $max_turns, $proposal_policy
)
RETURNING id;

-- PREP: drain_update_loop_proposal_policy
UPDATE loops
SET proposal_policy = $proposal_policy
WHERE id = $loop_id
RETURNING id;

-- PREP: drain_ready_loop
SELECT id FROM loops WHERE session_id = $session_id AND status = 100
ORDER BY sequence LIMIT 1;

-- PREP: drain_claim_next_loop
-- Claim the oldest queued loop.
UPDATE loops
SET status = 102
WHERE id = (
    SELECT id FROM loops
    WHERE session_id = $session_id AND status = 100
    ORDER BY sequence ASC
    LIMIT 1
)
RETURNING id, sequence, prompt, max_turns;

-- PREP: drain_get_loop_max_turns
SELECT max_turns FROM loops WHERE id = $loop_id;

-- PREP: drain_message_recipient
-- {§session-wait-timing} {§session-wait-timing}
SELECT id, sequence, status FROM loops
WHERE session_id = $session_id
  AND (($loop_id IS NULL AND status IN (102, 202))
    OR (id = $loop_id AND status IN (100, 102, 202)))
ORDER BY (status = 102) DESC, sequence ASC
LIMIT 1;

-- PREP: drain_passive_message_recipient
-- {§session-wait-timing} {§message-arrival}: passive (`wake: false`) arrivals also fold onto a queued (`100`) loop.
SELECT id, sequence, status FROM loops
WHERE session_id = $session_id
  AND (($loop_id IS NULL AND status IN (100, 102, 202))
    OR (id = $loop_id AND status IN (100, 102, 202)))
ORDER BY (status = 102) DESC, (status = 202) DESC, sequence ASC
LIMIT 1;

-- PREP: drain_message_source
SELECT l.session_id, w.workspace_id, l.status
FROM loops l JOIN sessions w ON w.id = l.session_id
WHERE l.id = $loop_id;

-- PREP: drain_next_turn_seq_for_loop
-- Next turn sequence for the given loop. Used by Engine.inject to compute
-- the turn on which its next message will be published.
SELECT COALESCE(MAX(sequence), 0) + 1 AS next FROM turns WHERE loop_id = $loop_id;

-- PREP: drain_get_session_workspace
-- Resolve sessionId → workspaceId. Needed when wake/inject paths only have the
-- sessionId (e.g., a stream concluded in session X; daemon needs the workspace
-- context paired with that session's owner identity).
SELECT workspace_id FROM sessions WHERE id = $session_id;

-- PREP: drain_enqueue_message
-- {§message-arrival}: append one message to the loop's inbox in arrival order. Ordinal 1 is the
-- loop's initial message; a later arrival takes the next ordinal. {§loop-completion}: a session's own
-- operation names itself as the message's opener, by the row it writes.
WITH RECURSIVE
    principal(prefix) AS (
        SELECT CASE
            WHEN json_valid($evidence)
             AND json_type($evidence, '$.actorPrefix') = 'text'
             AND json_extract($evidence, '$.actorPrefix') NOT IN ('', 'client', 'owner', 'operator', 'anonymous', '_plurnk')
            THEN json_extract($evidence, '$.actorPrefix') || '_'
            WHEN (COALESCE($source, $address) LIKE 'acp://%' OR COALESCE($source, $address) LIKE 'mcp://%')
             AND (
                 CASE
                     WHEN instr(substr(COALESCE($source, $address), 7), '/') > 0
                     THEN substr(COALESCE($source, $address), 7, instr(substr(COALESCE($source, $address), 7), '/') - 1)
                     ELSE substr(COALESCE($source, $address), 7)
                 END
             ) NOT IN ('', 'client', 'owner', 'operator', 'anonymous', '_plurnk')
            THEN (
                 CASE
                     WHEN instr(substr(COALESCE($source, $address), 7), '/') > 0
                     THEN substr(COALESCE($source, $address), 7, instr(substr(COALESCE($source, $address), 7), '/') - 1)
                     ELSE substr(COALESCE($source, $address), 7)
                 END
             ) || '_'
            ELSE ''
        END
    ),
    window_suffixes(rest, val) AS (
        SELECT substr(m.message_key, length(p.prefix) + 1), 0
        FROM loop_messages m
        JOIN loops l ON l.id = m.loop_id
        CROSS JOIN principal p
        WHERE l.session_id = (SELECT session_id FROM loops WHERE id = $loop_id)
          AND CASE
              WHEN p.prefix != '' THEN substr(m.message_key, 1, length(p.prefix)) = p.prefix
              ELSE instr(m.message_key, '_') = 0
          END
          AND length(substr(m.message_key, length(p.prefix) + 1)) BETWEEN 2 AND 5
          AND substr(m.message_key, length(p.prefix) + 1) NOT GLOB '*[^0-9a-zA-Z]*'
        UNION ALL
        SELECT substr(rest, 2),
               val * 62 + instr('0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ', substr(rest, 1, 1)) - 1
        FROM window_suffixes
        WHERE rest != ''
    ),
    seq(q, s) AS (
        SELECT CAST(COALESCE((SELECT MAX(val) + 1 FROM window_suffixes WHERE rest = ''), 0) AS INTEGER), ''
        UNION ALL
        SELECT CAST(q / 62 AS INTEGER),
               substr('0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ', (q % 62) + 1, 1) || s
        FROM seq
        WHERE q > 0
    ),
    encoded(suffix) AS (
        SELECT CASE
            WHEN length(s) = 0 THEN '00'
            WHEN length(s) = 1 THEN '0' || s
            ELSE s
        END
        FROM seq
        WHERE q = 0
    )
INSERT INTO loop_messages (id, loop_id, ordinal, message_key, source, body, open_paths, evidence, address, opened_turn_id, opened_sequence)
SELECT MAX(COALESCE((SELECT MAX(id) FROM loop_messages), 0), COALESCE((SELECT seq FROM entity_sequences WHERE name = 'loop_messages'), 0)) + 1,
       $loop_id,
       (SELECT COALESCE(MAX(ordinal), 0) + 1 FROM loop_messages WHERE loop_id = $loop_id),
       (SELECT prefix || suffix FROM principal, encoded),
       $source, $body, $open_paths, $evidence, $address, $opened_turn_id, $opened_sequence
WHERE EXISTS (SELECT 1 FROM loops WHERE id = $loop_id AND status IN (100, 102, 202))
RETURNING id, ordinal, message_key;
-- PREP: drain_message_path
-- {§loop-completion}: an admitted message's durable address, the one Open Work names, and its short model key_path.
SELECT path, key_path FROM message_sources WHERE id = $id;

-- PREP: drain_unpublished_messages_for_loop
-- {§message-arrival}: the messages the loop contains but has not yet published, oldest
-- first; the next turn boundary publishes each as an inbound send row exactly once.
SELECT id, ordinal, source, body, open_paths, evidence, key_path AS path, path AS durable_path
FROM message_sources
WHERE loop_id = $loop_id AND log_entry_id IS NULL
ORDER BY ordinal ASC;

-- PREP: drain_has_unpublished_messages
-- {§message-arrival}: existence is enough to defer conclusion;
-- publication alone needs the bodies and their ordering.
SELECT 1 AS pending
FROM loop_messages
WHERE loop_id = $loop_id AND log_entry_id IS NULL
LIMIT 1;

-- PREP: drain_settle_message_passive
-- {§message-completion}: non-obligating arrivals settle immediately with response_id = NULL and status = 200.
INSERT INTO message_completions (message_id, response_id, status)
VALUES ($message_id, NULL, 200)
ON CONFLICT (message_id) DO NOTHING;

-- PREP: drain_unpublished_passive_messages_for_loop
-- {§message-arrival}: unpublished non-waking messages awaiting immediate or turn-tail maintenance publication.
SELECT id, ordinal, source, body, open_paths, evidence, key_path AS path, path AS durable_path
FROM message_sources
WHERE loop_id = $loop_id
  AND log_entry_id IS NULL
  AND COALESCE(json_extract(evidence, '$.wake'), 1) = 0
ORDER BY ordinal ASC;

-- PREP: drain_has_unpublished_waking_messages
-- {§message-arrival}: whether an unpublished waking arrival requires another inference turn or immediate wake.
SELECT 1 AS pending
FROM loop_messages
WHERE loop_id = $loop_id
  AND log_entry_id IS NULL
  AND COALESCE(json_extract(evidence, '$.wake'), 1) != 0
LIMIT 1;

-- PREP: drain_publish_message
-- The inbox row's one publication: the inbound send row it became.
UPDATE loop_messages SET log_entry_id = $log_entry_id
WHERE id = $id AND log_entry_id IS NULL
RETURNING id;

-- PREP: drain_find_slept_loop
-- Existence/arrival selection only; completion wakes use all eligible waits.
SELECT id FROM loops WHERE session_id = $session_id AND status = 202 ORDER BY sequence ASC LIMIT 1;

-- PREP: drain_loop_generation_policy
SELECT model_route_id, child_model_route_id, effort FROM loops WHERE id = $loop_id;

-- PREP: drain_loop_trace_metadata
SELECT s.name AS session_name,
       s.persona AS persona,
       (SELECT COUNT(*) FROM turns t WHERE t.loop_id = $loop_id) AS prior_turns,
       (SELECT m.evidence FROM loop_messages m WHERE m.loop_id = $loop_id AND m.ordinal = 1) AS opening_evidence
FROM loops l
JOIN sessions s ON s.id = l.session_id
WHERE l.id = $loop_id;

-- PREP: drain_loop_unpublished_evidences
SELECT m.evidence
FROM loop_messages m
WHERE m.loop_id = $loop_id AND m.log_entry_id IS NULL AND m.ordinal > 1
ORDER BY m.ordinal ASC;

-- PREP: session_parent_id
-- A session's parent (session:// spawn / fork set parent_session_id, {§lifecycle-terms}). NULL = a root session.
-- {§session-causal-admission}: direct parent of a terminal task's session.
SELECT parent_session_id FROM sessions WHERE id = $session_id;

-- PREP: session_lineage_contains
-- Whether $root_session_id is $session_id or one of its ancestors — the workspace
-- gate's lineage test for exclusive holders.
WITH RECURSIVE lineage(id) AS (
    SELECT $session_id
    UNION ALL
    SELECT w.parent_session_id
    FROM sessions w
    JOIN lineage l ON w.id = l.id
    WHERE w.parent_session_id IS NOT NULL
)
SELECT 1 AS member
FROM lineage
WHERE id = $root_session_id
LIMIT 1;
