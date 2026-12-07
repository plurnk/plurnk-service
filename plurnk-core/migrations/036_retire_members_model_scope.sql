-- MIGRATE: 36 retire members model scope config rows
-- Released in 12.0.0 and frozen ({§db-migrations}).
-- {§db-migrations} {§operator-config-workspace-settings}
CREATE TEMP TABLE IF NOT EXISTS _support_floor_probe (id INTEGER);
CREATE TEMP TRIGGER _support_floor_guard BEFORE INSERT ON _support_floor_probe
WHEN EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'workspaces')
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'workspaces_project_root')
BEGIN
    SELECT RAISE(ABORT, 'database schema (version ' || (SELECT user_version FROM pragma_user_version) || ') precedes the 8.0.0 support floor (schema version 25); point PLURNK_SERVICE_DB_PATH at a new file or move the database and its -wal and -shm sidecars aside once every daemon holding it has stopped ({§db-migrations})');
END;
INSERT INTO _support_floor_probe (id) VALUES (1);
DROP TABLE _support_floor_probe;

DELETE FROM service_config WHERE key = 'PLURNK_SERVICE_MEMBERS_MODEL_SCOPE';
DELETE FROM workspace_config WHERE key = 'PLURNK_SERVICE_MEMBERS_MODEL_SCOPE';
