-- Schema-DDL test PREPs for workspaces.test.ts. All test_workspaces_* are
-- exclusively for testing constraints on the workspaces table.

-- PREP: test_workspaces_table_sql
SELECT sql FROM sqlite_master WHERE name = 'workspaces';

-- PREP: test_workspaces_insert_name_only
INSERT INTO workspaces (id, name)
VALUES (
    MAX(COALESCE((SELECT MAX(id) FROM workspaces), 0), COALESCE((SELECT seq FROM entity_sequences WHERE name = 'workspaces'), 0)) + 1,
    $name
);

-- PREP: test_workspaces_index_exists
SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'workspaces_created_at';

-- PREP: test_workspaces_list_ordered
SELECT id, name FROM workspaces ORDER BY id;

-- EXEC: test_workspaces_insert_no_name
-- Used to verify NOT NULL on name; this raw INSERT omits the column.
INSERT INTO workspaces DEFAULT VALUES;
