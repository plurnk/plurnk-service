-- Envelope lifecycle queries. SPEC {§connection-lifecycle}.

-- PREP: envelope_insert_workspace
INSERT INTO workspaces (id, name, project_root, settings)
VALUES (
    COALESCE(
        (SELECT id FROM workspaces WHERE name = $name),
        MAX(COALESCE((SELECT MAX(id) FROM workspaces), 0), COALESCE((SELECT seq FROM entity_sequences WHERE name = 'workspaces'), 0)) + 1
    ),
    $name, $project_root, $settings
)
ON CONFLICT(name) DO NOTHING
RETURNING id, name, project_root;

-- PREP: envelope_get_workspace
SELECT id, name, project_root FROM workspaces WHERE id = $id;


-- PREP: envelope_get_workspace_by_name
-- workspace.rename collision check — workspaces.name is UNIQUE. {§machine-processes} an archived one still holds its name.
SELECT id, archived_at FROM workspaces WHERE name = $name;

-- PREP: envelope_get_workspace_by_project_root
-- {§methods-workspace-create} projectRoot selection matches the stored project_root.
SELECT id, archived_at FROM workspaces WHERE project_root = $project_root ORDER BY archived_at IS NOT NULL ASC, id ASC LIMIT 1;

-- PREP: envelope_set_workspace_name
-- Used by workspace.rename. The workspace name is a MUTABLE handle (vs a session's
-- immutable name, {§machine-processes}). Returns the updated row to refresh the
-- caller's ClientEnvelope copy.
UPDATE workspaces SET name = $name
WHERE id = $id
  AND NOT EXISTS (
    SELECT 1 FROM workspaces AS other
    WHERE other.name = $name AND other.id <> $id
  )
RETURNING id, name;

-- {§application-session-observation}: kind is minted lineage (fork boundary → fork, other child →
-- work, no parent → root); loop observations feed the shared lifecycle selector in TS.
-- PREP: envelope_get_session_by_id
SELECT id, name, workspace_id, created_at, origin, owner,
       parent_session_id AS parentSessionId, archived_at, title, persona,
       provider_identity, capability_scope, visibility,
       CASE WHEN fork_event_boundary IS NOT NULL THEN 'fork'
            WHEN parent_session_id IS NOT NULL THEN 'work'
            ELSE 'root' END AS kind,
       (SELECT json_group_array(json_object('status', l.status, 'sequence', l.sequence, 'terminatedAt', l.terminated_at))
          FROM work_loops l WHERE l.session_id = sessions.id) AS loopObservations
FROM sessions
WHERE id = $id;

-- PREP: envelope_get_session_by_name
SELECT id, name, workspace_id, created_at, origin, owner,
       parent_session_id AS parentSessionId, archived_at, title, persona,
       provider_identity, capability_scope, visibility,
       CASE WHEN fork_event_boundary IS NOT NULL THEN 'fork'
            WHEN parent_session_id IS NOT NULL THEN 'work'
            ELSE 'root' END AS kind,
       (SELECT json_group_array(json_object('status', l.status, 'sequence', l.sequence, 'terminatedAt', l.terminated_at))
          FROM work_loops l WHERE l.session_id = sessions.id) AS loopObservations
FROM sessions
WHERE workspace_id = $workspace_id AND name = $name;

-- PREP: envelope_list_sessions_for_workspace
-- {§machine-processes} $archived: null lists every session, 1 only archived ones, 0 only unarchived ones.
SELECT id, name, created_at, origin, owner, parent_session_id AS parentSessionId, archived_at, title, persona,
       provider_identity, capability_scope, visibility,
       CASE WHEN fork_event_boundary IS NOT NULL THEN 'fork'
            WHEN parent_session_id IS NOT NULL THEN 'work'
            ELSE 'root' END AS kind,
       (SELECT json_group_array(json_object('status', l.status, 'sequence', l.sequence, 'terminatedAt', l.terminated_at))
          FROM work_loops l WHERE l.session_id = sessions.id) AS loopObservations
FROM sessions
WHERE workspace_id = $workspace_id
  AND ($origin IS NULL OR origin = $origin)
  AND ($filter_parent = 0 OR parent_session_id IS $parent_session_id)
  AND ($archived IS NULL OR (archived_at IS NOT NULL) = $archived)
ORDER BY created_at DESC;

-- PREP: session_persona_update
-- {§persona-discovery}: bind or clear a model session's active workspace persona.
UPDATE sessions
SET persona = $persona
WHERE workspace_id = $workspace_id AND id = $id
RETURNING id;

-- PREP: session_capability_scope_update
-- {§session-capability-scope}: monotonically tighten a model session's capability_scope ceiling.
UPDATE sessions
SET capability_scope = $capability_scope
WHERE workspace_id = $workspace_id AND id = $id
RETURNING id;

-- PREP: session_visibility_read
-- {§application-session-observation}: read a model session's visibility posture.
SELECT visibility
FROM sessions
WHERE workspace_id = $workspace_id AND id = $id;

-- PREP: session_visibility_update
-- {§application-session-observation}: update a model session's visibility posture.
UPDATE sessions
SET visibility = $visibility
WHERE workspace_id = $workspace_id AND id = $id
RETURNING id;

-- PREP: session_proposal_policy_read
-- {§proposal-disposition}: read a session's optional ProposalPolicy override.
SELECT proposal_policy
FROM sessions
WHERE workspace_id = $workspace_id AND id = $id;

-- PREP: session_proposal_policy_update
-- {§proposal-disposition}: persist or clear a session's ProposalPolicy override.
UPDATE sessions
SET proposal_policy = $policy
WHERE workspace_id = $workspace_id AND id = $id
RETURNING id;

-- PREP: workspace_permissions_update
-- {§proposal-disposition}: persist standing workspace approval permissions while preserving other settings.
UPDATE workspaces
SET settings = json_set(settings, '$.permissions', json($permissions))
WHERE id = $workspace_id
RETURNING id;

-- INIT: sessions_sync_live_loop_generation_policy
-- {§session-model-selection}: writing a session's generation policy updates its unfinished loops in the same
-- statement so their next turn runs on the new policy; terminal loops keep the policy they settled under.
DROP TRIGGER IF EXISTS sessions_sync_live_loop_generation_policy;
CREATE TRIGGER sessions_sync_live_loop_generation_policy
AFTER UPDATE OF model_route_id, child_model_route_id, effort ON sessions
WHEN NEW.model_route_id IS NOT NULL
BEGIN
    UPDATE loops
    SET model_route_id = NEW.model_route_id,
        child_model_route_id = NEW.child_model_route_id,
        effort = NEW.effort
    WHERE session_id = NEW.id
      AND status IN (100, 102, 202);
END;

-- PREP: session_generation_policy_read
-- {§session-model-selection} — one durable generation policy.
SELECT model_route_id, child_model_route_id, effort, effort_source FROM sessions WHERE id = $id;

-- PREP: session_generation_policy_update
-- {§session-model-selection}: persist the session's durable generation policy; unfinished loops follow via trigger.
UPDATE sessions
SET model_route_id = $model_route_id,
    child_model_route_id = $child_model_route_id,
    effort = $effort,
    effort_source = $effort_source
WHERE id = $id
RETURNING id;

-- PREP: envelope_list_workspace_prompts
-- {§methods-workspace-create}: nonempty loop seeds a client addressed to a model session,
-- newest-first, optionally one session's. Authorship is the seed message's address: a session-issued
-- seed (work, fork, send to a session) carries none, so the model's own task prompts are not history
-- whichever session they seeded, and a human prompt at a forked session is.
SELECT l.prompt
FROM loops l
JOIN sessions r ON r.id = l.session_id
WHERE r.workspace_id = $workspace_id
  AND r.origin = 'model'
  AND ($session_id IS NULL OR l.session_id = $session_id)
  AND length(l.prompt) > 0
  AND EXISTS (SELECT 1 FROM loop_messages m WHERE m.loop_id = l.id AND m.ordinal = 1 AND m.address IS NOT NULL)
ORDER BY l.id DESC
LIMIT $limit;

-- PREP: envelope_insert_client_loop
-- sequence is auto-computed: 1 + max(existing sequence in this session) so concurrent
-- operations in one session get distinct loops. An administrative loop runs no model turns,
-- so no turn ceiling governs it (-1); its prompt source is the actor that opened it, if any.
INSERT INTO loops (id, session_id, sequence, status, prompt, prompt_source, max_turns)
VALUES (
    MAX(COALESCE((SELECT MAX(id) FROM loops), 0), COALESCE((SELECT seq FROM entity_sequences WHERE name = 'loops'), 0)) + 1,
    $session_id, COALESCE((SELECT MAX(sequence) FROM loops WHERE session_id = $session_id), 0) + 1, 102, '', $prompt_source, -1
)
RETURNING id, sequence;

-- PREP: envelope_client_operation_person
-- {§connection-lifecycle} The person a client operation speaks for: the prompt source of a
-- runtime-session loop. The daemon's own loops there name none.
SELECT l.prompt_source AS person
FROM loops l JOIN sessions w ON w.id = l.session_id
WHERE l.id = $loop_id AND w.origin = '_plurnk' AND l.prompt_source IS NOT NULL;

-- PREP: envelope_close_client_loop
UPDATE loops
SET status = $status,
    terminal_result = $result
WHERE id = $loop_id AND status = 102;

-- PREP: envelope_list_workspaces
-- {§machine-processes} $archived: null lists every workspace, 1 only archived ones, 0 only unarchived ones.
SELECT id, name, project_root, created_at, archived_at
FROM workspaces
WHERE $archived IS NULL OR (archived_at IS NOT NULL) = $archived
ORDER BY created_at DESC;

-- PREP: session_active_loop_messages
-- {§application-session-observation} {§message-arrival}: inbound messages on a session's active (unterminated) loops, or one specific loop, in arrival order.
SELECT s.source, s.evidence, s.loop_id, l.status AS loop_status
FROM message_sources s
JOIN loops l ON l.id = s.loop_id
WHERE s.workspace_id = $workspace_id
  AND s.session_id = $session_id
  AND (
      ($loop_id IS NOT NULL AND s.loop_id = $loop_id)
      OR ($loop_id IS NULL AND l.terminated_at IS NULL)
  )
ORDER BY s.loop_id ASC, s.ordinal ASC;
