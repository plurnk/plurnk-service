-- PREP: test_entries_table_sql
SELECT sql FROM sqlite_master WHERE name = $name;

-- PREP: test_entries_insert_workspace
INSERT INTO entries (id, workspace_id, scheme, pathname)
SELECT MAX(COALESCE((SELECT MAX(id) FROM entries), 0), COALESCE((SELECT seq FROM entity_sequences WHERE name = 'entries'), 0)) + 1,
       id, $scheme, $pathname
FROM workspaces
WHERE id = $workspace_id
RETURNING id;

-- PREP: test_entries_insert_workspace_coordinate
INSERT INTO entries (id, workspace_id, scheme, authority, pathname)
SELECT MAX(COALESCE((SELECT MAX(id) FROM entries), 0), COALESCE((SELECT seq FROM entity_sequences WHERE name = 'entries'), 0)) + 1,
       id, $scheme, $authority, $pathname
FROM workspaces
WHERE id = $workspace_id
RETURNING id;

-- PREP: test_entries_get_first_identity
SELECT e.workspace_id
FROM entries e LIMIT 1;

-- PREP: test_entries_insert_with_workspace_id_only
INSERT INTO entries (id, workspace_id, scheme, pathname)
VALUES (
    MAX(COALESCE((SELECT MAX(id) FROM entries), 0), COALESCE((SELECT seq FROM entity_sequences WHERE name = 'entries'), 0)) + 1,
    $workspace_id, 'x', $pathname
);

-- PREP: test_entries_insert_with_attributes
INSERT INTO entries (id, workspace_id, scheme, pathname, attributes)
VALUES (
    MAX(COALESCE((SELECT MAX(id) FROM entries), 0), COALESCE((SELECT seq FROM entity_sequences WHERE name = 'entries'), 0)) + 1,
    (SELECT id FROM workspaces ORDER BY id LIMIT 1), 'x', $pathname, $attributes
);

-- PREP: test_entries_count_all
SELECT COUNT(*) AS n FROM entries;

-- PREP: test_entries_get_scheme
SELECT scheme FROM entries LIMIT 1;

-- PREP: test_entries_get_authority
SELECT authority FROM entries LIMIT 1;

-- PREP: test_entries_get_attributes
SELECT attributes FROM entries LIMIT 1;

-- PREP: test_entries_get_pathname
SELECT pathname FROM entries LIMIT 1;

-- PREP: test_entries_partial_indexes
SELECT name, sql FROM sqlite_master WHERE type = 'index' AND name LIKE 'entries_%';

-- PREP: test_entry_channels_insert_default
INSERT INTO entry_channels (entry_id, name, content, mimetype) VALUES ($entry_id, $name, $content, $mimetype);

-- PREP: test_entry_channels_insert_with_state
INSERT INTO entry_channels (entry_id, name, content, mimetype, weight, state) VALUES ($entry_id, $name, $content, $mimetype, content_weight($content), $state);

-- PREP: test_entry_channels_insert_with_weight
INSERT INTO entry_channels (entry_id, name, content, mimetype, weight) VALUES ($entry_id, $name, $content, $mimetype, $weight);

-- PREP: test_entry_channels_insert_with_producer_result
INSERT INTO entry_channels (entry_id, name, content, mimetype, weight, producer_result)
VALUES ($entry_id, $name, $content, $mimetype, content_weight($content), $producer_result);

-- PREP: test_entry_channels_get_first
SELECT entry_id, name, content, mimetype, weight, state, producer_result FROM entry_channels WHERE entry_id = $entry_id LIMIT 1;

-- PREP: test_entry_channels_count_all
SELECT COUNT(*) AS n FROM entry_channels;

-- EXEC: test_entries_insert_no_workspace
INSERT INTO entries (scheme, pathname) VALUES ('x', '/x');



-- EXEC: test_entries_insert_empty_scheme
INSERT INTO entries (workspace_id, scheme, pathname) VALUES ((SELECT id FROM workspaces ORDER BY id LIMIT 1), '', '/x');

-- EXEC: test_entries_insert_no_pathname
INSERT INTO entries (workspace_id, scheme) VALUES ((SELECT id FROM workspaces ORDER BY id LIMIT 1), 'x');

-- EXEC: test_entries_insert_null_authority
INSERT INTO entries (workspace_id, scheme, authority, pathname)
VALUES ((SELECT id FROM workspaces ORDER BY id LIMIT 1), 'x', NULL, '/x');

-- PREP: test_entry_channels_insert_missing_name
INSERT INTO entry_channels (entry_id, content, mimetype) VALUES ($entry_id, '', 'text/plain');

-- PREP: test_entry_channels_insert_missing_content
INSERT INTO entry_channels (entry_id, name, mimetype) VALUES ($entry_id, 'body', 'text/plain');

-- PREP: test_entry_channels_insert_missing_mimetype
INSERT INTO entry_channels (entry_id, name, content) VALUES ($entry_id, 'body', '');

-- PREP: test_entry_channels_get_lines
SELECT lines FROM entry_channels WHERE entry_id = $entry_id AND name = $name;
