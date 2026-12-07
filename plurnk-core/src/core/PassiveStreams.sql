-- Passive streams ({§stream}, {§env-delta}): durable producer-owned stream entries, dynamic scheme
-- discovery, and coalesced ambient delta publication.

-- PREP: passive_stream_list_schemes
SELECT DISTINCT e.scheme
FROM entries e
JOIN entry_channel_rows ec ON ec.entry_id = e.id
WHERE e.workspace_id = $workspace_id
  AND ec.segmented = 1
  AND e.scheme != 'exec'
ORDER BY e.scheme ASC;

-- PREP: passive_stream_scheme_describe
SELECT e.pathname, e.default_channel, ec.name AS channel, ec.mimetype, ec.state
FROM entries e
JOIN entry_channel_rows ec ON ec.entry_id = e.id
WHERE e.workspace_id = $workspace_id
  AND e.scheme = $scheme
  AND e.authority = $authority
  AND ($pathname IS NULL OR e.pathname = $pathname);

-- PREP: passive_stream_upsert_entry
INSERT INTO entries (id, workspace_id, scheme, authority, pathname, default_channel, output)
VALUES (
    COALESCE(
        (SELECT id FROM entries WHERE workspace_id = $workspace_id AND scheme = $scheme AND authority = $authority AND pathname = $pathname),
        MAX(COALESCE((SELECT MAX(id) FROM entries), 0), COALESCE((SELECT seq FROM entity_sequences WHERE name = 'entries'), 0)) + 1
    ),
    $workspace_id, $scheme, $authority, $pathname, $default_channel, 0
)
ON CONFLICT (workspace_id, scheme, authority, pathname) DO UPDATE SET
    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
RETURNING id, default_channel;

-- PREP: passive_stream_ensure_channel
INSERT INTO entry_channel_rows (
    entry_id, name, content_id, segmented, first_line, lines, retained_bytes, mimetype, weight, state
)
VALUES ($entry_id, $channel, NULL, 1, 1, 0, 0, $mimetype, 0, 'passive')
ON CONFLICT (entry_id, name) DO NOTHING
RETURNING name;

-- PREP: passive_stream_find_unobserved_ambient
SELECT id, rx
FROM ambient_events
WHERE workspace_id = $workspace_id
  AND id > COALESCE((
      SELECT MAX(s.ambient_event_cursor)
      FROM sessions s
      WHERE s.workspace_id = $workspace_id
        AND s.origin = 'model'
        AND ($recipient_session_id IS NULL OR s.id = $recipient_session_id)
  ), 0)
  AND kind = 'activity'
  AND source_record_id = $entry_id
  AND COALESCE(fragment, '') = COALESCE($fragment, '')
  AND COALESCE(recipient_session_id, 0) = COALESCE($recipient_session_id, 0)
  AND workspace_broadcast = $workspace_broadcast
  AND json_extract(attrs, '$.kind') = 'passive_stream'
ORDER BY id DESC
LIMIT 1;

-- PREP: passive_stream_update_ambient
UPDATE ambient_events
SET at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
    rx = $rx
WHERE id = $id;

-- PREP: passive_stream_insert_ambient
INSERT INTO ambient_events (
    id, workspace_id, producer_session_id, recipient_session_id, workspace_broadcast,
    kind, source_record_id, source,
    op, scheme, hostname, pathname, fragment,
    tx, mimetype_tx, rx, mimetype_rx, status_rx, state, attrs
) VALUES (
    MAX(COALESCE((SELECT MAX(id) FROM ambient_events), 0), COALESCE((SELECT seq FROM entity_sequences WHERE name = 'ambient_events'), 0)) + 1,
    $workspace_id, $producer_session_id, $recipient_session_id, $workspace_broadcast,
    'activity', $entry_id, $source,
    'edit', $scheme, $hostname, $pathname, $fragment,
    '', 'text/plain', $rx, 'application/json', 200, 'resolved', '{"kind":"passive_stream"}'
);
