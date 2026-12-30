-- Automatic session allocation. SPEC {§execution-output-identity}.

-- PREP: session_name_claim
-- Claiming the literal and creating its session are one SQLite write statement. Every session it mints is a
-- model's ({§machine-processes}).
INSERT INTO sessions (
    id, workspace_id, name, parent_session_id, fork_source_session_id, fork_through_log_entry_id,
    origin, owner, ambient_event_cursor, fork_event_boundary,
    model_route_id, child_model_route_id, effort, persona, proposal_policy, capability_scope, visibility
)
SELECT MAX(COALESCE((SELECT MAX(id) FROM sessions), 0), COALESCE((SELECT seq FROM entity_sequences WHERE name = 'sessions'), 0)) + 1,
       $workspace_id, $name, $parent_session_id,
       CASE WHEN $fork_snapshot = 1 THEN COALESCE($fork_source_session_id, $parent_session_id) ELSE NULL END,
       CASE WHEN $fork_snapshot = 1 THEN $fork_through_log_entry_id ELSE NULL END,
       'model', $owner,
       CASE WHEN $fork_snapshot = 1 AND $fork_through_log_entry_id IS NOT NULL THEN COALESCE((
                SELECT MAX(ae.id) FROM ambient_events ae WHERE ae.workspace_id = $workspace_id
            ), 0)
            WHEN $fork_snapshot = 1 THEN (
                SELECT ambient_event_cursor FROM sessions WHERE id = COALESCE($fork_source_session_id, $parent_session_id)
            )
            ELSE NULL END,
       CASE WHEN $fork_snapshot = 1 THEN COALESCE((
           SELECT MAX(ae.id) FROM ambient_events ae WHERE ae.workspace_id = $workspace_id
       ), 0) ELSE NULL END,
       -- {§machine-processes}: a branch copies durable generation policy by value from its donor, then diverges.
       CASE WHEN $fork_snapshot = 1 THEN (SELECT model_route_id FROM sessions WHERE id = COALESCE($fork_source_session_id, $parent_session_id)) END,
       CASE WHEN $fork_snapshot = 1 THEN (SELECT child_model_route_id FROM sessions WHERE id = COALESCE($fork_source_session_id, $parent_session_id)) END,
       CASE WHEN $fork_snapshot = 1 THEN (SELECT effort FROM sessions WHERE id = COALESCE($fork_source_session_id, $parent_session_id)) END,
       CASE WHEN $persona IS NOT NULL THEN $persona
            WHEN $fork_snapshot = 1 THEN (SELECT persona FROM sessions WHERE id = COALESCE($fork_source_session_id, $parent_session_id))
            ELSE NULL END,
       CASE WHEN $has_proposal_policy = 1 THEN $proposal_policy
            WHEN $fork_snapshot = 1 THEN (SELECT proposal_policy FROM sessions WHERE id = COALESCE($fork_source_session_id, $parent_session_id))
            WHEN $parent_session_id IS NOT NULL THEN (SELECT proposal_policy FROM sessions WHERE id = $parent_session_id)
            ELSE NULL END,
       CASE WHEN $has_capability_scope = 1 THEN $capability_scope
            WHEN $parent_session_id IS NOT NULL THEN (SELECT capability_scope FROM sessions WHERE id = $parent_session_id)
            ELSE NULL END,
       CASE WHEN $visibility IS NOT NULL THEN $visibility
            WHEN $fork_snapshot = 1 THEN (SELECT visibility FROM sessions WHERE id = COALESCE($fork_source_session_id, $parent_session_id))
            ELSE 'workspace' END
WHERE NOT EXISTS (
    SELECT 1
    FROM sessions
    WHERE workspace_id = $workspace_id AND name = $name
)
AND (
    $fork_snapshot = 0 OR (
        EXISTS (
            SELECT 1 FROM sessions
            WHERE id = $parent_session_id AND workspace_id = $workspace_id
        )
        AND EXISTS (
            SELECT 1 FROM sessions
            WHERE id = COALESCE($fork_source_session_id, $parent_session_id)
              AND workspace_id = $workspace_id
              AND origin = 'model'
        )
    )
)
RETURNING id, name;
