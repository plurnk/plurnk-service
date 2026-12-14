-- MIGRATE: 41 session capability scope envelope
-- Released in 13.0.0 and frozen ({§db-migrations}).
-- {§db-migrations} {§session-capability-scope} (#1726)
CREATE TEMP TABLE IF NOT EXISTS _support_floor_probe (id INTEGER);
CREATE TEMP TRIGGER _support_floor_guard BEFORE INSERT ON _support_floor_probe
WHEN EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'workspaces')
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'workspaces_project_root')
BEGIN
    SELECT RAISE(ABORT, 'database schema (version ' || (SELECT user_version FROM pragma_user_version) || ') precedes the 8.0.0 support floor (schema version 25); point PLURNK_SERVICE_DB_PATH at a new file or move the database and its -wal and -shm sidecars aside once every daemon holding it has stopped ({§db-migrations})');
END;
INSERT INTO _support_floor_probe (id) VALUES (1);
DROP TABLE _support_floor_probe;

-- Workspace-local capability ceiling (`NULL` = unattenuated full workspace authority;
-- canonical JSON string array = attenuated capability scope tokens).
ALTER TABLE sessions ADD COLUMN capability_scope TEXT
    CHECK (capability_scope IS NULL OR (json_valid(capability_scope) AND json_type(capability_scope) = 'array'));

CREATE TRIGGER sessions_capability_scope_immutable
BEFORE UPDATE OF capability_scope ON sessions
WHEN OLD.capability_scope IS NOT NEW.capability_scope
BEGIN
    SELECT RAISE(ABORT, 'session capability_scope is immutable');
END;

DROP VIEW IF EXISTS session_reference_allocations;
CREATE VIEW session_reference_allocations AS
SELECT r.namespace, r.reference, s.name AS workspace_name, w.name AS session_name, w.capability_scope AS capability_scope
FROM session_references r JOIN sessions w ON w.id = r.session_id
JOIN workspaces s ON s.id = w.workspace_id;
