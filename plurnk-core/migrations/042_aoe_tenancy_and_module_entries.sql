-- MIGRATE: 42 aoe_tenancy_and_module_entries
-- Released in 14.1.0 and frozen ({§db-migrations})
-- {§db-migrations} {§module-lifecycle} {§session-capability-scope} {§application-session-observation} {§proposal-projection}

DROP TRIGGER IF EXISTS sessions_capability_scope_immutable;
CREATE TRIGGER sessions_capability_scope_monotonic
BEFORE UPDATE OF capability_scope ON sessions
WHEN OLD.capability_scope IS NOT NULL AND NEW.capability_scope IS NULL
BEGIN
    SELECT RAISE(ABORT, 'session capability_scope cannot widen to unrestricted');
END;

ALTER TABLE sessions ADD COLUMN visibility TEXT NOT NULL DEFAULT 'workspace' CHECK (visibility IN ('workspace', 'actor'));

ALTER TABLE client_interactions ADD COLUMN target_actor TEXT CHECK (target_actor IS NULL OR (json_valid(target_actor) AND json_type(target_actor) = 'object'));

CREATE TABLE workspace_module_entries (
    workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    module       TEXT    NOT NULL CHECK (length(module) > 0),
    kind         TEXT    NOT NULL CHECK (length(kind) > 0),
    entry_key    TEXT    NOT NULL CHECK (length(entry_key) > 0),
    value        TEXT    NOT NULL CHECK (json_valid(value)),
    updated_at   TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    PRIMARY KEY (workspace_id, module, kind, entry_key)
) STRICT, WITHOUT ROWID;
