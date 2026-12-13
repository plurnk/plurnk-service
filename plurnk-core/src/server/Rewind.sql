-- Point-in-time session history rewind ({§log-wire-format} {§acp-overview} #1728).

-- PREP: rewind_open_subscriptions_after
SELECT DISTINCT s.id, en.scheme
FROM subscriptions s
JOIN entries en ON en.id = s.entry_id
JOIN log_entry_rows le ON le.session_id = s.session_id
JOIN turns t ON t.id = le.turn_id
JOIN loops l ON l.id = t.loop_id
WHERE s.session_id IS NOT NULL
  AND s.session_id = $session_id
  AND s.closed_at IS NULL
  AND le.id > $through_id
  AND (
      s.source = 'log:///' || l.sequence || '/' || t.sequence || '/' || le.sequence || '/' || COALESCE(le.op, '')
      OR (
          json_type(le.attrs, '$.stream') = 'text'
          AND en.scheme || '://' || en.authority || en.pathname = json_extract(le.attrs, '$.stream')
      )
  );

-- PREP: rewind_spawned_children_after
SELECT DISTINCT child.id
FROM sessions child
JOIN log_entry_rows le ON le.session_id = child.parent_session_id
WHERE child.parent_session_id = $session_id
  AND child.origin = 'model'
  AND le.id > $through_id
  AND le.op IN ('work', 'fork')
  AND le.status_rx < 400
  AND json_type(le.attrs, '$.delivered') IS NULL
  AND json_extract(le.attrs, '$.session') = 'session://' || child.name;

-- PREP: rewind_has_entries_after
SELECT EXISTS (
    SELECT 1
    FROM log_entry_rows
    WHERE session_id = $session_id
      AND id > $through_id
) AS present;

-- TX: rewind_truncate_history
UPDATE sessions
SET rewinding_through_log_entry_id = $through_id
WHERE id = $session_id;

UPDATE log_entry_projections
SET active = restored.next_active
FROM (
    SELECT le.id AS log_entry_id,
           CASE
               WHEN le.payloads_purged_at IS NOT NULL THEN 0
               ELSE COALESCE(
                   (SELECT ef.active_after FROM log_curation_effects ef
                    WHERE ef.target_log_entry_id = le.id
                      AND ef.operation_log_entry_id <= $through_id
                    ORDER BY ef.operation_log_entry_id DESC LIMIT 1),
                   (SELECT ef.active_before FROM log_curation_effects ef
                    WHERE ef.target_log_entry_id = le.id
                      AND ef.operation_log_entry_id > $through_id
                    ORDER BY ef.operation_log_entry_id ASC LIMIT 1),
                   p.active
               )
           END AS next_active
    FROM log_entry_rows le
    JOIN log_entry_projections p ON p.log_entry_id = le.id
    WHERE le.session_id = $session_id
      AND le.id <= $through_id
) AS restored
WHERE log_entry_projections.log_entry_id = restored.log_entry_id
  AND log_entry_projections.active != restored.next_active;

UPDATE log_entry_projections
SET folded = restored.next_folded
FROM (
    SELECT le.id AS log_entry_id,
           COALESCE(
               (SELECT ef.folded_after FROM log_curation_effects ef
                WHERE ef.target_log_entry_id = le.id
                  AND ef.operation_log_entry_id <= $through_id
                ORDER BY ef.operation_log_entry_id DESC LIMIT 1),
               (SELECT ef.folded_before FROM log_curation_effects ef
                WHERE ef.target_log_entry_id = le.id
                  AND ef.operation_log_entry_id > $through_id
                ORDER BY ef.operation_log_entry_id ASC LIMIT 1),
               p.folded
           ) AS next_folded
    FROM log_entry_rows le
    JOIN log_entry_projections p ON p.log_entry_id = le.id
    WHERE le.session_id = $session_id
      AND le.id <= $through_id
      AND COALESCE(json_extract(le.attrs, '$.kind'), '') != 'emission'
) AS restored
WHERE log_entry_projections.log_entry_id = restored.log_entry_id
  AND json(log_entry_projections.folded) != json(restored.next_folded);

DELETE FROM message_completions
WHERE message_id IN (
    SELECT m.id
    FROM loop_messages m
    JOIN loops l ON l.id = m.loop_id
    WHERE l.session_id = $session_id
      AND (m.log_entry_id IS NULL OR m.log_entry_id > $through_id)
);

DELETE FROM loop_messages
WHERE loop_id IN (SELECT id FROM loops WHERE session_id = $session_id)
  AND (log_entry_id IS NULL OR log_entry_id > $through_id);

DELETE FROM log_entry_rows
WHERE session_id = $session_id
  AND id > $through_id;

UPDATE loop_messages
SET opened_turn_id = NULL,
    opened_sequence = NULL
WHERE opened_turn_id IS NOT NULL
  AND opened_turn_id IN (
      SELECT t.id
      FROM turns t
      JOIN loops l ON l.id = t.loop_id
      WHERE l.session_id = $session_id
  )
  AND NOT EXISTS (
      SELECT 1
      FROM log_entry_rows le
      WHERE le.turn_id = loop_messages.opened_turn_id
        AND le.sequence = loop_messages.opened_sequence
  );

DELETE FROM turns
WHERE loop_id IN (SELECT id FROM loops WHERE session_id = $session_id)
  AND NOT EXISTS (
      SELECT 1
      FROM log_entry_rows le
      WHERE le.turn_id = turns.id
  );

UPDATE loops
SET orphan_source_loop_id = NULL
WHERE session_id = $session_id
  AND orphan_source_loop_id IS NOT NULL
  AND NOT EXISTS (
      SELECT 1
      FROM turns t
      WHERE t.loop_id = loops.orphan_source_loop_id
  );

DELETE FROM loops
WHERE session_id = $session_id
  AND NOT EXISTS (
      SELECT 1
      FROM turns t
      WHERE t.loop_id = loops.id
  );

UPDATE turns
SET status = CASE WHEN status = 102 THEN 200 ELSE status END,
    completed_at = COALESCE(completed_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
WHERE loop_id IN (SELECT id FROM loops WHERE session_id = $session_id)
  AND (completed_at IS NULL OR status = 102);

UPDATE loops
SET status = CASE
        WHEN status NOT IN (200, 413, 429, 499, 500, 504, 508) THEN 200
        WHEN sequence = (SELECT MAX(l2.sequence) FROM loops l2 WHERE l2.session_id = $session_id)
         AND $had_post_cursor_entries = 1 THEN 200
        ELSE status
    END,
    terminal_result = CASE
        WHEN status NOT IN (200, 413, 429, 499, 500, 504, 508) THEN '{"status":200}'
        WHEN sequence = (SELECT MAX(l2.sequence) FROM loops l2 WHERE l2.session_id = $session_id)
         AND $had_post_cursor_entries = 1 THEN '{"status":200}'
        ELSE terminal_result
    END,
    terminated_by = CASE
        WHEN status NOT IN (200, 413, 429, 499, 500, 504, 508) THEN NULL
        WHEN sequence = (SELECT MAX(l2.sequence) FROM loops l2 WHERE l2.session_id = $session_id)
         AND $had_post_cursor_entries = 1 THEN NULL
        ELSE terminated_by
    END,
    terminated_at = COALESCE(terminated_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    wait_poll_at = NULL,
    notice_log_cursor = MIN(notice_log_cursor, $through_id),
    observed_wake_revision = (SELECT wake_revision FROM sessions WHERE id = $session_id)
WHERE session_id = $session_id;

INSERT INTO message_completions (message_id, response_id, status)
SELECT m.id, NULL, 200
FROM loop_messages m
JOIN loops l ON l.id = m.loop_id
WHERE l.session_id = $session_id
  AND NOT EXISTS (SELECT 1 FROM message_completions c WHERE c.message_id = m.id);

UPDATE sessions
SET cancelled_through_sequence = MIN(
        cancelled_through_sequence,
        COALESCE((SELECT MAX(sequence) FROM loops WHERE session_id = $session_id), 0)
    ),
    rewinding_through_log_entry_id = NULL
WHERE id = $session_id;

DELETE FROM ambient_events
WHERE producer_session_id = $session_id
  AND (
      (kind IN ('reply', 'activity') AND source_record_id > $through_id)
      OR (
          kind = 'loop_termination'
          AND NOT EXISTS (
              SELECT 1
              FROM loops l
              WHERE l.id = ambient_events.source_record_id
                AND l.session_id = $session_id
          )
      )
  )
  AND NOT EXISTS (
      SELECT 1
      FROM log_entry_rows other
      WHERE other.ambient_event_id IS NOT NULL
        AND other.ambient_event_id = ambient_events.id
  );
