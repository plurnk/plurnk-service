-- MIGRATE: 32 fork donor and cursor
-- Released in 11.0.0 and frozen ({§db-migrations}).
-- {§db-migrations} {§machine-processes} {§session-scheme}
-- Decouple fork history donor (`fork_source_session_id`) from supervision lineage (`parent_session_id`),
-- and record point-in-time fork cuts (`fork_through_log_entry_id`).
CREATE TEMP TABLE IF NOT EXISTS _support_floor_probe (id INTEGER);
CREATE TEMP TRIGGER _support_floor_guard BEFORE INSERT ON _support_floor_probe
WHEN EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'workspaces')
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'workspaces_project_root')
BEGIN
    SELECT RAISE(ABORT, 'database schema (version ' || (SELECT user_version FROM pragma_user_version) || ') precedes the 8.0.0 support floor (schema version 25); point PLURNK_SERVICE_DB_PATH at a new file or move the database and its -wal and -shm sidecars aside once every daemon holding it has stopped ({§db-migrations})');
END;
INSERT INTO _support_floor_probe (id) VALUES (1);
DROP TABLE _support_floor_probe;

ALTER TABLE sessions ADD COLUMN fork_source_session_id INTEGER REFERENCES sessions(id) ON DELETE SET NULL;
ALTER TABLE sessions ADD COLUMN fork_through_log_entry_id INTEGER CHECK (fork_through_log_entry_id IS NULL OR fork_through_log_entry_id >= 0);

CREATE INDEX sessions_fork_source_session_id ON sessions (fork_source_session_id) WHERE fork_source_session_id IS NOT NULL;

CREATE TRIGGER sessions_fork_source_insert
BEFORE INSERT ON sessions
WHEN (
    NEW.fork_source_session_id IS NOT NULL
    AND (
        NEW.fork_event_boundary IS NULL
        OR NOT EXISTS (
            SELECT 1 FROM sessions
            WHERE id = NEW.fork_source_session_id
              AND workspace_id = NEW.workspace_id
              AND origin = 'model'
        )
    )
)
OR (
    NEW.fork_through_log_entry_id IS NOT NULL
    AND NEW.fork_event_boundary IS NULL
)
BEGIN
    SELECT RAISE(ABORT, 'fork source must be a model session in the same workspace and fork cut requires a fork session');
END;

CREATE TRIGGER sessions_fork_source_immutable
BEFORE UPDATE OF fork_source_session_id ON sessions
WHEN NEW.fork_source_session_id IS NOT OLD.fork_source_session_id
  AND NOT (
      NEW.fork_source_session_id IS NULL
      AND OLD.fork_source_session_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM sessions WHERE id = OLD.fork_source_session_id)
  )
BEGIN
    SELECT RAISE(ABORT, 'sessions.fork_source_session_id is immutable');
END;

CREATE TRIGGER sessions_fork_through_immutable
BEFORE UPDATE OF fork_through_log_entry_id ON sessions
WHEN NEW.fork_through_log_entry_id IS NOT OLD.fork_through_log_entry_id
BEGIN
    SELECT RAISE(ABORT, 'sessions.fork_through_log_entry_id is immutable');
END;
