-- Durable workspace module state. {§module-lifecycle}

-- PREP: workspace_module_state_get
SELECT state
FROM workspace_module_state
WHERE workspace_id = $workspace_id
  AND namespace_owner = $namespace_owner;

-- PREP: workspace_module_state_put
INSERT INTO workspace_module_state (workspace_id, namespace_owner, state)
VALUES ($workspace_id, $namespace_owner, $state)
ON CONFLICT (workspace_id, namespace_owner) DO UPDATE SET
    state = excluded.state;

-- PREP: workspace_module_state_delete
DELETE FROM workspace_module_state
WHERE workspace_id = $workspace_id
  AND namespace_owner = $namespace_owner;

-- Keyed durable workspace module entries ({§module-lifecycle}).

-- PREP: workspace_module_entry_get
SELECT entry_key, value, updated_at
FROM workspace_module_entries
WHERE workspace_id = $workspace_id
  AND module = $module
  AND kind = $kind
  AND entry_key = $entry_key;

-- PREP: workspace_module_entry_list
SELECT entry_key, value, updated_at
FROM workspace_module_entries
WHERE workspace_id = $workspace_id
  AND module = $module
  AND kind = $kind
  AND ($prefix IS NULL OR (entry_key >= $prefix AND substr(entry_key, 1, length($prefix)) = $prefix))
  AND ($after_key IS NULL OR entry_key > $after_key)
ORDER BY entry_key ASC
LIMIT $limit;

-- PREP: workspace_module_entry_put
INSERT INTO workspace_module_entries (workspace_id, module, kind, entry_key, value, updated_at)
VALUES ($workspace_id, $module, $kind, $entry_key, $value, $updated_at)
ON CONFLICT (workspace_id, module, kind, entry_key) DO UPDATE SET
    value = excluded.value,
    updated_at = excluded.updated_at;

-- PREP: workspace_module_entry_delete
DELETE FROM workspace_module_entries
WHERE workspace_id = $workspace_id
  AND module = $module
  AND kind = $kind
  AND entry_key = $entry_key
RETURNING entry_key;

-- PREP: workspace_module_entry_clear
DELETE FROM workspace_module_entries
WHERE workspace_id = $workspace_id
  AND module = $module
  AND kind = $kind;

-- PREP: workspace_open_model_loops
SELECT l.id AS loop_id, l.session_id, l.status
FROM loops l
JOIN sessions s ON s.id = l.session_id
WHERE s.workspace_id = $workspace_id
  AND s.origin = 'model'
  AND l.status IN (100, 102, 202)
ORDER BY l.id ASC;

-- Session-scoped module state ({§module-lifecycle}). Same snapshot, different owner: a
-- family declares its scope and the coordinator keys state by it, so origin, enabledness and the
-- service-baseline rules stay one implementation across every family.

-- PREP: session_module_state_get
SELECT state
FROM session_module_state
WHERE session_id = $session_id
  AND namespace_owner = $namespace_owner;

-- PREP: session_module_state_put
INSERT INTO session_module_state (session_id, namespace_owner, state)
VALUES ($session_id, $namespace_owner, $state)
ON CONFLICT (session_id, namespace_owner) DO UPDATE SET
    state = excluded.state;

-- PREP: session_module_state_delete
DELETE FROM session_module_state
WHERE session_id = $session_id
  AND namespace_owner = $namespace_owner;

-- PREP: workspace_active_session_selections
SELECT s.id AS session_id,
       s.persona AS persona,
       sms.state AS module_state
FROM sessions s
LEFT JOIN session_module_state sms
  ON sms.session_id = s.id AND sms.namespace_owner = $namespace_owner
WHERE s.workspace_id = $workspace_id
  AND s.origin = 'model'
  AND s.archived_at IS NULL;

-- INIT: sessions_inherit_module_state
-- {§functionality-coordinator} — a Session created with a parent (work and fork alike) starts with a copy
-- of the parent's session-scoped state, taken at creation: the child owns its copy, and neither
-- side's later edits reach the other. Each copied entry names its source Session (`inherited`),
-- preserved across generations, so `list` renders provenance rather than claiming the child set it.
DROP TRIGGER IF EXISTS sessions_inherit_module_state;
CREATE TRIGGER sessions_inherit_module_state
AFTER INSERT ON sessions
WHEN COALESCE(NEW.fork_source_session_id, NEW.parent_session_id) IS NOT NULL
BEGIN
    INSERT INTO session_module_state (session_id, namespace_owner, state)
    SELECT NEW.id, s.namespace_owner,
           json_set(s.state, '$.definitions', json(coalesce(
               (SELECT json_group_object(key,
                           json(CASE WHEN json_extract(value, '$.inherited') IS NULL
                                THEN json_set(value, '$.inherited', (SELECT name FROM sessions WHERE id = COALESCE(NEW.fork_source_session_id, NEW.parent_session_id)))
                                ELSE json(value) END))
                FROM json_each(s.state, '$.definitions')),
               '{}')))
    FROM session_module_state s
    WHERE s.session_id = COALESCE(NEW.fork_source_session_id, NEW.parent_session_id);
END;
