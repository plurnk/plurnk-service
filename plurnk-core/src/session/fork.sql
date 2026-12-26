-- Fork a session: branch the log, share the workspace (SPEC {§machine-processes}). The branch's row
-- is claimed by session_name_claim with fork_snapshot = 1, and that INSERT is the fork: the trigger
-- below copies the parent's history into the branch inside the same statement
-- ({§machine-processes}). Only session, loop, turn and log ids are remapped, by natural key —
-- (session, sequence) for a loop, (loop, sequence) for a turn, (turn, sequence) for a log row.
-- Nothing of the workspace is copied ({§machine-processes}).

-- INIT: sessions_fork_copies_history
DROP TRIGGER IF EXISTS sessions_fork_copies_history;
CREATE TRIGGER sessions_fork_copies_history
AFTER INSERT ON sessions
WHEN NEW.fork_event_boundary IS NOT NULL
BEGIN
    -- Loops: inherited history, never live work — a non-terminal status or a loop cut mid-history
    -- is clamped to 200 and given a plain success result ({§machine-processes}).
    INSERT INTO loops (
        id, session_id, sequence, status, prompt, prompt_source, model_route_id,
        child_model_route_id, effort, max_turns, proposal_policy, terminal_result
    )
    SELECT MAX(COALESCE((SELECT MAX(id) FROM loops), 0), COALESCE((SELECT seq FROM entity_sequences WHERE name = 'loops'), 0)) + ROW_NUMBER() OVER (ORDER BY l.id),
           NEW.id, l.sequence,
           CASE WHEN (
                    NEW.fork_through_log_entry_id IS NULL
                    OR NOT EXISTS (
                        SELECT 1 FROM log_entry_rows le
                        WHERE le.loop_id = l.id AND le.id > NEW.fork_through_log_entry_id
                    )
                )
                AND l.status IN (200, 413, 429, 499, 500, 504, 508)
                THEN l.status ELSE 200 END,
           l.prompt, l.prompt_source, l.model_route_id, l.child_model_route_id, l.effort, l.max_turns, l.proposal_policy,
           CASE WHEN (
                    NEW.fork_through_log_entry_id IS NULL
                    OR NOT EXISTS (
                        SELECT 1 FROM log_entry_rows le
                        WHERE le.loop_id = l.id AND le.id > NEW.fork_through_log_entry_id
                    )
                )
                AND l.status IN (200, 413, 429, 499, 500, 504, 508)
                THEN l.terminal_result ELSE '{"status":200}' END
    FROM loops l
    WHERE l.session_id = COALESCE(NEW.fork_source_session_id, NEW.parent_session_id)
      AND (
          NEW.fork_through_log_entry_id IS NULL
          OR EXISTS (
              SELECT 1 FROM log_entry_rows le
              WHERE le.loop_id = l.id AND le.id <= NEW.fork_through_log_entry_id
          )
      )
    ORDER BY l.id;

    -- A forked loop is a new durable resource: a failure result identifies the branch loop.
    UPDATE loops
    SET terminal_result = json_set(terminal_result, '$.problem.instance', 'ops://' || NEW.name || '/' || sequence)
    WHERE session_id = NEW.id
      AND json_extract(terminal_result, '$.problem.instance') =
          'ops://' || (SELECT name FROM sessions WHERE id = COALESCE(NEW.fork_source_session_id, NEW.parent_session_id)) || '/' || sequence;

    -- Turns, loop remapped. Model calls, admission rows and provider requests stay with the
    -- source ({§machine-processes}), while any `assistantRaw.wire` continuity metadata needed
    -- for provider replay rides onto the forked turn's packet (#1695).
    INSERT INTO turns (
        id, loop_id, sequence, timestamp, producer, kind, status, completed_at,
        usage_curation_budget, packet, finish_reason, model, meta
    )
    SELECT MAX(COALESCE((SELECT MAX(id) FROM turns), 0), COALESCE((SELECT seq FROM entity_sequences WHERE name = 'turns'), 0)) + ROW_NUMBER() OVER (ORDER BY t.id),
           nl.id, t.sequence, t.timestamp, t.producer, t.kind, t.status,
           COALESCE(t.completed_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
           t.usage_curation_budget,
           CASE
               WHEN t.packet IS NOT NULL
                AND json_type(t.packet, '$.assistant') = 'object'
                AND json_type(t.packet, '$.assistantRaw') = 'null'
                AND EXISTS (
                    SELECT 1
                    FROM inference_calls ic
                    JOIN turn_attempts a ON a.model_call_id = ic.id AND a.accepted = 1
                    JOIN model_call_responses r ON r.id = ic.id
                    WHERE ic.turn_id = t.id AND ic.kind = 'emission'
                      AND json_type(r.response, '$.assistantRaw.wire') = 'object'
                )
               THEN json_set(
                   t.packet,
                   '$.assistantRaw',
                   (
                       SELECT json_object(
                           'content', COALESCE(json_extract(r.response, '$.assistantRaw.content'), ''),
                           'wire', json(r.response -> '$.assistantRaw.wire')
                       )
                       FROM inference_calls ic
                       JOIN turn_attempts a ON a.model_call_id = ic.id AND a.accepted = 1
                       JOIN model_call_responses r ON r.id = ic.id
                       WHERE ic.turn_id = t.id AND ic.kind = 'emission'
                       ORDER BY ic.sequence DESC LIMIT 1
                   )
               )
               ELSE t.packet
           END,
           t.finish_reason, t.model, t.meta
    FROM turns t
    JOIN loops ol ON ol.id = t.loop_id
    JOIN loops nl ON nl.session_id = NEW.id AND nl.sequence = ol.sequence
    WHERE ol.session_id = COALESCE(NEW.fork_source_session_id, NEW.parent_session_id)
      AND (
          NEW.fork_through_log_entry_id IS NULL
          OR EXISTS (
              SELECT 1 FROM log_entry_rows le
              WHERE le.turn_id = t.id AND le.id <= NEW.fork_through_log_entry_id
          )
      )
    ORDER BY t.id;

    -- {§packet}: a turn's composition is copied; the items are shared in contents.
    INSERT INTO turn_sections (turn_id, position, name, slot, header, weight)
    SELECT nt.id, ts.position, ts.name, ts.slot, ts.header, ts.weight
    FROM turn_sections ts
    JOIN turns ot ON ot.id = ts.turn_id
    JOIN loops ol ON ol.id = ot.loop_id
    JOIN loops nl ON nl.session_id = NEW.id AND nl.sequence = ol.sequence
    JOIN turns nt ON nt.loop_id = nl.id AND nt.sequence = ot.sequence
    WHERE ol.session_id = COALESCE(NEW.fork_source_session_id, NEW.parent_session_id);

    INSERT INTO turn_section_items (turn_id, section, position, content_id)
    SELECT nt.id, tsi.section, tsi.position, tsi.content_id
    FROM turn_section_items tsi
    JOIN turns ot ON ot.id = tsi.turn_id
    JOIN loops ol ON ol.id = ot.loop_id
    JOIN loops nl ON nl.session_id = NEW.id AND nl.sequence = ol.sequence
    JOIN turns nt ON nt.loop_id = nl.id AND nt.sequence = ot.sequence
    WHERE ol.session_id = COALESCE(NEW.fork_source_session_id, NEW.parent_session_id);

    INSERT INTO turn_assistant_replays (turn_id, section_name, content_id)
    SELECT nt.id, tar.section_name, tar.content_id
    FROM turn_assistant_replays tar
    JOIN turns ot ON ot.id = tar.turn_id
    JOIN loops ol ON ol.id = ot.loop_id
    JOIN loops nl ON nl.session_id = NEW.id AND nl.sequence = ol.sequence
    JOIN turns nt ON nt.loop_id = nl.id AND nt.sequence = ot.sequence
    WHERE ol.session_id = COALESCE(NEW.fork_source_session_id, NEW.parent_session_id);

    INSERT INTO turn_source_rows (turn_id, kind, sequence, content_id, deep_hash, payloads_purged_at)
    SELECT nt.id, s.kind, s.sequence, s.content_id, s.deep_hash, s.payloads_purged_at
    FROM turn_source_rows s
    JOIN turns ot ON ot.id = s.turn_id
    JOIN loops ol ON ol.id = ot.loop_id
    JOIN loops nl ON nl.session_id = NEW.id AND nl.sequence = ol.sequence
    JOIN turns nt ON nt.loop_id = nl.id AND nt.sequence = ot.sequence
    WHERE ol.session_id = COALESCE(NEW.fork_source_session_id, NEW.parent_session_id);

    -- Log rows: durable events with their attribution, as inherited history. Each copied row
    -- passes through the log's own triggers exactly as the original did.
    -- {§methods-invocation} A copied stream observation keeps the publication it records, so it still names its execution.
    INSERT INTO log_entry_rows (
        id, session_id, loop_id, turn_id, sequence, at, origin, source, ambient_event_id, subscription_publication_id, inherited_history,
        op, signal, scheme, username, password, hostname, port, pathname, query, fragment,
        lineMarker, tx_content_id, mimetype_tx, rx_content_id, mimetype_rx, status_rx, native_content_hash,
        weight, state, outcome, attrs, initial_folded, patch_content_id, payloads_purged_at
    )
    SELECT MAX(COALESCE((SELECT MAX(id) FROM log_entry_rows), 0), COALESCE((SELECT seq FROM entity_sequences WHERE name = 'log_entry_rows'), 0)) + ROW_NUMBER() OVER (ORDER BY e.id),
           NEW.id, nl.id, nt.id, e.sequence, e.at, e.origin, e.source, e.ambient_event_id, e.subscription_publication_id, 1,
           e.op, e.signal, e.scheme, e.username, e.password, e.hostname, e.port, e.pathname, e.query, e.fragment,
           e.lineMarker, e.tx_content_id, e.mimetype_tx, e.rx_content_id, e.mimetype_rx, e.status_rx, e.native_content_hash,
           e.weight, e.state, e.outcome, e.attrs, e.initial_folded, e.patch_content_id, e.payloads_purged_at
    FROM log_entry_rows e
    JOIN turns ot ON ot.id = e.turn_id
    JOIN loops ol ON ol.id = e.loop_id
    JOIN loops nl ON nl.session_id = NEW.id AND nl.sequence = ol.sequence
    JOIN turns nt ON nt.loop_id = nl.id AND nt.sequence = ot.sequence
    WHERE e.session_id = COALESCE(NEW.fork_source_session_id, NEW.parent_session_id)
      AND (NEW.fork_through_log_entry_id IS NULL OR e.id <= NEW.fork_through_log_entry_id)
    ORDER BY e.id;

    -- Current projection: membership and folded intervals, reconstructed at fork_through_log_entry_id when cut.
    UPDATE log_entry_projections
    SET active = source.active,
        folded = source.folded
    FROM (
        SELECT ne.id AS log_entry_id,
               CASE WHEN NEW.fork_through_log_entry_id IS NULL THEN op.active
                    ELSE COALESCE(
                        (SELECT ef.active_after FROM log_curation_effects ef
                         WHERE ef.target_log_entry_id = oe.id
                           AND ef.operation_log_entry_id <= NEW.fork_through_log_entry_id
                         ORDER BY ef.operation_log_entry_id DESC LIMIT 1),
                        (SELECT ef.active_before FROM log_curation_effects ef
                         WHERE ef.target_log_entry_id = oe.id
                           AND ef.operation_log_entry_id > NEW.fork_through_log_entry_id
                         ORDER BY ef.operation_log_entry_id ASC LIMIT 1),
                        op.active
                    )
               END AS active,
               CASE WHEN NEW.fork_through_log_entry_id IS NULL THEN op.folded
                    ELSE COALESCE(
                        (SELECT ef.folded_after FROM log_curation_effects ef
                         WHERE ef.target_log_entry_id = oe.id
                           AND ef.operation_log_entry_id <= NEW.fork_through_log_entry_id
                         ORDER BY ef.operation_log_entry_id DESC LIMIT 1),
                        (SELECT ef.folded_before FROM log_curation_effects ef
                         WHERE ef.target_log_entry_id = oe.id
                           AND ef.operation_log_entry_id > NEW.fork_through_log_entry_id
                         ORDER BY ef.operation_log_entry_id ASC LIMIT 1),
                        op.folded
                    )
               END AS folded
        FROM log_entries oe
        JOIN log_entry_projections op ON op.log_entry_id = oe.id
        JOIN turns ot ON ot.id = oe.turn_id
        JOIN loops ol ON ol.id = oe.loop_id
        JOIN loops nl ON nl.session_id = NEW.id AND nl.sequence = ol.sequence
        JOIN turns nt ON nt.loop_id = nl.id AND nt.sequence = ot.sequence
        JOIN log_entries ne ON ne.turn_id = nt.id AND ne.sequence = oe.sequence
        WHERE oe.session_id = COALESCE(NEW.fork_source_session_id, NEW.parent_session_id)
          AND (NEW.fork_through_log_entry_id IS NULL OR oe.id <= NEW.fork_through_log_entry_id)
    ) AS source
    WHERE log_entry_projections.log_entry_id = source.log_entry_id;

    -- Curation effects: both identities belong to the copied history, by construction of the join.
    INSERT INTO log_curation_effects (
        operation_log_entry_id, target_log_entry_id,
        active_before, active_after, folded_before, folded_after
    )
    SELECT nop.id, ntg.id, ef.active_before, ef.active_after, ef.folded_before, ef.folded_after
    FROM log_curation_effects ef
    JOIN log_entries oop ON oop.id = ef.operation_log_entry_id
    JOIN turns oopt ON oopt.id = oop.turn_id
    JOIN loops oopl ON oopl.id = oop.loop_id
    JOIN loops nopl ON nopl.session_id = NEW.id AND nopl.sequence = oopl.sequence
    JOIN turns nopt ON nopt.loop_id = nopl.id AND nopt.sequence = oopt.sequence
    JOIN log_entries nop ON nop.turn_id = nopt.id AND nop.sequence = oop.sequence
    JOIN log_entries otg ON otg.id = ef.target_log_entry_id
    JOIN turns otgt ON otgt.id = otg.turn_id
    JOIN loops otgl ON otgl.id = otg.loop_id
    JOIN loops ntgl ON ntgl.session_id = NEW.id AND ntgl.sequence = otgl.sequence
    JOIN turns ntgt ON ntgt.loop_id = ntgl.id AND ntgt.sequence = otgt.sequence
    JOIN log_entries ntg ON ntg.turn_id = ntgt.id AND ntg.sequence = otg.sequence
    WHERE oop.session_id = COALESCE(NEW.fork_source_session_id, NEW.parent_session_id)
      AND (
          NEW.fork_through_log_entry_id IS NULL
          OR (oop.id <= NEW.fork_through_log_entry_id AND otg.id <= NEW.fork_through_log_entry_id)
      )
    ORDER BY ef.operation_log_entry_id, ef.target_log_entry_id;

    -- Named scratch under the source's authority becomes the branch's; a live producer cannot be
    -- cloned ({§machine-processes}). Version defaults to 0.
    INSERT INTO entries (id, workspace_id, scheme, authority, pathname, attributes)
    SELECT MAX(COALESCE((SELECT MAX(id) FROM entries), 0), COALESCE((SELECT seq FROM entity_sequences WHERE name = 'entries'), 0)) + ROW_NUMBER() OVER (ORDER BY e.id),
           NEW.workspace_id, e.scheme, NEW.name, e.pathname, e.attributes
    FROM entries e
    WHERE e.workspace_id = NEW.workspace_id
      AND e.authority = (SELECT name FROM sessions WHERE id = COALESCE(NEW.fork_source_session_id, NEW.parent_session_id))
      AND e.scheme = 'session'
      AND NOT EXISTS (SELECT 1 FROM entry_channels c WHERE c.entry_id = e.id AND c.state IN ('active', 'passive'))
    ORDER BY e.id;

    INSERT INTO entry_channels (entry_id, name, content, mimetype, weight, content_hash, deep_hash, state, producer_result)
    SELECT ne.id, c.name, c.content, c.mimetype, c.weight, c.content_hash, c.deep_hash, c.state, c.producer_result
    FROM entry_channels c
    JOIN entries oe ON oe.id = c.entry_id
    JOIN entries ne ON ne.workspace_id = oe.workspace_id AND ne.scheme = oe.scheme
                   AND ne.pathname = oe.pathname AND ne.authority = NEW.name
    WHERE oe.workspace_id = NEW.workspace_id
      AND oe.authority = (SELECT name FROM sessions WHERE id = COALESCE(NEW.fork_source_session_id, NEW.parent_session_id))
      AND oe.scheme = 'session'
      AND NOT EXISTS (SELECT 1 FROM entry_channels a WHERE a.entry_id = oe.id AND a.state IN ('active', 'passive'));
END;

-- PREP: fork_resolve_anchor
SELECT e.id, e.origin, e.source, e.op, e.state, e.status_rx, e.attrs,
       CASE WHEN e.status_rx < 400 AND json_type(e.attrs, '$.stream') = 'text' THEN (
           SELECT COUNT(*)
           FROM subscriptions s
           JOIN entries en ON en.id = s.entry_id
           WHERE s.session_id = $session_id
             AND s.closed_at IS NULL
             AND en.scheme || '://' || en.authority || en.pathname = json_extract(e.attrs, '$.stream')
       ) ELSE 0 END AS open_stream_count
FROM loops l
JOIN turns t ON t.loop_id = l.id AND t.sequence = $turn_seq
JOIN log_entry_rows e ON e.turn_id = t.id AND e.sequence = $sequence
WHERE l.session_id = $session_id AND l.sequence = $loop_seq;

-- PREP: fork_entry_before_anchor
SELECT COALESCE(MAX(e.id), 0) AS through_id
FROM log_entry_rows e
WHERE e.session_id = $session_id AND e.id < $anchor_id;

-- PREP: fork_session_quiescent
SELECT
    (SELECT COUNT(*) FROM loops l WHERE l.session_id = $session_id AND l.status IN (100, 102, 202)) AS active_loops,
    (SELECT COUNT(*) FROM subscriptions s WHERE s.session_id = $session_id AND s.closed_at IS NULL) AS open_streams;
