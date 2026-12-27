-- Durable pending client interactions. {§proposal-projection}

-- PREP: client_interaction_loop_open_messages
SELECT s.source, s.evidence
FROM unanswered_messages s
WHERE s.workspace_id = $workspace_id
  AND s.session_id = $session_id
  AND s.loop_id = $loop_id
ORDER BY s.ordinal ASC;

-- PREP: client_interaction_insert
-- Insert only when all supplied coordinates describe one existing operation.
INSERT INTO client_interactions (session_id, loop_id, turn_id, recipient, request, target_actor)
SELECT $session_id, $loop_id, $turn_id, $recipient, $request, $target_actor
WHERE EXISTS (
    SELECT 1
    FROM turns t
    JOIN loops l ON l.id = t.loop_id
    JOIN sessions w ON w.id = l.session_id
    WHERE t.id = $turn_id
      AND l.id = $loop_id
      AND l.session_id = $session_id
      AND w.workspace_id = $workspace_id
)
RETURNING id,
    CASE
        WHEN (SELECT COUNT(*) FROM unanswered_messages um WHERE um.loop_id = $loop_id) = 1
        THEN (SELECT COALESCE(um.address, um.source) FROM unanswered_messages um WHERE um.loop_id = $loop_id ORDER BY um.ordinal ASC LIMIT 1)
        WHEN (SELECT COUNT(*) FROM unanswered_messages um WHERE um.loop_id = $loop_id) = 0
         AND (SELECT COUNT(*) FROM loop_messages lm WHERE lm.loop_id = $loop_id) <= 1
        THEN COALESCE((SELECT lm.address FROM loop_messages lm WHERE lm.loop_id = $loop_id AND lm.ordinal = 1), (SELECT prompt_source FROM loops WHERE id = $loop_id))
    END AS promptSource,
    (SELECT name FROM sessions WHERE id = $session_id) AS sessionName;

-- PREP: client_interaction_list
SELECT i.id AS interactionId,
       w.workspace_id AS workspaceId,
       i.session_id AS sessionId,
       w.name AS sessionName,
       i.loop_id AS loopId,
       i.turn_id AS turnId,
       CASE
           WHEN (SELECT COUNT(*) FROM unanswered_messages um WHERE um.loop_id = i.loop_id) = 1
           THEN (SELECT COALESCE(um.address, um.source) FROM unanswered_messages um WHERE um.loop_id = i.loop_id ORDER BY um.ordinal ASC LIMIT 1)
           WHEN (SELECT COUNT(*) FROM unanswered_messages um WHERE um.loop_id = i.loop_id) = 0
            AND (SELECT COUNT(*) FROM loop_messages lm WHERE lm.loop_id = i.loop_id) <= 1
           THEN COALESCE((SELECT lm.address FROM loop_messages lm WHERE lm.loop_id = i.loop_id AND lm.ordinal = 1), l.prompt_source)
       END AS promptSource,
       i.recipient,
       i.request,
       i.target_actor AS targetActor
FROM client_interactions i
JOIN sessions w ON w.id = i.session_id
JOIN loops l ON l.id = i.loop_id
WHERE w.workspace_id = $workspace_id
ORDER BY i.id;

-- PREP: client_interaction_recipient
SELECT i.recipient, w.workspace_id AS workspaceId
FROM client_interactions i JOIN sessions w ON w.id = i.session_id
WHERE i.id = $interaction_id;

-- PREP: client_interaction_delete
DELETE FROM client_interactions
WHERE id = $interaction_id
RETURNING id;

-- PREP: client_interaction_list_rehydratable
-- {§question-tool} {§session-causal-admission} — surviving `question` interactions on parked (`202`)
-- loops paired 1-to-1 with their open `exec:///plurnk/<id>` output stream subscription.
SELECT i.id AS interactionId,
       w.workspace_id AS workspaceId,
       i.session_id AS sessionId,
       w.name AS sessionName,
       i.loop_id AS loopId,
       i.turn_id AS turnId,
       CASE
           WHEN (SELECT COUNT(*) FROM unanswered_messages um WHERE um.loop_id = i.loop_id) = 1
           THEN (SELECT COALESCE(um.address, um.source) FROM unanswered_messages um WHERE um.loop_id = i.loop_id ORDER BY um.ordinal ASC LIMIT 1)
           WHEN (SELECT COUNT(*) FROM unanswered_messages um WHERE um.loop_id = i.loop_id) = 0
            AND (SELECT COUNT(*) FROM loop_messages lm WHERE lm.loop_id = i.loop_id) <= 1
           THEN COALESCE((SELECT lm.address FROM loop_messages lm WHERE lm.loop_id = i.loop_id AND lm.ordinal = 1), l.prompt_source)
       END AS promptSource,
       i.recipient,
       i.request,
       i.target_actor AS targetActor,
       e.id AS entryId,
       e.pathname AS pathname,
       sub.id AS subscriptionId,
       sub.source AS source
FROM client_interactions i
JOIN sessions w ON w.id = i.session_id
JOIN loops l ON l.id = i.loop_id
JOIN entries e ON e.workspace_id = w.workspace_id
  AND e.scheme = 'exec'
  AND e.output = 1
  AND json_extract(e.attributes, '$.interactionId') = i.id
JOIN subscriptions sub ON sub.entry_id = e.id
  AND sub.session_id = i.session_id
  AND sub.closed_at IS NULL
WHERE l.status = 202
  AND json_extract(i.request, '$.toolName') = 'question'
ORDER BY i.id;
