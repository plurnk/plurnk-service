-- Durable loop lifecycle transitions. LoopLifecycle is the only TypeScript owner
-- of the transitions; callers request them rather than writing status. The loop's
-- identity read (engine_loop_sequence) is shared by every coordinate renderer.

-- PREP: lifecycle_execution_budget
UPDATE loops SET execution_budget_ms = COALESCE(execution_budget_ms, $budget_ms)
WHERE id = $loop_id AND status = 102
RETURNING session_id, execution_budget_ms, execution_elapsed_ms;

-- PREP: lifecycle_execution_status
SELECT execution_budget_ms, execution_elapsed_ms FROM loops WHERE id = $loop_id;

-- PREP: lifecycle_turn_has_inference_call
SELECT 1 AS present FROM inference_calls WHERE turn_id = $turn_id LIMIT 1;

-- PREP: lifecycle_checkpoint_execution
UPDATE loops SET execution_elapsed_ms = $elapsed_ms WHERE id = $loop_id;

-- PREP: lifecycle_park_loop
UPDATE loops
SET status = 202,
    execution_elapsed_ms = COALESCE($elapsed_ms, execution_elapsed_ms),
    wait_revision = wait_revision + 1,
    wait_poll_at = $poll_at
WHERE id = $loop_id AND status = 102
RETURNING id;

-- PREP: lifecycle_wake_loop
UPDATE loops
SET status = 100,
    wait_poll_at = NULL
WHERE id = $loop_id AND status = 202
  AND ($revision IS NULL OR wait_revision = $revision)
  AND ($due_at IS NULL OR wait_poll_at <= $due_at)
  AND ($event_only = 0 OR observed_wake_revision < (SELECT wake_revision FROM sessions WHERE id = loops.session_id))
  AND NOT EXISTS (
      SELECT 1 FROM log_entry_rows le
      WHERE le.loop_id = loops.id
        AND le.state = 'proposed'
        AND NOT EXISTS (SELECT 1 FROM proposal_decisions pd WHERE pd.log_entry_id = le.id)
  )
RETURNING id;

-- PREP: lifecycle_wake_gated_loop
UPDATE loops
SET status = 100,
    wait_poll_at = NULL
WHERE id = $loop_id AND status = 202
RETURNING id;

-- PREP: lifecycle_loop_question_only_hold
SELECT CASE
    WHEN held.sessions = 0
     AND held.messages = 0
     AND held.streams > 0
     AND NOT EXISTS (
         SELECT 1
         FROM subscriptions sub
         JOIN entries e ON e.id = sub.entry_id
         WHERE sub.session_id = l.session_id
           AND sub.closed_at IS NULL
           AND sub.detached = 0
           AND NOT (
               e.scheme = 'exec'
               AND e.attributes IS NOT NULL
               AND (
                   json_extract(e.attributes, '$.question') IS 1
                   OR json_extract(e.attributes, '$.interactionId') IS NOT NULL
               )
           )
     )
    THEN 1
    ELSE 0
END AS only_question
FROM loops l
JOIN loop_obligations held ON held.loop_id = l.id
WHERE l.id = $loop_id;

-- PREP: lifecycle_parked_loops
SELECT id, wait_revision, wait_poll_at
FROM loops WHERE session_id = $session_id AND status = 202
ORDER BY sequence;

-- PREP: lifecycle_has_unobserved_completion
SELECT id
FROM loops
WHERE id = $loop_id AND status = 202
  AND observed_wake_revision < (SELECT wake_revision FROM sessions WHERE id = loops.session_id);

-- PREP: lifecycle_finish_loop
UPDATE loops
SET status = $status,
    execution_elapsed_ms = COALESCE($elapsed_ms, execution_elapsed_ms),
    wait_poll_at = NULL,
    terminal_result = $result,
    terminated_by = $terminated_by
WHERE id = $loop_id AND status IN (100, 102, 202)
  AND ($require_observed = 0 OR NOT EXISTS (SELECT 1 FROM loop_messages WHERE loop_id = loops.id AND log_entry_id IS NULL))
  AND ($require_observed = 0 OR NOT EXISTS (SELECT 1 FROM unanswered_messages WHERE loop_id = loops.id))
  AND ($require_observed = 0 OR observed_wake_revision = (SELECT wake_revision FROM sessions WHERE id = loops.session_id))
RETURNING terminal_result;

-- PREP: lifecycle_loop_status
SELECT status, terminal_result, terminated_by FROM loops WHERE id = $loop_id;

-- PREP: lifecycle_loop_observation
-- {§operation-results} {§notifications}: the loop's number, prompt, stamps and packet count,
-- the facts a lifecycle beat or a terminal carries, read where a snapshot reads them.
SELECT sequence AS loopSeq, prompt, claimed_at AS claimedAt, terminated_at AS terminatedAt,
       (SELECT COUNT(*) FROM turns WHERE turns.loop_id = loops.id AND turns.packet IS NOT NULL) AS packetCount
FROM loops
WHERE id = $loop_id;

-- PREP: lifecycle_loop_turns
SELECT id FROM turns WHERE loop_id = $loop_id ORDER BY sequence, id;

-- PREP: lifecycle_loop_model_turn_count
-- Producer-neutral operation turns are chronology, not inference allowance.
-- Completed inference turns count even when no provider response was admitted.
SELECT COUNT(*) AS count
FROM turns
WHERE loop_id = $loop_id
  AND producer = 'model'
  AND kind = 'inference'
  AND completed_at IS NOT NULL;

-- PREP: lifecycle_session_tree
WITH RECURSIVE tree(id, depth) AS (
    SELECT id, 0 FROM sessions WHERE id = $session_id
    UNION ALL
    SELECT child.id, tree.depth + 1
    FROM sessions child
    JOIN tree ON child.parent_session_id = tree.id
)
-- CROSS JOIN fixes the nesting: the walked tree is the outer loop and each session is a
-- primary-key probe, instead of a scan of every session probing the tree ({§db-migrations}).
SELECT tree.id AS session_id, tree.depth,
       MAX(
           sessions.cancelled_through_sequence,
           COALESCE((SELECT MAX(sequence) FROM loops WHERE session_id = sessions.id AND status NOT IN (100, 102, 202)), 0)
       ) AS cancelled_through_sequence
FROM tree CROSS JOIN sessions ON sessions.id = tree.id
WHERE $include_root = 1 OR tree.id <> $session_id
ORDER BY tree.depth DESC, tree.id;

-- PREP: lifecycle_checkpoint_executions
-- Consumption measured by the process-local monotonic timers ({§session-wait-timing}) lands
-- before the cutoff, so the cancellation trigger finds every live loop's charge already durable.
UPDATE loops
SET execution_elapsed_ms = (
    SELECT json_extract(value, '$.elapsed_ms') FROM json_each($executions)
    WHERE json_extract(value, '$.loop_id') = loops.id
)
WHERE id IN (SELECT json_extract(value, '$.loop_id') FROM json_each($executions));

-- PREP: lifecycle_cancel_sessions
-- {§session-causal-admission}: the cutoff and the cancellation are one durable decision — this
-- statement writes both onto the session, and sessions_cancel_live_loops retires the loops inside it.
UPDATE sessions
SET cancelled_through_sequence = MAX(cancelled_through_sequence, COALESCE(
        (SELECT MAX(sequence) FROM loops WHERE session_id = sessions.id), 0
    )),
    cancellation = $result
WHERE id IN (SELECT value FROM json_each($session_ids));

-- PREP: lifecycle_cancelled_loops
SELECT loops.id AS loop_id, loops.session_id, loops.terminal_result FROM loops
JOIN json_each($session_cutoffs) cutoff ON loops.session_id = json_extract(cutoff.value, '$.session_id')
WHERE loops.sequence > json_extract(cutoff.value, '$.cancelled_through_sequence')
  AND loops.status = 499 AND loops.terminated_by = 'cancel'
ORDER BY loops.id;

-- INIT: loops_stamp_claimed_at_insert
-- {§session-wait-timing}: a loop inserted running is claimed at its insertion; the first claim stays.
DROP TRIGGER IF EXISTS loops_stamp_claimed_at_insert;
CREATE TRIGGER loops_stamp_claimed_at_insert
AFTER INSERT ON loops
WHEN NEW.status = 102 AND NEW.claimed_at IS NULL
BEGIN
    UPDATE loops SET claimed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = NEW.id;
END;

-- INIT: loops_stamp_claimed_at_update
-- {§session-wait-timing}: a queued loop is claimed when it first moves to 102.
DROP TRIGGER IF EXISTS loops_stamp_claimed_at_update;
CREATE TRIGGER loops_stamp_claimed_at_update
AFTER UPDATE OF status ON loops
WHEN NEW.status = 102 AND OLD.status <> 102 AND NEW.claimed_at IS NULL
BEGIN
    UPDATE loops SET claimed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = NEW.id;
END;

-- INIT: loops_stamp_terminated_at
-- {§session-scheme}: a loop crossing into a terminal status stamps terminated_at, so sibling
-- sessions observe the terminal outcome uniformly across every conclusion path.
-- The stamp updates terminated_at,
-- never status, so it cannot re-fire this trigger. Terminals: 200 done · 413 budget ·
-- 429 turn-ceiling · 499 cancel · 500 fail · 504 execution timeout · 508 runaway. (202 = parked/sleeping, NOT terminal.)
DROP TRIGGER IF EXISTS loops_stamp_terminated_at;
CREATE TRIGGER loops_stamp_terminated_at
AFTER UPDATE OF status ON loops
WHEN NEW.status IN (200, 413, 429, 499, 500, 504, 508) AND OLD.status NOT IN (200, 413, 429, 499, 500, 504, 508)
BEGIN
    UPDATE loops SET terminated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = NEW.id;
    UPDATE sessions
    SET cancelled_through_sequence = MAX(cancelled_through_sequence, NEW.sequence)
    WHERE id = NEW.session_id AND NEW.status = 499 AND NEW.terminated_by = 'cancel';
END;

-- INIT: loops_settle_mailbox_on_terminate
-- {§loop-completion} {§message-arrival} {§message-completion}: crossing into any terminal status
-- atomically drains the incarnation's mailbox inside the same SQLite statement:
-- 1. Unreceived follow-ups (ordinal > 1, log_entry_id IS NULL) on a non-cancelled model session
--    move in arrival order onto a queued recovery incarnation (orphan_source_loop_id = NEW.id).
-- 2. Any remaining unanswered message sent by another session (except a child's initial delegated
--    task, which loops_append_ambient_event already delivers as loop_termination) publishes a
--    'DOWN' reply ambient event and bumps the caller's wake_revision.
-- 3. Every remaining unanswered message on NEW.id settles 499 in message_completions with
--    response_id = NULL, leaving zero unanswered rows on a terminal loop.
DROP TRIGGER IF EXISTS loops_settle_mailbox_on_terminate;
CREATE TRIGGER loops_settle_mailbox_on_terminate
AFTER UPDATE OF status ON loops
WHEN NEW.status IN (200, 413, 429, 499, 500, 504, 508) AND OLD.status NOT IN (200, 413, 429, 499, 500, 504, 508)
BEGIN
    INSERT INTO loops (
        id, session_id, sequence, status, prompt, prompt_source,
        model_route_id, child_model_route_id, effort, max_turns, orphan_source_loop_id
    )
    SELECT COALESCE(
               (SELECT id FROM loops WHERE orphan_source_loop_id = NEW.id),
               MAX(COALESCE((SELECT MAX(id) FROM loops), 0), COALESCE((SELECT seq FROM entity_sequences WHERE name = 'loops'), 0)) + 1
           ),
           NEW.session_id,
           (SELECT COALESCE(MAX(sequence), 0) + 1 FROM loops WHERE session_id = NEW.session_id),
           100, m.body, m.source,
           NEW.model_route_id, NEW.child_model_route_id, NEW.effort, NEW.max_turns, NEW.id
    FROM sessions w
    JOIN loop_messages m ON m.id = (
        SELECT id FROM loop_messages
        WHERE loop_id = NEW.id AND ordinal > 1 AND log_entry_id IS NULL
          AND COALESCE(json_extract(evidence, '$.wake'), 1) != 0
        ORDER BY ordinal ASC LIMIT 1
    )
    WHERE w.id = NEW.session_id
      AND w.origin = 'model'
      AND NEW.terminated_by IS NOT 'cancel'
      AND NEW.sequence > w.cancelled_through_sequence
    ON CONFLICT (orphan_source_loop_id) DO NOTHING;

    UPDATE loop_messages
    SET loop_id = (SELECT id FROM loops WHERE orphan_source_loop_id = NEW.id AND status = 100),
        ordinal = orphaned.new_ordinal
    FROM (
        SELECT id, ROW_NUMBER() OVER (ORDER BY ordinal ASC) AS new_ordinal
        FROM loop_messages
        WHERE loop_id = NEW.id AND ordinal > 1 AND log_entry_id IS NULL
          AND COALESCE(json_extract(evidence, '$.wake'), 1) != 0
    ) AS orphaned
    WHERE loop_messages.id = orphaned.id
      AND EXISTS (SELECT 1 FROM loops WHERE orphan_source_loop_id = NEW.id AND status = 100);

    INSERT INTO ambient_events (
        id, workspace_id, producer_session_id, recipient_session_id, workspace_broadcast,
        kind, source_record_id, source, op,
        tx, mimetype_tx, rx, mimetype_rx, status_rx, state, attrs
    )
    SELECT MAX(COALESCE((SELECT MAX(id) FROM ambient_events), 0), COALESCE((SELECT seq FROM entity_sequences WHERE name = 'ambient_events'), 0)) + ROW_NUMBER() OVER (ORDER BY m.id, s.sender_session_id),
           w.workspace_id, NEW.session_id, s.sender_session_id, 0,
           'reply', NEW.id, NULL, 'fail',
           json_object(
               'op', 'fail',
               'target', m.key_path,
               'body', 'Loop ' || NEW.sequence || ' ended with status '
                   || COALESCE(json_extract(NEW.terminal_result, '$.status'), NEW.status)
                   || '; this message was not answered.'
           ),
           'application/json',
           json_object('status', 200, 'repliedTo', json_array(m.key_path), 'completion', 499),
           'application/json',
           200, 'resolved',
           json_object('kind', 'reply', 'messageId', m.id)
    FROM unanswered_messages m
    JOIN sessions w ON w.id = NEW.session_id
    JOIN message_senders s ON s.message_id = m.id
    JOIN sessions caller ON caller.id = s.sender_session_id AND caller.workspace_id = w.workspace_id
    WHERE m.loop_id = NEW.id
      AND s.sender_session_id != NEW.session_id
      AND NOT (m.ordinal = 1 AND s.sender_session_id IS w.parent_session_id)
    ON CONFLICT DO NOTHING;

    INSERT INTO message_completions (message_id, response_id, status)
    SELECT m.id, NULL, 499
    FROM unanswered_messages m
    WHERE m.loop_id = NEW.id
    ON CONFLICT(message_id) DO NOTHING;

    -- {§loop-completion}: dual of 'DOWN' — when a model caller loop concludes without waiting on its
    -- outbound requests, relinquish their reply obligations (200 on normal conclusion, 499 otherwise)
    -- while keeping the delivered messages in the recipients' mailboxes.
    INSERT INTO message_completions (message_id, response_id, status)
    SELECT m.id, NULL, CASE WHEN NEW.status = 200 THEN 200 ELSE 499 END
    FROM unanswered_messages m
    JOIN message_senders s ON s.message_id = m.id
    JOIN sessions sender_w ON sender_w.id = NEW.session_id
    JOIN sessions recipient_w ON recipient_w.id = m.session_id
    WHERE s.sender_loop_id = NEW.id
      AND sender_w.origin = 'model'
      AND m.loop_id != NEW.id
      AND NOT (m.ordinal = 1 AND recipient_w.parent_session_id IS NEW.session_id)
    ON CONFLICT(message_id) DO NOTHING;
END;

-- INIT: sessions_cancel_live_loops
-- {§session-causal-admission}: writing a session's cancellation retires its live loops in the same
-- statement — 499, waits cleared, the
-- Problem instanced per loop. Loops already terminal keep their own outcome.
DROP TRIGGER IF EXISTS sessions_cancel_live_loops;
CREATE TRIGGER sessions_cancel_live_loops
AFTER UPDATE OF cancellation ON sessions
WHEN NEW.cancellation IS NOT NULL
BEGIN
    UPDATE loops
    SET status = 499,
        wait_poll_at = NULL,
        terminal_result = json_set(
            NEW.cancellation,
            '$.problem.instance',
            'ops://' || NEW.name || '/' || sequence
        ),
        terminated_by = 'cancel'
    WHERE session_id = NEW.id
      AND status IN (100, 102, 202);
END;

-- PREP: engine_loop_sequence
SELECT sequence FROM loops WHERE id = $loop_id;

-- PREP: loop_resource_identity
SELECT 'ops://' || w.name || '/' || l.sequence AS resource
FROM loops l JOIN sessions w ON w.id = l.session_id WHERE l.id = $loop_id;

-- PREP: loop_live_obligations
-- {§loop-completion}: the live work a loop is held on — its session's open streams, live children, and the
-- messages it sent to other sessions that await completion.
SELECT streams, sessions, messages FROM loop_obligations WHERE loop_id = $loop_id;

-- PREP: lifecycle_tree_budget
-- {§operator-config-workspace-settings} — the budget of the session tree a loop belongs to. The owner is
-- the current loop (id at or below this loop's) of the topmost non-runtime ancestor-or-self session
-- that has one: for a tree a client started, the root session's loop current when this loop began; a loop
-- with no such ancestor owns its own budget. Every model call on the owner's loop and on any
-- later loop of the owner's descendants spends it, emission and bare alike, open or settled, one
-- per call however many physical requests it took.
WITH RECURSIVE up(id, parent_session_id, origin, depth) AS (
    SELECT w.id, w.parent_session_id, w.origin, 0 FROM sessions w
    WHERE w.id = (SELECT session_id FROM loops WHERE id = $loop_id)
    UNION ALL
    SELECT w.id, w.parent_session_id, w.origin, up.depth + 1 FROM sessions w JOIN up ON w.id = up.parent_session_id
),
owner AS (
    SELECT l.id AS loop_id, l.max_turns, up.id AS session_id FROM up
    JOIN loops l ON l.session_id = up.id
    WHERE l.id <= $loop_id AND up.origin != '_plurnk'
    ORDER BY up.depth DESC, l.id DESC LIMIT 1
),
tree(id) AS (
    SELECT session_id FROM owner
    UNION ALL
    SELECT w.id FROM sessions w JOIN tree ON w.parent_session_id = tree.id
)
SELECT
    (SELECT loop_id FROM owner) AS root_loop_id,
    (SELECT max_turns FROM owner) AS max_turns,
    (SELECT COUNT(*) FROM inference_calls ic
        JOIN turns t ON t.id = ic.turn_id
        JOIN loops l ON l.id = t.loop_id
        WHERE l.id = (SELECT loop_id FROM owner)
           OR (l.session_id IN (SELECT id FROM tree)
               AND l.session_id != (SELECT session_id FROM owner)
               AND l.id > (SELECT loop_id FROM owner))
    ) AS count;

-- PREP: lifecycle_wait_graph_sessions
-- {§loop-completion}: unresolved sessions in the workspace and whether each holds an independent
-- progress source assuming $loop_id parks at 202 (another 100/102 loop, open stream, undecided
-- proposal, unpublished waking arrival, or unobserved completion).
SELECT w.id,
       w.name,
       CASE
           WHEN EXISTS (
               SELECT 1 FROM loops l
               WHERE l.session_id = w.id AND l.id != $loop_id AND l.status IN (100, 102)
           )
           OR EXISTS (
               SELECT 1 FROM subscriptions s
               WHERE s.session_id = w.id AND s.closed_at IS NULL AND s.detached = 0
           )
           OR EXISTS (
               SELECT 1 FROM log_entry_rows le
               JOIN loops l ON l.id = le.loop_id
               WHERE le.session_id = w.id
                 AND l.status IN (100, 102, 202)
                 AND le.state = 'proposed'
                 AND NOT EXISTS (SELECT 1 FROM proposal_decisions pd WHERE pd.log_entry_id = le.id)
           )
           OR EXISTS (
               SELECT 1 FROM loop_messages m
               JOIN loops l ON l.id = m.loop_id
               WHERE l.session_id = w.id
                 AND l.status IN (100, 102, 202)
                 AND m.log_entry_id IS NULL
                 AND COALESCE(json_extract(m.evidence, '$.wake'), 1) != 0
           )
           OR EXISTS (
               SELECT 1 FROM unobserved_session_completions u WHERE u.session_id = w.id
           )
           THEN 1
           ELSE 0
       END AS can_progress
FROM sessions w
WHERE w.workspace_id = (SELECT workspace_id FROM sessions WHERE id = $session_id)
  AND EXISTS (SELECT 1 FROM loops l WHERE l.session_id = w.id AND l.status IN (100, 102, 202));

-- PREP: lifecycle_wait_graph_edges
-- {§loop-completion}: directed wait-for edges (from_id -> to_id) among unresolved workspace sessions:
-- supervision (parent -> live child) union unanswered obligating messages (sender -> live recipient).
SELECT DISTINCT w.id AS from_id, c.id AS to_id
FROM sessions w
JOIN sessions c ON c.parent_session_id = w.id
JOIN loops l ON l.session_id = c.id AND l.status IN (100, 102, 202)
WHERE w.workspace_id = (SELECT workspace_id FROM sessions WHERE id = $session_id)
UNION
SELECT DISTINCT s.sender_session_id AS from_id, m.session_id AS to_id
FROM message_sources m
JOIN message_senders s ON s.message_id = m.id
JOIN loops l ON l.id = m.loop_id AND l.status IN (100, 102, 202)
WHERE m.workspace_id = (SELECT workspace_id FROM sessions WHERE id = $session_id)
  AND s.sender_session_id != m.session_id
  AND NOT EXISTS (SELECT 1 FROM message_completions c WHERE c.message_id = m.id);
