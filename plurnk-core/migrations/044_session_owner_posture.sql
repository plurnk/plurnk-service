-- MIGRATE: 44 session_owner_posture
-- {§db-migrations} {§session-ownership} (#1896)
-- Promotes per-session owner posture (`owner_interactive`, `owner_tools`) to first-class
-- nullable columns on `sessions`, normalizing any legacy synthetic `acp://operator/...`
-- or `acp://operator?...` owner addresses in place.

ALTER TABLE sessions ADD COLUMN owner_interactive INTEGER
    CHECK (owner_interactive IS NULL OR owner_interactive IN (0, 1));

ALTER TABLE sessions ADD COLUMN owner_tools TEXT
    CHECK (owner_tools IS NULL OR (json_valid(owner_tools) AND json_type(owner_tools) = 'array'));

INSERT INTO session_owners (workspace_id, address, tools, interactive)
SELECT DISTINCT workspace_id, 'acp://operator', '["request_approval","question","mcp_input_required"]', 1
FROM session_owners
WHERE address LIKE 'acp://operator/%' OR address LIKE 'acp://operator?%'
ON CONFLICT (workspace_id, address) DO NOTHING;

UPDATE sessions
SET owner_interactive = (
        SELECT o.interactive
        FROM session_owners o
        WHERE o.workspace_id = sessions.workspace_id AND o.address = sessions.owner
    ),
    owner_tools = (
        SELECT o.tools
        FROM session_owners o
        WHERE o.workspace_id = sessions.workspace_id AND o.address = sessions.owner
    ),
    owner = 'acp://operator'
WHERE owner LIKE 'acp://operator/%' OR owner LIKE 'acp://operator?%';

UPDATE client_interactions
SET recipient = 'acp://operator'
WHERE recipient LIKE 'acp://operator/%' OR recipient LIKE 'acp://operator?%';

DELETE FROM session_owners
WHERE address LIKE 'acp://operator/%' OR address LIKE 'acp://operator?%';
