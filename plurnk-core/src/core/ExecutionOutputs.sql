-- {§execution-output-identity} A channel-less claim reserves the address before execution.
-- PREP: execution_output_claim
INSERT INTO entries (id, workspace_id, scheme, authority, pathname, output)
VALUES (
    COALESCE(
        (SELECT id FROM entries WHERE workspace_id = $workspace_id AND scheme = 'exec' AND authority = '' AND pathname = $pathname),
        MAX(COALESCE((SELECT MAX(id) FROM entries), 0), COALESCE((SELECT seq FROM entity_sequences WHERE name = 'entries'), 0)) + 1
    ),
    $workspace_id, 'exec', '', $pathname, 1
)
ON CONFLICT (workspace_id, scheme, authority, pathname) DO NOTHING
RETURNING id;

-- PREP: execution_output_describe
SELECT e.pathname, e.default_channel, ec.name AS channel, ec.mimetype
FROM entries e
JOIN entry_channel_rows ec ON ec.entry_id = e.id
WHERE e.workspace_id = $workspace_id AND e.scheme = 'exec' AND e.authority = $authority
  AND e.output = 1 AND ($pathname IS NULL OR e.pathname = $pathname);

-- {§execution-output-identity} — the environment a spawn received, name by name with provenance, recorded on
-- the output it produces as the process starts; the digest renders it beside the operation. The
-- log row stays exactly what the model proposed.
-- PREP: execution_record_env
UPDATE entries
   SET attributes = json_set(attributes, '$.env', json($env))
 WHERE id = $entry_id AND output = 1;

-- {§question-tool} — bind an output stream entry (`exec:///plurnk/<id>`) to its durable
-- `client_interactions.id` so graceful shutdown and boot recovery rehydrate the exact pair.
-- PREP: execution_record_interaction
UPDATE entries
   SET attributes = json_set(attributes, '$.interactionId', $interaction_id)
 WHERE id = $entry_id AND output = 1;
