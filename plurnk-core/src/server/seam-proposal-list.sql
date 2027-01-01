-- PREP: proposal_list_pending
-- {§methods} — durable candidates in a workspace. ProposalLifecycle intersects
-- them with its live resolution owners before projecting a stopped world; neither
-- Daemon nor an interface module reconstructs authority from this persistence shape.
SELECT le.id AS logEntryId, r.workspace_id AS workspaceId,
    le.session_id AS sessionId, r.name AS session, le.loop_id AS loopId, le.turn_id AS turnId,
    l.sequence AS loopSeq, t.sequence AS turnSeq, le.sequence,
    le.op, le.signal, le.scheme, le.hostname, le.port, le.pathname, le.query,
    le.rx, le.attrs, r.owner, COALESCE(r.owner_tools, o.tools) AS owner_tools, COALESCE(r.owner_interactive, o.interactive) AS owner_interactive, t.kind AS turn_kind,
    t.producer AS turn_producer, w.project_root AS project_root, w.settings AS workspace_settings,
    (SELECT wc.value FROM workspace_config wc WHERE wc.workspace_id = w.id AND wc.key = 'PLURNK_SERVICE_PROPOSALS') AS workspace_proposal_policy,
    r.proposal_policy AS session_proposal_policy, l.proposal_policy AS loop_proposal_policy,
    CASE
        WHEN (
            SELECT COUNT(*) FROM message_sources ms
            WHERE ms.loop_id = le.loop_id
              AND ms.log_entry_id IS NOT NULL
              AND ms.log_entry_id <= le.id
              AND NOT EXISTS (
                  SELECT 1 FROM message_completions c
                  WHERE c.message_id = ms.id
                    AND c.response_id IS NOT NULL
                    AND c.response_id < le.id
              )
        ) = 1
        THEN (
            SELECT COALESCE(ms.address, ms.source) FROM message_sources ms
            WHERE ms.loop_id = le.loop_id
              AND ms.log_entry_id IS NOT NULL
              AND ms.log_entry_id <= le.id
              AND NOT EXISTS (
                  SELECT 1 FROM message_completions c
                  WHERE c.message_id = ms.id
                    AND c.response_id IS NOT NULL
                    AND c.response_id < le.id
              )
            ORDER BY ms.ordinal ASC
            LIMIT 1
        )
        WHEN (
            SELECT COUNT(*) FROM message_sources ms
            WHERE ms.loop_id = le.loop_id
              AND ms.log_entry_id IS NOT NULL
              AND ms.log_entry_id <= le.id
              AND NOT EXISTS (
                  SELECT 1 FROM message_completions c
                  WHERE c.message_id = ms.id
                    AND c.response_id IS NOT NULL
                    AND c.response_id < le.id
              )
        ) = 0
         AND (
            SELECT COUNT(*) FROM loop_messages lm
            WHERE lm.loop_id = le.loop_id
              AND lm.log_entry_id IS NOT NULL
              AND lm.log_entry_id <= le.id
        ) <= 1
        THEN COALESCE((SELECT lm.address FROM loop_messages lm WHERE lm.loop_id = l.id AND lm.ordinal = 1), l.prompt_source)
    END AS prompt_source
FROM log_entries le
JOIN sessions r ON r.id = le.session_id
JOIN workspaces w ON w.id = r.workspace_id
JOIN session_owners o ON o.workspace_id = r.workspace_id AND o.address = r.owner
JOIN loops l ON l.id = le.loop_id
JOIN turns t ON t.id = le.turn_id
WHERE r.workspace_id = $workspace_id AND le.state = 'proposed'
ORDER BY le.id;

-- PREP: proposal_get_pending
-- Same durable input as proposal_list_pending, selected by proposal identity for
-- the live path. Both paths enter ProposalLifecycle's one projection function.
SELECT le.id AS logEntryId, r.workspace_id AS workspaceId,
    le.session_id AS sessionId, r.name AS session, le.loop_id AS loopId, le.turn_id AS turnId,
    l.sequence AS loopSeq, t.sequence AS turnSeq, le.sequence,
    le.op, le.signal, le.scheme, le.hostname, le.port, le.pathname, le.query,
    le.rx, le.attrs, r.owner, COALESCE(r.owner_tools, o.tools) AS owner_tools, COALESCE(r.owner_interactive, o.interactive) AS owner_interactive, t.kind AS turn_kind,
    t.producer AS turn_producer, w.project_root AS project_root, w.settings AS workspace_settings,
    (SELECT wc.value FROM workspace_config wc WHERE wc.workspace_id = w.id AND wc.key = 'PLURNK_SERVICE_PROPOSALS') AS workspace_proposal_policy,
    r.proposal_policy AS session_proposal_policy, l.proposal_policy AS loop_proposal_policy,
    CASE
        WHEN (
            SELECT COUNT(*) FROM message_sources ms
            WHERE ms.loop_id = le.loop_id
              AND ms.log_entry_id IS NOT NULL
              AND ms.log_entry_id <= le.id
              AND NOT EXISTS (
                  SELECT 1 FROM message_completions c
                  WHERE c.message_id = ms.id
                    AND c.response_id IS NOT NULL
                    AND c.response_id < le.id
              )
        ) = 1
        THEN (
            SELECT COALESCE(ms.address, ms.source) FROM message_sources ms
            WHERE ms.loop_id = le.loop_id
              AND ms.log_entry_id IS NOT NULL
              AND ms.log_entry_id <= le.id
              AND NOT EXISTS (
                  SELECT 1 FROM message_completions c
                  WHERE c.message_id = ms.id
                    AND c.response_id IS NOT NULL
                    AND c.response_id < le.id
              )
            ORDER BY ms.ordinal ASC
            LIMIT 1
        )
        WHEN (
            SELECT COUNT(*) FROM message_sources ms
            WHERE ms.loop_id = le.loop_id
              AND ms.log_entry_id IS NOT NULL
              AND ms.log_entry_id <= le.id
              AND NOT EXISTS (
                  SELECT 1 FROM message_completions c
                  WHERE c.message_id = ms.id
                    AND c.response_id IS NOT NULL
                    AND c.response_id < le.id
              )
        ) = 0
         AND (
            SELECT COUNT(*) FROM loop_messages lm
            WHERE lm.loop_id = le.loop_id
              AND lm.log_entry_id IS NOT NULL
              AND lm.log_entry_id <= le.id
        ) <= 1
        THEN COALESCE((SELECT lm.address FROM loop_messages lm WHERE lm.loop_id = l.id AND lm.ordinal = 1), l.prompt_source)
    END AS prompt_source
FROM log_entries le
JOIN sessions r ON r.id = le.session_id
JOIN workspaces w ON w.id = r.workspace_id
JOIN session_owners o ON o.workspace_id = r.workspace_id AND o.address = r.owner
JOIN loops l ON l.id = le.loop_id
JOIN turns t ON t.id = le.turn_id
WHERE le.id = $log_entry_id AND le.state = 'proposed';

-- PREP: proposal_list_rehydratable
-- {§proposal} {§session-causal-admission} — surviving undecided `proposed` rows on parked (`202`)
-- loops whose model inference turn remained open across graceful shutdown.
SELECT le.id AS logEntryId, r.workspace_id AS workspaceId,
    le.session_id AS sessionId, r.name AS session, le.loop_id AS loopId, le.turn_id AS turnId,
    l.sequence AS loopSeq, t.sequence AS turnSeq, le.sequence,
    le.op, le.signal, le.scheme, le.hostname, le.port, le.pathname, le.query,
    le.rx, le.attrs, r.owner, COALESCE(r.owner_tools, o.tools) AS owner_tools, COALESCE(r.owner_interactive, o.interactive) AS owner_interactive, t.kind AS turn_kind,
    t.producer AS turn_producer, w.project_root AS project_root, w.settings AS workspace_settings,
    (SELECT wc.value FROM workspace_config wc WHERE wc.workspace_id = w.id AND wc.key = 'PLURNK_SERVICE_PROPOSALS') AS workspace_proposal_policy,
    r.proposal_policy AS session_proposal_policy, l.proposal_policy AS loop_proposal_policy,
    CASE
        WHEN (
            SELECT COUNT(*) FROM message_sources ms
            WHERE ms.loop_id = le.loop_id
              AND ms.log_entry_id IS NOT NULL
              AND ms.log_entry_id <= le.id
              AND NOT EXISTS (
                  SELECT 1 FROM message_completions c
                  WHERE c.message_id = ms.id
                    AND c.response_id IS NOT NULL
                    AND c.response_id < le.id
              )
        ) = 1
        THEN (
            SELECT COALESCE(ms.address, ms.source) FROM message_sources ms
            WHERE ms.loop_id = le.loop_id
              AND ms.log_entry_id IS NOT NULL
              AND ms.log_entry_id <= le.id
              AND NOT EXISTS (
                  SELECT 1 FROM message_completions c
                  WHERE c.message_id = ms.id
                    AND c.response_id IS NOT NULL
                    AND c.response_id < le.id
              )
            ORDER BY ms.ordinal ASC
            LIMIT 1
        )
        WHEN (
            SELECT COUNT(*) FROM message_sources ms
            WHERE ms.loop_id = le.loop_id
              AND ms.log_entry_id IS NOT NULL
              AND ms.log_entry_id <= le.id
              AND NOT EXISTS (
                  SELECT 1 FROM message_completions c
                  WHERE c.message_id = ms.id
                    AND c.response_id IS NOT NULL
                    AND c.response_id < le.id
              )
        ) = 0
         AND (
            SELECT COUNT(*) FROM loop_messages lm
            WHERE lm.loop_id = le.loop_id
              AND lm.log_entry_id IS NOT NULL
              AND lm.log_entry_id <= le.id
        ) <= 1
        THEN COALESCE((SELECT lm.address FROM loop_messages lm WHERE lm.loop_id = l.id AND lm.ordinal = 1), l.prompt_source)
    END AS prompt_source
FROM log_entries le
JOIN sessions r ON r.id = le.session_id
JOIN workspaces w ON w.id = r.workspace_id
JOIN session_owners o ON o.workspace_id = r.workspace_id AND o.address = r.owner
JOIN loops l ON l.id = le.loop_id
JOIN turns t ON t.id = le.turn_id
WHERE le.state = 'proposed'
  AND l.status = 202
  AND t.completed_at IS NULL
  AND NOT EXISTS (SELECT 1 FROM proposal_decisions pd WHERE pd.log_entry_id = le.id)
ORDER BY le.id;
