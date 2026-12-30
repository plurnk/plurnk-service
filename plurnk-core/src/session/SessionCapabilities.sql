-- Session capability scope & stream attribution lookups. SPEC {§session-capability-scope}.

-- PREP: session_capability_by_id
SELECT id, workspace_id, name, origin, provider_identity, capability_scope, proposal_policy
FROM sessions
WHERE id = $id;

-- PREP: session_capability_by_name
SELECT id, workspace_id, name, origin, provider_identity, capability_scope
FROM sessions
WHERE workspace_id = $workspace_id AND name = $name;

-- PREP: exec_stream_entry_attributes
SELECT attributes
FROM entries
WHERE workspace_id = $workspace_id
  AND scheme = 'exec'
  AND authority = ''
  AND pathname = $pathname;
