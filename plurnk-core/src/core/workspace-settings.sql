-- workspace-settings: the workspace's durable settings bag.

-- PREP: workspace_get_settings
-- {§operator-config} — the workspace's validated client settings bag, read at
-- each owning use site with its declared composition semantics.
SELECT settings FROM workspaces WHERE id = $workspace_id;

-- PREP: workspace_host_burst_trip_update
-- {§proposal-disposition} — set or clear a workspace's temporary host-effect burst lockout timestamp.
UPDATE workspaces
SET settings = CASE
    WHEN $tripped_until IS NULL THEN json_remove(settings, '$.hostBurstTrippedUntil')
    ELSE json_set(settings, '$.hostBurstTrippedUntil', $tripped_until)
END
WHERE id = $workspace_id
RETURNING id;
