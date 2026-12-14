-- MIGRATE: 40 point-in-time session history rewind
-- Released in 13.0.0 and frozen ({§db-migrations}).
-- {§db-migrations} {§log-wire-format} {§acp-overview} (#1728)
CREATE TEMP TABLE IF NOT EXISTS _support_floor_probe (id INTEGER);
CREATE TEMP TRIGGER _support_floor_guard BEFORE INSERT ON _support_floor_probe
WHEN EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'workspaces')
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'workspaces_project_root')
BEGIN
    SELECT RAISE(ABORT, 'database schema (version ' || (SELECT user_version FROM pragma_user_version) || ') precedes the 8.0.0 support floor (schema version 25); point PLURNK_SERVICE_DB_PATH at a new file or move the database and its -wal and -shm sidecars aside once every daemon holding it has stopped ({§db-migrations})');
END;
INSERT INTO _support_floor_probe (id) VALUES (1);
DROP TABLE _support_floor_probe;

-- Guard column set inside a `session/rewind` transaction so post-cursor history rows and
-- post-cursor curation effects can be undone atomically without relaxing steady-state immutability.
ALTER TABLE sessions ADD COLUMN rewinding_through_log_entry_id INTEGER
    CHECK (rewinding_through_log_entry_id IS NULL OR rewinding_through_log_entry_id >= 0);

DROP TRIGGER IF EXISTS log_entry_rows_delete_with_owner_only;
CREATE TRIGGER log_entry_rows_delete_with_owner_only
BEFORE DELETE ON log_entry_rows
WHEN EXISTS (
    SELECT 1
    FROM turns
    JOIN loops ON loops.id = turns.loop_id
    JOIN sessions ON sessions.id = loops.session_id
    JOIN workspaces ON workspaces.id = sessions.workspace_id
    WHERE turns.id = OLD.turn_id
      AND (
          sessions.rewinding_through_log_entry_id IS NULL
          OR OLD.id <= sessions.rewinding_through_log_entry_id
      )
)
BEGIN
    SELECT RAISE(ABORT, 'log entries can only be removed with their containing history');
END;

DROP TRIGGER IF EXISTS loop_messages_delete_with_history_only;
CREATE TRIGGER loop_messages_delete_with_history_only
BEFORE DELETE ON loop_messages
WHEN EXISTS (
    SELECT 1
    FROM loops
    JOIN sessions ON sessions.id = loops.session_id
    WHERE loops.id = OLD.loop_id
      AND (
          sessions.rewinding_through_log_entry_id IS NULL
          OR (
              OLD.log_entry_id IS NOT NULL
              AND OLD.log_entry_id <= sessions.rewinding_through_log_entry_id
          )
      )
)
BEGIN
    SELECT RAISE(ABORT, 'accepted messages can only be removed with their containing history');
END;

DROP TRIGGER IF EXISTS message_completions_terminal_loop_retained;
CREATE TRIGGER message_completions_terminal_loop_retained
BEFORE DELETE ON message_completions
WHEN EXISTS (
    SELECT 1
    FROM loop_messages m
    JOIN loops l ON l.id = m.loop_id
    JOIN sessions w ON w.id = l.session_id
    JOIN workspaces ws ON ws.id = w.workspace_id
    WHERE m.id = OLD.message_id
      AND l.status IN (200, 413, 429, 499, 500, 504, 508)
      AND (
          w.rewinding_through_log_entry_id IS NULL
          OR (
              m.log_entry_id IS NOT NULL
              AND m.log_entry_id <= w.rewinding_through_log_entry_id
          )
      )
)
BEGIN
    SELECT RAISE(ABORT, 'settled message completions of a terminal loop can only be removed with their containing history');
END;

DROP TRIGGER IF EXISTS log_entry_projections_kill_terminal;
CREATE TRIGGER log_entry_projections_kill_terminal
BEFORE UPDATE OF active ON log_entry_projections
WHEN OLD.active = 0 AND NEW.active != 0
  AND NOT EXISTS (
      SELECT 1
      FROM log_entry_rows le
      JOIN sessions s ON s.id = le.session_id
      WHERE le.id = NEW.log_entry_id
        AND le.payloads_purged_at IS NULL
        AND s.rewinding_through_log_entry_id IS NOT NULL
        AND le.id <= s.rewinding_through_log_entry_id
  )
BEGIN
    SELECT RAISE(ABORT, 'a killed log entry cannot re-enter the active projection');
END;
