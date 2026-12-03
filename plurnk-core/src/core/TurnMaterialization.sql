-- TurnMaterialization: the harness rows a turn opens with — stream deltas the session observes.

-- INIT: unobserved_session_completions
-- {§session-wait-timing}: packet acknowledgement and program settlement share
-- the same durable publication boundary.
DROP VIEW IF EXISTS unobserved_session_completions;
CREATE VIEW unobserved_session_completions AS
SELECT s.session_id, 'stream' AS kind, s.close_status AS status
FROM subscriptions s
JOIN subscription_publications sp ON sp.subscription_id = s.id
WHERE s.closed_at IS NOT NULL AND sp.terminal_published = 0
UNION ALL
SELECT w.id, 'ambient', ae.status_rx
FROM ambient_events ae
JOIN sessions w ON w.id = ae.recipient_session_id
WHERE ae.kind IN ('loop_termination', 'reply')
  AND ae.id > w.ambient_event_cursor;

-- PREP: engine_session_stream_channels
-- {§exec-stream} — every not-yet-terminally-published stream channel the session
-- owns, with its durable per-subscription cursor. Log curation never rewinds it.
SELECT s.id AS subscription_id, s.entry_id AS entry_id, sp.id AS publication_id,
    sp.published_end, sp.terminal_published,
    e.scheme AS runtime, e.authority, e.pathname AS coord,
    ec.name AS channel, ec.segmented AS segmented, ec.first_line AS first_line, ec.lines AS lines, ec.retained_bytes AS retained_bytes,
    CASE WHEN ec.segmented = 1 THEN '' ELSE b.content END AS content,
    ec.mimetype AS mimetype,
    ec.state AS state, ec.producer_result AS producer_result,
    s.published_channel, e.default_channel
FROM subscriptions s
JOIN entries e ON e.id = s.entry_id
JOIN subscription_publications sp ON sp.subscription_id = s.id
JOIN entry_channel_rows ec ON ec.entry_id = s.entry_id AND ec.name = sp.channel
LEFT JOIN contents b ON b.id = ec.content_id
WHERE s.session_id = $session_id
  AND sp.terminal_published = 0
ORDER BY s.id, ec.name;

-- PREP: engine_mark_publication_terminal
-- {§exec-stream} — an empty sibling channel of a concluded stream lands no row of its own; its
-- publication is still marked terminal here so the stream's termination counts as delivered.
UPDATE subscription_publications
SET published_end = $published_end,
    terminal_published = 1
WHERE id = $publication_id
  AND terminal_published = 0;

-- PREP: engine_insert_stream_delta
-- {§exec-stream} / {§env-delta} — materialize a channel's next publishable content as a
-- foisted read row (the model reads the stream it never typed). origin=_plurnk; fragment is
-- the channel; subscription_publication_id retains the invocation relationship;
-- attrs.streamEnd is the next turn's cursor; rx.terminal owns the observation's liveness. Only terminal observations
-- materialize here, initially visible; active progress stays in the Open Work streams list. {§exec-stream}
INSERT INTO log_entries (
    session_id, loop_id, turn_id, sequence, origin, model_call_id,
    subscription_publication_id,
    op, scheme, hostname, port, pathname, fragment, tx, mimetype_tx, rx, mimetype_rx, status_rx, weight, attrs, initial_folded
) VALUES (
    $session_id, $loop_id, $turn_id, $sequence, '_plurnk', NULL,
    $subscription_publication_id,
    'read', $scheme, $hostname, $port, $pathname, $fragment, '', 'text/plain', $rx, 'application/json', $status, $weight, $attrs, $folded
)
RETURNING (SELECT id FROM log_entry_rows WHERE turn_id = log_entries.turn_id AND sequence = log_entries.sequence) AS id;
