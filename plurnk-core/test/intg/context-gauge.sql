-- PREP: test_context_insert_turn
INSERT INTO turns (
    id,
    loop_id,
    sequence,
    producer,
    kind,
    status,
    packet,
    usage_curation_budget
)
VALUES (
    MAX(COALESCE((SELECT MAX(id) FROM turns), 0), COALESCE((SELECT seq FROM entity_sequences WHERE name = 'turns'), 0)) + 1,
    $loop_id,
    $sequence,
    'model',
    'inference',
    200,
    json_object(
        'weight', CAST($curation_weight AS INTEGER),
        'attributions', json('[]'),
        'assistant', json('{"content":"fixture","ops":[],"reasoning":null}'),
        'assistantRaw', json('null')
    ),
    $curation_budget
)
RETURNING id;

-- PREP: test_context_insert_failed_model_call
INSERT INTO inference_calls (id, workspace_id, turn_id, sequence, kind, request_model)
SELECT MAX(COALESCE((SELECT MAX(id) FROM inference_calls), 0), COALESCE((SELECT seq FROM entity_sequences WHERE name = 'inference_calls'), 0)) + 1, w.workspace_id, $turn_id, $sequence, 'emission', 'fixture'
FROM turns t
JOIN loops l ON l.id = t.loop_id
JOIN sessions w ON w.id = l.session_id
WHERE t.id = $turn_id
RETURNING id;

-- PREP: test_context_fail_model_call
INSERT INTO model_call_observation (id, failure, capacity)
VALUES ($id, json('{"status":413,"problem":{"type":"https://problems.plurnk.xyz/provider/fixture/capacity-exceeded","title":"Capacity exceeded","status":413,"detail":"Fixture capacity failure."}}'), $capacity);

-- PREP: test_context_insert_model_call
INSERT INTO inference_calls (id, workspace_id, turn_id, sequence, kind, request_model)
SELECT MAX(COALESCE((SELECT MAX(id) FROM inference_calls), 0), COALESCE((SELECT seq FROM entity_sequences WHERE name = 'inference_calls'), 0)) + 1, w.workspace_id, $turn_id, $sequence, $kind, 'fixture'
FROM turns t
JOIN loops l ON l.id = t.loop_id
JOIN sessions w ON w.id = l.session_id
WHERE t.id = $turn_id
RETURNING id;

-- PREP: test_context_close_model_call
INSERT INTO model_call_observation (id, response, capacity, finish_reason, response_model)
VALUES ($id, '{"assistant":{"content":"fixture"}}', $capacity, 'stop', 'fixture');

-- PREP: test_context_insert_attempt
INSERT INTO turn_attempts (id, model_call_id, accepted)
VALUES (MAX(COALESCE((SELECT MAX(id) FROM turn_attempts), 0), COALESCE((SELECT seq FROM entity_sequences WHERE name = 'turn_attempts'), 0)) + 1, $model_call_id, 1)
RETURNING id;

-- PREP: test_context_insert_request
INSERT INTO provider_requests (
    id,
    inference_call_id, sequence, provider, model, state, outcome,
    usage_input, usage_output, usage_total,
    cost_kind, cost_amount, cost_currency, cost_source, completed_at
)
VALUES (
    MAX(COALESCE((SELECT MAX(id) FROM provider_requests), 0), COALESCE((SELECT seq FROM entity_sequences WHERE name = 'provider_requests'), 0)) + 1,
    $model_call_id, 1, 'provider:fixture', 'fixture', 'settled', 'response',
    $input, 0, $input,
    'estimated', '0', 'USD', 'context gauge fixture',
    strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
);
