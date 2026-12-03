-- PREP: test_passive_ambient_events_by_workspace
SELECT id, recipient_session_id, source, scheme, pathname, fragment, rx, attrs
  FROM ambient_events
 WHERE workspace_id = :workspace_id
 ORDER BY id ASC;

-- PREP: test_passive_channel_segments
SELECT seq, start_line AS first_line, lines, bytes AS byte_length, content
  FROM entry_channel_segments
 WHERE entry_id = :entry_id
   AND name = :name
 ORDER BY seq ASC;
