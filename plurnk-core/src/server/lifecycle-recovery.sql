-- Process-bound lifecycle recovery, before client transports open or drains resume.
-- {§session-causal-admission}: database settlement is one idempotent transaction.

-- TX: recovery_settle_process_owners
-- Reconcile any orphaned rows or broken external-content FTS5 references left behind
-- by an out-of-band edit with foreign_keys = OFF before drains or derivation passes run.
DELETE FROM workspace_constraints WHERE NOT EXISTS (SELECT 1 FROM workspaces w WHERE w.id = workspace_constraints.workspace_id);
DELETE FROM workspace_module_state WHERE NOT EXISTS (SELECT 1 FROM workspaces w WHERE w.id = workspace_module_state.workspace_id);
DELETE FROM session_owners WHERE NOT EXISTS (SELECT 1 FROM workspaces w WHERE w.id = session_owners.workspace_id);
DELETE FROM sessions WHERE NOT EXISTS (SELECT 1 FROM workspaces w WHERE w.id = sessions.workspace_id);
DELETE FROM loops WHERE NOT EXISTS (SELECT 1 FROM sessions s WHERE s.id = loops.session_id);
DELETE FROM turns WHERE NOT EXISTS (SELECT 1 FROM loops l WHERE l.id = turns.loop_id);
DELETE FROM turn_source_rows WHERE NOT EXISTS (SELECT 1 FROM turns t WHERE t.id = turn_source_rows.turn_id) OR NOT EXISTS (SELECT 1 FROM contents c WHERE c.id = turn_source_rows.content_id);
DELETE FROM turn_section_items
WHERE NOT EXISTS (SELECT 1 FROM turn_sections ts WHERE ts.turn_id = turn_section_items.turn_id AND ts.position = turn_section_items.section)
   OR NOT EXISTS (SELECT 1 FROM contents c WHERE c.id = turn_section_items.content_id);
DELETE FROM turn_sections WHERE NOT EXISTS (SELECT 1 FROM turns t WHERE t.id = turn_sections.turn_id);
DELETE FROM log_entry_rows WHERE NOT EXISTS (SELECT 1 FROM sessions s WHERE s.id = log_entry_rows.session_id) OR NOT EXISTS (SELECT 1 FROM loops l WHERE l.id = log_entry_rows.loop_id) OR NOT EXISTS (SELECT 1 FROM turns t WHERE t.id = log_entry_rows.turn_id) OR NOT EXISTS (SELECT 1 FROM contents c WHERE c.id = log_entry_rows.tx_content_id) OR NOT EXISTS (SELECT 1 FROM contents c WHERE c.id = log_entry_rows.rx_content_id) OR (patch_content_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM contents c WHERE c.id = log_entry_rows.patch_content_id));
DELETE FROM message_completions WHERE NOT EXISTS (SELECT 1 FROM loop_messages m WHERE m.id = message_completions.message_id);
UPDATE message_completions SET response_id = NULL WHERE response_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM log_entry_rows le WHERE le.id = message_completions.response_id);
DELETE FROM inference_calls WHERE NOT EXISTS (SELECT 1 FROM workspaces w WHERE w.id = inference_calls.workspace_id) OR (turn_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM turns t WHERE t.id = inference_calls.turn_id));
DELETE FROM entries WHERE NOT EXISTS (SELECT 1 FROM workspaces w WHERE w.id = entries.workspace_id);
DELETE FROM subscriptions WHERE NOT EXISTS (SELECT 1 FROM entries e WHERE e.id = subscriptions.entry_id);
DELETE FROM entry_channel_rows WHERE NOT EXISTS (SELECT 1 FROM entries e WHERE e.id = entry_channel_rows.entry_id) OR (content_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM contents c WHERE c.id = entry_channel_rows.content_id));
DELETE FROM entry_channel_segments WHERE NOT EXISTS (SELECT 1 FROM entry_channel_rows r WHERE r.entry_id = entry_channel_segments.entry_id AND r.name = entry_channel_segments.name);
UPDATE entry_channel_rows SET deep_hash = NULL WHERE deep_hash IS NOT NULL AND NOT EXISTS (SELECT 1 FROM derivations d WHERE d.deep_hash = entry_channel_rows.deep_hash AND (d.content_id IS NULL OR EXISTS (SELECT 1 FROM contents c WHERE c.id = d.content_id)));
UPDATE turn_source_rows SET deep_hash = NULL WHERE deep_hash IS NOT NULL AND NOT EXISTS (SELECT 1 FROM derivations d WHERE d.deep_hash = turn_source_rows.deep_hash AND (d.content_id IS NULL OR EXISTS (SELECT 1 FROM contents c WHERE c.id = d.content_id)));
UPDATE log_entry_rows SET deep_hash = NULL WHERE deep_hash IS NOT NULL AND NOT EXISTS (SELECT 1 FROM derivations d WHERE d.deep_hash = log_entry_rows.deep_hash AND (d.content_id IS NULL OR EXISTS (SELECT 1 FROM contents c WHERE c.id = d.content_id)));
INSERT INTO derivation_fts(derivation_fts) SELECT 'rebuild' WHERE EXISTS (SELECT 1 FROM derivations d WHERE d.content_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM contents c WHERE c.id = d.content_id));
DELETE FROM derivations WHERE content_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM contents c WHERE c.id = derivations.content_id);

-- 102 is a claim held by a process-local drain. After restart that owner is gone;
-- replaying its provider turn could duplicate effects whose commit boundary is unknown.
UPDATE loops
SET status = 500,
    terminal_result = json_object(
        'status', 500,
        'problem', json_object(
            'type', 'https://problems.plurnk.xyz/lifecycle/recovery/owner-vanished',
            'title', 'Owner vanished',
            'status', 500,
            'detail', 'The daemon restarted while this loop was active; its process-local owner no longer exists.',
            'instance', 'ops://' || (SELECT name FROM sessions WHERE sessions.id = loops.session_id) || '/' || sequence
        )
    )
WHERE status = 102;

-- A physical request identity was opened immediately before I/O, so a crash can
-- leave its outcome and provider evidence unknowable. Preserve the occurrence
-- and settle that uncertainty explicitly before closing its logical attempt.
UPDATE provider_requests
SET state = 'settled',
    outcome = 'error',
    cost_kind = 'unknown',
    cost_reason = 'daemon restarted before provider request evidence was durably observed',
    completed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE state = 'pending'
;

-- The process-local model-call owner vanished. Physical requests have already
-- been settled above, preserving unknown evidence without fabricating zero use.
INSERT INTO model_call_observation (id, failure)
SELECT mc.id, json_object(
        'status', 500,
        'problem', json_object(
            'type', 'https://problems.plurnk.xyz/lifecycle/recovery/owner-vanished',
            'title', 'Owner vanished',
            'status', 500,
            'detail', 'The daemon restarted before this provider response was durably observed; whether the provider completed the call is unknown.'
        )
    )
FROM model_calls mc
WHERE (SELECT state FROM inference_calls WHERE id = mc.id) = 'pending';

-- Every open turn has lost its process-local producer, except a model inference turn
-- whose loop cleanly parked (`202`) on an undecided human `review` proposal.
UPDATE turns
SET status = 500,
    completed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE completed_at IS NULL
  AND NOT (
      producer = 'model'
      AND kind = 'inference'
      AND (SELECT status FROM loops WHERE id = turns.loop_id) = 202
      AND EXISTS (
          SELECT 1 FROM log_entry_rows le
          WHERE le.turn_id = turns.id
            AND le.state = 'proposed'
            AND NOT EXISTS (SELECT 1 FROM proposal_decisions pd WHERE pd.log_entry_id = le.id)
      )
  );

-- {§session-causal-admission} Terminalize every proposed row whose loop did not cleanly
-- park (`202`) on an undecided human `review` gate before shutdown.
UPDATE log_entries
SET state = 'failed',
    outcome = 'owner_vanished',
    status_rx = 500,
    rx = json_object(
        'status', 500,
        'problem', json_object(
            'type', 'https://problems.plurnk.xyz/lifecycle/recovery/owner-vanished',
            'title', 'Owner vanished',
            'status', 500,
            'detail', CASE WHEN EXISTS (
                SELECT 1 FROM proposal_decisions pd WHERE pd.log_entry_id = log_entries.id AND pd.decision = 'accept'
            ) THEN 'The daemon restarted after approval and before the operation result was saved; whether the effect completed is unknown. The operation was not replayed.'
            ELSE 'The daemon restarted while this proposal was pending; its process-local owner no longer exists.' END,
            'instance', printf(
                'log:///%d/%d/%d/%s',
                (SELECT sequence FROM loops WHERE id = log_entries.loop_id),
                (SELECT sequence FROM turns WHERE id = log_entries.turn_id),
                sequence,
                op
            )
        )
    ),
    -- Recovery failures expose their Problem on the metadata line and have no
    -- canonical log body, so their stored curation weight is exactly zero.
    weight = 0,
    deep_hash = NULL
WHERE state = 'proposed'
  AND NOT (
      (SELECT status FROM loops WHERE id = log_entries.loop_id) = 202
      AND (SELECT completed_at FROM turns WHERE id = log_entries.turn_id) IS NULL
      AND NOT EXISTS (SELECT 1 FROM proposal_decisions pd WHERE pd.log_entry_id = log_entries.id)
  );

-- Remove ephemeral or orphaned client interactions while preserving `question` gates
-- on parked (`202`) loops whose `exec:///plurnk/<id>` stream subscription remains open.
DELETE FROM client_interactions
WHERE NOT (
    json_extract(request, '$.toolName') = 'question'
    AND (SELECT status FROM loops WHERE id = client_interactions.loop_id) = 202
    AND EXISTS (
        SELECT 1
        FROM subscriptions sub
        JOIN entries e ON e.id = sub.entry_id
        WHERE sub.session_id = client_interactions.session_id
          AND sub.closed_at IS NULL
          AND e.scheme = 'exec'
          AND e.output = 1
          AND json_extract(e.attributes, '$.interactionId') = client_interactions.id
    )
);

-- Every open subscription belonged to a callable in the prior process, except an open
-- `exec:///plurnk/<id>` subscription paired with a surviving `question` interaction.
UPDATE entry_channels
SET state = 'errored'
WHERE state = 'active'
  AND entry_id IN (
      SELECT sub.entry_id
      FROM subscriptions sub
      JOIN entries e ON e.id = sub.entry_id
      WHERE sub.closed_at IS NULL
        AND NOT (
            e.scheme = 'exec'
            AND e.output = 1
            AND EXISTS (
                SELECT 1 FROM client_interactions ci
                WHERE ci.id = json_extract(e.attributes, '$.interactionId')
                  AND ci.session_id = sub.session_id
            )
        )
  );

UPDATE subscriptions
SET closed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
    close_status = 500,
    close_result = json_object(
        'status', 500,
        'problem', json_object(
            'type', 'https://problems.plurnk.xyz/lifecycle/recovery/owner-vanished',
            'title', 'Owner vanished',
            'status', 500,
            'detail', 'The daemon restarted while this stream was active; its process-local owner no longer exists.'
        )
    ),
    channel_results = '{}'
WHERE closed_at IS NULL
  AND NOT EXISTS (
      SELECT 1
      FROM entries e
      JOIN client_interactions ci ON ci.id = json_extract(e.attributes, '$.interactionId')
      WHERE e.id = subscriptions.entry_id
        AND e.scheme = 'exec'
        AND e.output = 1
        AND ci.session_id = subscriptions.session_id
  );

-- {§session-wait-timing}: a persisted completion beats a future observation. Otherwise
-- only a now-empty join wakes here (excluding loops parked on an undecided `proposed` row);
-- observation ownership is restored below through the same scheduler used after a live park.
UPDATE loops
SET status = 100,
    wait_poll_at = NULL
WHERE status = 202
  AND NOT EXISTS (
      SELECT 1 FROM log_entry_rows le
      WHERE le.loop_id = loops.id
        AND le.state = 'proposed'
        AND NOT EXISTS (SELECT 1 FROM proposal_decisions pd WHERE pd.log_entry_id = le.id)
  )
  AND (observed_wake_revision < (SELECT wake_revision FROM sessions WHERE id = loops.session_id)
  OR EXISTS (SELECT 1 FROM loop_obligations held WHERE held.loop_id = loops.id
      AND held.streams = 0 AND held.sessions = 0 AND held.messages = 0));

-- PREP: recovery_queued_sessions
SELECT DISTINCT w.id AS session_id, w.workspace_id, w.origin
FROM sessions w
JOIN loops l ON l.session_id = w.id
WHERE l.status = 100
ORDER BY w.id;

-- PREP: recovery_parked_sessions
SELECT DISTINCT w.id AS session_id, w.workspace_id, w.origin
FROM sessions w
JOIN loops l ON l.session_id = w.id
WHERE l.status = 202
ORDER BY w.id;
