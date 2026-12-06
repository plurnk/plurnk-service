-- Daemon and workspace usage/spend queries ({§provider-request-accounting}, {§application-session-observation}).

-- PREP: usage_workspace_by_id
SELECT id, name
FROM workspaces
WHERE id = $workspace_id;

-- PREP: usage_workspace_by_name
SELECT id, name
FROM workspaces
WHERE name = $name;

-- PREP: usage_settled_provider_requests
SELECT pr.id AS request_id,
       l.id AS loop_id,
       l.session_id AS session_id,
       pr.provider,
       pr.model,
       pr.outcome,
       pr.status,
       pr.usage_input,
       pr.usage_output,
       pr.usage_total,
       pr.usage_input_no_cache,
       pr.usage_input_cache_read,
       pr.usage_input_cache_write,
       pr.usage_output_text,
       pr.usage_output_reasoning,
       pr.cost_kind,
       pr.cost_amount,
       pr.cost_currency,
       pr.cost_usd_equivalent,
       pr.cost_source,
       pr.cost_reason,
       pr.completed_at
FROM provider_requests pr
JOIN inference_calls ic ON ic.id = pr.inference_call_id
JOIN turns t ON t.id = ic.turn_id
JOIN loops l ON l.id = t.loop_id
WHERE pr.state = 'settled'
  AND ($workspace_id IS NULL OR ic.workspace_id = $workspace_id)
ORDER BY pr.id;

-- PREP: usage_user_prompt_loops
-- {§application-session-observation}: user-authored root and branch loop admissions, excluding
-- autonomous tool turns, child work/fork subagent continuations, schedule wakeups, orphan
-- recovery re-homes, maintenance loops, and copied historical fork loops ({§machine-processes}).
SELECT l.id AS loop_id,
       l.session_id AS session_id,
       COALESCE(
           l.claimed_at,
           (SELECT MIN(t.timestamp) FROM turns t WHERE t.loop_id = l.id),
           l.terminated_at,
           s.created_at
       ) AS started_at
FROM work_loops l
JOIN sessions s ON s.id = l.session_id
WHERE s.origin = 'model'
  AND ($workspace_id IS NULL OR s.workspace_id = $workspace_id)
  AND l.orphan_source_loop_id IS NULL
  AND NOT (s.fork_event_boundary IS NOT NULL AND l.claimed_at IS NULL AND l.status >= 200)
  AND (s.parent_session_id IS NULL OR s.fork_event_boundary IS NOT NULL)
  AND (
      l.prompt_source IS NULL
      OR (
          l.prompt_source NOT LIKE 'session://%'
          AND l.prompt_source NOT LIKE 'schedule://%'
          AND l.prompt_source != '_plurnk'
      )
  )
ORDER BY l.id;
