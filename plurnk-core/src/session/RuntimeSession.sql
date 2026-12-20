-- PREP: runtime_session_get
-- {§actor-boundary} The workspace's runtime actor is its one session of origin
-- `_plurnk`, found by that origin.
SELECT id FROM sessions WHERE workspace_id = $workspace_id AND origin = '_plurnk';

-- PREP: runtime_session_ensure
INSERT INTO sessions (id, workspace_id, name, origin)
VALUES (
    COALESCE(
        (SELECT id FROM sessions WHERE workspace_id = $workspace_id AND name = '_plurnk'),
        MAX(COALESCE((SELECT MAX(id) FROM sessions), 0), COALESCE((SELECT seq FROM entity_sequences WHERE name = 'sessions'), 0)) + 1
    ),
    $workspace_id, '_plurnk', '_plurnk'
)
ON CONFLICT (workspace_id, name) DO UPDATE SET name = excluded.name
RETURNING id;
