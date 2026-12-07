-- Channel-write SQL for streaming schemes. SPEC {§channels} + {§subscriptions} + {§notifications}.

-- Writes go through the entry_channels view ({§content-store}); SQLite counts no changes for a
-- view, so a write that must know whether its channel exists returns the channel's name.

-- PREP: channel_meta
SELECT e.workspace_id, e.scheme, e.authority, e.pathname, ec.state, ec.mimetype,
       CASE WHEN ec.segmented = 1
            THEN COALESCE((SELECT SUM(length(seg.content)) FROM entry_channel_segments seg WHERE seg.entry_id = ec.entry_id AND seg.name = ec.name), 0)
            ELSE length(b.content)
       END AS contentLength
FROM entry_channel_rows ec
JOIN entries e ON e.id = ec.entry_id
LEFT JOIN contents b ON b.id = ec.content_id
WHERE ec.entry_id = $entry_id AND ec.name = $channel;

-- PREP: channel_segment_state
SELECT segmented, first_line, lines, retained_bytes, weight, state, mimetype
FROM entry_channel_rows
WHERE entry_id = $entry_id AND name = $channel;

-- PREP: channel_tail_segment
SELECT seq, start_line, lines, bytes, content
FROM entry_channel_segments
WHERE entry_id = $entry_id AND name = $channel
ORDER BY seq DESC
LIMIT 1;

-- PREP: channel_head_segments
SELECT seq, start_line, lines, bytes, content
FROM entry_channel_segments
WHERE entry_id = $entry_id AND name = $channel AND seq < $max_seq
ORDER BY seq ASC;

-- PREP: channel_update_segment
UPDATE entry_channel_segments
SET lines = $lines, bytes = $bytes, content = $content
WHERE entry_id = $entry_id AND name = $channel AND seq = $seq;

-- PREP: channel_insert_segment
INSERT INTO entry_channel_segments (entry_id, name, seq, start_line, lines, bytes, content)
VALUES ($entry_id, $channel, $seq, $start_line, $lines, $bytes, $content);

-- PREP: channel_delete_segments_through
DELETE FROM entry_channel_segments
WHERE entry_id = $entry_id AND name = $channel AND seq <= $cutoff_seq;

-- PREP: channel_clear_segments
DELETE FROM entry_channel_segments
WHERE entry_id = $entry_id AND name = $channel;

-- PREP: channel_update_segmented_totals
UPDATE entry_channel_rows
SET content_id = NULL,
    segmented = 1,
    first_line = $first_line,
    lines = $lines,
    retained_bytes = $retained_bytes,
    weight = $weight,
    deep_hash = NULL,
    producer_result = NULL
WHERE entry_id = $entry_id AND name = $channel
RETURNING name;

-- PREP: channel_read_segments_range
SELECT seq, start_line, lines, bytes, content
FROM entry_channel_segments INDEXED BY entry_channel_segments_lines
WHERE entry_id = $entry_id
  AND name = $channel
  AND start_line >= COALESCE((
      SELECT MAX(s2.start_line)
      FROM entry_channel_segments s2
      WHERE s2.entry_id = $entry_id
        AND s2.name = $channel
        AND s2.start_line <= $first_line
  ), 1)
  AND start_line <= $last_line
ORDER BY start_line ASC, seq ASC;

-- PREP: channel_list_segments
SELECT seq, start_line, lines, bytes, content
FROM entry_channel_segments
WHERE entry_id = $entry_id AND name = $channel
ORDER BY seq ASC;

-- PREP: append_to_channel
UPDATE entry_channels
SET content = content || $chunk,
    weight = content_weight(content || $chunk),
    content_hash = NULL,
    producer_result = NULL
WHERE entry_id = $entry_id AND name = $channel
RETURNING name;

-- PREP: set_channel_state
UPDATE entry_channels
SET state = $state
WHERE entry_id = $entry_id AND name = $channel
RETURNING name;

-- PREP: set_channel_mimetype
-- A dynamic scheme may supply the body's per-call type. Conditional so
-- labelling every chunk is a steady-state no-op. {§channels}
UPDATE entry_channels
SET mimetype = $mimetype
WHERE entry_id = $entry_id AND name = $channel AND mimetype != $mimetype;

-- PREP: replace_channel_content
-- Full content swap for one channel (ChannelCaps.replace). The caller binds
-- the same curation weight append_to_channel computes inside its atomic update.
UPDATE entry_channels
SET content = $content, weight = $weight, content_hash = NULL, producer_result = NULL
WHERE entry_id = $entry_id AND name = $channel
RETURNING name;

-- PREP: open_subscription
INSERT INTO subscriptions (id, session_id, entry_id, scheme, handle, published_channel, source)
VALUES (
    MAX(COALESCE((SELECT MAX(id) FROM subscriptions), 0), COALESCE((SELECT seq FROM entity_sequences WHERE name = 'subscriptions'), 0)) + 1,
    $session_id, $entry_id, $scheme, $handle, $published_channel, $source
)
RETURNING id;

-- PREP: close_subscription
UPDATE subscriptions
SET closed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  , close_status = $status
  , close_result = $result
  , channel_results = $channel_results
WHERE id = $subscription_id AND closed_at IS NULL;

-- PREP: subscription_published_channel_meta
SELECT e.id AS entryId, s.session_id AS sessionId, e.workspace_id, e.scheme, e.authority, e.pathname,
       ec.name AS channel, ec.state, ec.mimetype,
       CASE WHEN ec.segmented = 1
            THEN COALESCE((SELECT SUM(length(seg.content)) FROM entry_channel_segments seg WHERE seg.entry_id = ec.entry_id AND seg.name = ec.name), 0)
            ELSE length(b.content)
       END AS contentLength
FROM subscriptions s
JOIN subscription_publications sp ON sp.subscription_id = s.id
JOIN entries e ON e.id = s.entry_id
JOIN entry_channel_rows ec ON ec.entry_id = e.id AND ec.name = sp.channel
LEFT JOIN contents b ON b.id = ec.content_id
WHERE s.id = $subscription_id;

-- PREP: find_active_subscription
SELECT id, scheme, handle
FROM subscriptions
WHERE entry_id = $entry_id AND closed_at IS NULL;

-- PREP: find_open_subscriptions_for_session
-- The session's still-open subscriptions — the registry-routed reap ({§session-causal-admission}):
-- loop.cancel / kill / shutdown iterate these and abort each via the owning scheme, so a
-- backgrounded exec is reaped independent of any in-process AbortSignal-listener timing.
SELECT id, scheme
FROM subscriptions
WHERE session_id = $session_id AND closed_at IS NULL;

-- PREP: session_open_streams
-- {§methods} The session's open subscriptions in opening order, one row per channel of each one's entry,
-- written or not (none for an entry without channels): its address and its source.
-- An outer join cannot flatten the entry_channels view, so this one reads its table ({§content-store}).
SELECT s.id, s.entry_id, s.session_id, e.scheme, e.authority, e.pathname, s.source, s.opened_at,
       ec.name AS channel, ec.state, ec.mimetype
FROM subscriptions s
JOIN entries e ON e.id = s.entry_id
LEFT JOIN entry_channel_rows ec ON ec.entry_id = s.entry_id
WHERE s.session_id = $session_id AND s.closed_at IS NULL
ORDER BY s.id, ec.name;

-- PREP: find_open_subscriptions_announced_in_loop
-- {§connection-lifecycle} A client operation's executions that still run: the runtime session's open
-- subscriptions beside each stream address its loop's rows announced. The caller keeps the pairs whose entry
-- renders to that address; cancelling the operation reaps exactly those.
SELECT s.id, e.scheme, e.authority, e.pathname, json_extract(le.attrs, '$.stream') AS stream
FROM log_entries le
JOIN sessions w ON w.id = le.session_id AND w.workspace_id = $workspace_id AND w.origin = '_plurnk'
JOIN subscriptions s ON s.session_id = le.session_id AND s.closed_at IS NULL
JOIN entries e ON e.id = s.entry_id
WHERE le.loop_id = $loop_id AND json_extract(le.attrs, '$.stream') IS NOT NULL;

-- PREP: find_exec_close_status
-- Terminal outcome of a finished exec stream, addressed by its coordinate
-- pathname — the kill-on-a-non-running-exec lookup. 499 (aborted) = killed
-- earlier; any other terminal status = exited naturally; no row = unknown exec.
SELECT s.close_status
FROM entries e
JOIN subscriptions s ON s.entry_id = e.id
WHERE e.workspace_id = $workspace_id
  AND e.scheme = $scheme AND e.authority = $authority AND e.pathname = $pathname
  AND s.closed_at IS NOT NULL
ORDER BY s.closed_at DESC
LIMIT 1;

-- PREP: find_exec_runtimes_at_pathname
-- The execution addresses holding one 8-hex stream id across any runtime: what a kill or input of
-- the same id under another runtime names ({§exec-target-routing}).
SELECT DISTINCT e.pathname
FROM entries e
JOIN subscriptions s ON s.entry_id = e.id
WHERE e.workspace_id = $workspace_id
  AND e.scheme = 'exec' AND e.authority = $authority
  AND substr(e.pathname, -9) = '/' || $stream_id
  AND instr(substr(e.pathname, 2), '/') = length(e.pathname) - 9
ORDER BY e.pathname;

-- INIT: subscriptions_wake_revision
DROP TRIGGER IF EXISTS subscriptions_wake_revision;
CREATE TRIGGER subscriptions_wake_revision
AFTER UPDATE OF closed_at ON subscriptions
WHEN OLD.closed_at IS NULL AND NEW.closed_at IS NOT NULL
BEGIN
    UPDATE sessions SET wake_revision = wake_revision + 1 WHERE id = NEW.session_id;
END;

-- INIT: subscriptions_output_clock
-- {§child-orientation}: silence starts at opening, including streams with no output yet.
DROP TRIGGER IF EXISTS subscriptions_output_clock;
CREATE TRIGGER subscriptions_output_clock
AFTER INSERT ON subscriptions
BEGIN
    UPDATE subscriptions SET output_changed_at = NEW.opened_at WHERE id = NEW.id;
END;

-- INIT: subscriptions_output_changed
-- Content and its clock commit together. State/metadata writes and identical
-- content do not count; publication chooses which channels the session observes.
DROP TRIGGER IF EXISTS subscriptions_output_changed;
CREATE TRIGGER subscriptions_output_changed
INSTEAD OF UPDATE OF content ON entry_channels
WHEN NEW.content IS NOT OLD.content
BEGIN
    UPDATE subscriptions
    SET output_changed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    WHERE entry_id = NEW.entry_id AND closed_at IS NULL
      AND EXISTS (
          SELECT 1 FROM subscription_publications sp
          WHERE sp.subscription_id = subscriptions.id AND sp.channel = NEW.name
      );
END;

-- INIT: subscriptions_segment_inserted
DROP TRIGGER IF EXISTS subscriptions_segment_inserted;
CREATE TRIGGER subscriptions_segment_inserted
AFTER INSERT ON entry_channel_segments
BEGIN
    UPDATE subscriptions
    SET output_changed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    WHERE entry_id = NEW.entry_id AND closed_at IS NULL
      AND EXISTS (
          SELECT 1 FROM subscription_publications sp
          WHERE sp.subscription_id = subscriptions.id AND sp.channel = NEW.name
      );
END;

-- INIT: subscriptions_segment_updated
DROP TRIGGER IF EXISTS subscriptions_segment_updated;
CREATE TRIGGER subscriptions_segment_updated
AFTER UPDATE OF content ON entry_channel_segments
WHEN NEW.content IS NOT OLD.content
BEGIN
    UPDATE subscriptions
    SET output_changed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    WHERE entry_id = NEW.entry_id AND closed_at IS NULL
      AND EXISTS (
          SELECT 1 FROM subscription_publications sp
          WHERE sp.subscription_id = subscriptions.id AND sp.channel = NEW.name
      );
END;

-- INIT: subscriptions_segment_cleared
DROP TRIGGER IF EXISTS subscriptions_segment_cleared;
CREATE TRIGGER subscriptions_segment_cleared
AFTER UPDATE OF retained_bytes ON entry_channel_rows
WHEN NEW.segmented = 1 AND OLD.retained_bytes > 0 AND NEW.retained_bytes = 0
BEGIN
    UPDATE subscriptions
    SET output_changed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    WHERE entry_id = NEW.entry_id AND closed_at IS NULL
      AND EXISTS (
          SELECT 1 FROM subscription_publications sp
          WHERE sp.subscription_id = subscriptions.id AND sp.channel = NEW.name
      );
END;

-- INIT: subscriptions_settle_channels
-- Subscription settlement is the single atomic transition that closes the
-- lifecycle and installs current terminal producer evidence on every channel.
-- Overrides are exact; all other channels inherit the universal result.
DROP TRIGGER IF EXISTS subscriptions_settle_channels;
CREATE TRIGGER subscriptions_settle_channels
AFTER UPDATE OF closed_at, close_status, close_result, channel_results ON subscriptions
WHEN OLD.closed_at IS NULL AND NEW.closed_at IS NOT NULL
BEGIN
    UPDATE entry_channels
    SET producer_result = COALESCE(
            (
                SELECT json(channel_result.value)
                FROM json_each(NEW.channel_results) AS channel_result
                WHERE channel_result.key = entry_channels.name
            ),
            NEW.close_result
        ),
        state = CASE WHEN json_extract(
            COALESCE(
                (
                    SELECT json(channel_result.value)
                    FROM json_each(NEW.channel_results) AS channel_result
                    WHERE channel_result.key = entry_channels.name
                ),
                NEW.close_result
            ),
            '$.status'
        ) >= 400 THEN 'errored' ELSE 'closed' END
    WHERE entry_id = NEW.entry_id;
END;

-- INIT: subscriptions_seed_publications
DROP TRIGGER IF EXISTS subscriptions_seed_publications;
CREATE TRIGGER subscriptions_seed_publications
AFTER INSERT ON subscriptions
BEGIN
    INSERT INTO subscription_publications (id, subscription_id, channel)
    SELECT MAX(COALESCE((SELECT MAX(id) FROM subscription_publications), 0), COALESCE((SELECT seq FROM entity_sequences WHERE name = 'subscription_publications'), 0)) + ROW_NUMBER() OVER (ORDER BY ec.name),
           NEW.id, ec.name
    FROM entry_channels ec
    WHERE ec.entry_id = NEW.entry_id
      AND (NEW.published_channel IS NULL OR ec.name = NEW.published_channel);

    SELECT CASE WHEN NOT EXISTS (
        SELECT 1 FROM subscription_publications WHERE subscription_id = NEW.id
    ) THEN RAISE(ABORT, 'subscription has no publishable channel') END;
END;

-- INIT: entry_channel_rows_settle_publications
-- {§exec-stream}: a channel deleted before its terminal publication has nothing left
-- to publish; every publication of it settles, as an empty sibling's does.
DROP TRIGGER IF EXISTS entry_channel_rows_settle_publications;
CREATE TRIGGER entry_channel_rows_settle_publications
AFTER DELETE ON entry_channel_rows
BEGIN
    UPDATE subscription_publications
    SET terminal_published = 1
    WHERE terminal_published = 0
      AND channel = OLD.name
      AND subscription_id IN (SELECT id FROM subscriptions WHERE entry_id = OLD.entry_id);
END;

-- INIT: log_entries_advance_subscription_publication
-- The generated read and its cursor transition are one SQLite statement. A
-- later log kill removes evidence from active context without rewinding the
-- subscription/channel publication state. {§exec-stream} A fork's copy records
-- what its original published and advances nothing.
DROP TRIGGER IF EXISTS log_entries_advance_subscription_publication;
CREATE TRIGGER log_entries_advance_subscription_publication
AFTER INSERT ON log_entry_rows
WHEN NEW.subscription_publication_id IS NOT NULL AND NEW.inherited_history = 0
BEGIN
    SELECT CASE WHEN
        NEW.origin != '_plurnk'
        OR NEW.op != 'read'
        OR json_type(NEW.attrs, '$.streamEnd') IS NOT 'integer'
        OR json_extract(NEW.attrs, '$.streamEnd') < 0
        OR coalesce(json_type((SELECT content FROM contents WHERE id = NEW.rx_content_id), '$.terminal'), '') NOT IN ('true', 'false')
    THEN RAISE(ABORT, 'subscription publication requires one canonical stream observation') END;

    UPDATE subscription_publications
    SET published_end = json_extract(NEW.attrs, '$.streamEnd'),
        terminal_published = json_extract((SELECT content FROM contents WHERE id = NEW.rx_content_id), '$.terminal')
    WHERE id = NEW.subscription_publication_id
      AND terminal_published = 0
      AND (
          (json_extract((SELECT content FROM contents WHERE id = NEW.rx_content_id), '$.terminal') = 0
              AND json_extract(NEW.attrs, '$.streamEnd') > published_end)
          OR
          (json_extract((SELECT content FROM contents WHERE id = NEW.rx_content_id), '$.terminal') = 1
              AND json_extract(NEW.attrs, '$.streamEnd') >= published_end)
      );

    SELECT CASE WHEN changes() != 1
        THEN RAISE(ABORT, 'subscription publication transition is stale or already terminal')
    END;
END;
