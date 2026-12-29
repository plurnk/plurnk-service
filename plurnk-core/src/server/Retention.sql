-- Retention ({§content-store}): the operator's policy over what the database keeps, as set
-- statements run by Retention on the daemon's cadence and at shutdown. Packet compositions and
-- payloads expire independently of durable identities, decisions and accounting.

-- INIT: turn_sections_retire_replay
DROP TRIGGER IF EXISTS turn_sections_retire_replay;
CREATE TRIGGER turn_sections_retire_replay
AFTER DELETE ON turn_sections
BEGIN
    DELETE FROM turn_assistant_replays
    WHERE turn_id = OLD.turn_id
      AND NOT EXISTS (SELECT 1 FROM turn_sections ts WHERE ts.turn_id = OLD.turn_id);
    UPDATE turns
    SET packet = json_remove(packet, '$.assistantReplay')
    WHERE id = OLD.turn_id
      AND packet IS NOT NULL
      AND json_type(packet, '$.assistantReplay') IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM turn_sections ts WHERE ts.turn_id = OLD.turn_id);
END;

-- INIT: inference_payload_retirement
DROP TRIGGER IF EXISTS inference_payload_retirement;
CREATE TRIGGER inference_payload_retirement
AFTER UPDATE OF payloads_retired_at ON inference_calls
BEGIN
    UPDATE turns
    SET packet = json_set(
        packet,
        '$.assistantRaw',
        json_object(
            'content', COALESCE((SELECT json_extract(r.response, '$.assistantRaw.content') FROM model_call_responses r WHERE r.id = NEW.id), ''),
            'wire', json((SELECT r.response -> '$.assistantRaw.wire' FROM model_call_responses r WHERE r.id = NEW.id))
        )
    )
    WHERE id = NEW.turn_id
      AND packet IS NOT NULL
      AND json_type(packet, '$.assistantRaw') = 'null'
      AND EXISTS (
          SELECT 1 FROM model_call_responses r
          JOIN turn_attempts a ON a.model_call_id = r.id AND a.accepted = 1
          WHERE r.id = NEW.id AND json_type(r.response, '$.assistantRaw.wire') = 'object'
      );
    DELETE FROM model_call_responses WHERE id = NEW.id;
    UPDATE provider_requests SET evidence = NULL
    WHERE inference_call_id = NEW.id AND evidence IS NOT NULL;
END;

-- PREP: retention_retire_packets
-- A completed turn older than the policy — beyond the newest $keep_turns completed packet-bearing
-- turns daemon-wide (or within $workspace_id), or completed more than $keep_ms before $now_ms —
-- loses its packet composition. The turn, its bag, its log rows and its accounting stay; -1 on both disables.
WITH ranked AS MATERIALIZED (
    SELECT t.id, t.completed_at,
           row_number() OVER (ORDER BY t.id DESC) AS ordinal
    FROM turns t
    JOIN loops l ON l.id = t.loop_id
    JOIN sessions s ON s.id = l.session_id
    WHERE ($keep_turns >= 0 OR $keep_ms >= 0)
      AND t.completed_at IS NOT NULL
      AND t.packet IS NOT NULL
      AND ($workspace_id IS NULL OR s.workspace_id = $workspace_id)
)
DELETE FROM turn_sections
WHERE ($keep_turns >= 0 OR $keep_ms >= 0)
  AND turn_id IN (
      SELECT id FROM ranked
      WHERE ($keep_turns >= 0 AND ordinal > $keep_turns)
         OR ($keep_ms >= 0 AND unixepoch(completed_at) * 1000 < $now_ms - $keep_ms)
  );

-- PREP: retention_retire_responses
-- Rank logical calls daemon-wide (or within $workspace_id), not per loop. Already retired calls
-- retain their place in that chronology; failed-only captures count too. Open work never expires.
WITH ranked AS MATERIALIZED (
    SELECT ic.id, ic.state, t.completed_at, ic.payloads_retired_at,
           row_number() OVER (ORDER BY t.id DESC, ic.sequence DESC) AS ordinal
    FROM inference_calls ic JOIN turns t ON t.id = ic.turn_id
    WHERE ($keep_turns >= 0 OR $keep_ms >= 0)
      AND ($workspace_id IS NULL OR ic.workspace_id = $workspace_id)
      AND (ic.payloads_retired_at IS NOT NULL
           OR EXISTS (SELECT 1 FROM model_call_responses r WHERE r.id = ic.id)
           OR EXISTS (SELECT 1 FROM provider_requests pr WHERE pr.inference_call_id = ic.id AND pr.evidence IS NOT NULL))
)
UPDATE inference_calls SET payloads_retired_at = strftime('%Y-%m-%dT%H:%M:%fZ', $now_ms / 1000.0, 'unixepoch')
WHERE id IN (
    SELECT id FROM ranked
    WHERE payloads_retired_at IS NULL AND state <> 'pending' AND completed_at IS NOT NULL
      AND (($keep_turns >= 0 AND ordinal > $keep_turns)
        OR ($keep_ms >= 0 AND unixepoch(completed_at) * 1000 < $now_ms - $keep_ms))
)
AND NOT EXISTS (SELECT 1 FROM provider_requests pr WHERE pr.inference_call_id = inference_calls.id AND pr.state = 'pending');

-- PREP: retention_collect_consumed_ambient_events
-- {§content-store} {§storage-quota} Delete consumed workspace mutation ambient events that every model
-- session in the workspace has already advanced past (`ambient_event_cursor >= id`) under quota pressure (#1713).
DELETE FROM ambient_events
WHERE kind <> 'reply'
  AND ($workspace_id IS NULL OR workspace_id = $workspace_id)
  AND NOT EXISTS (
      SELECT 1
      FROM sessions s
      WHERE s.workspace_id = ambient_events.workspace_id
        AND s.origin = 'model'
        AND s.ambient_event_cursor < ambient_events.id
  )
  AND NOT EXISTS (
      SELECT 1
      FROM loops l
      JOIN sessions s ON s.id = l.session_id
      WHERE s.workspace_id = ambient_events.workspace_id
        AND l.status = 102
        AND s.ambient_event_cursor < ambient_events.id
  );

-- PREP: retention_collect_stream_segments
-- {§stream} {§content-store}: candidate segmented channels whose sealed head segments may rotate by byte cap, age, or quota pressure.
SELECT ec.entry_id, ec.name, ec.first_line, ec.lines, ec.retained_bytes, ec.weight, ec.state,
       s.seq, s.start_line, s.lines AS seg_lines, s.bytes AS seg_bytes, s.created_at, s.content,
       (SELECT MAX(tail.seq) FROM entry_channel_segments tail WHERE tail.entry_id = ec.entry_id AND tail.name = ec.name) AS max_seq
FROM entry_channel_rows ec
JOIN entries e ON e.id = ec.entry_id
JOIN entry_channel_segments s ON s.entry_id = ec.entry_id AND s.name = ec.name
WHERE ec.segmented = 1
  AND ($only_settled = 0 OR ec.state != 'active')
  AND ($workspace_id IS NULL OR e.workspace_id = $workspace_id)
ORDER BY s.created_at ASC, ec.entry_id ASC, ec.name ASC, s.seq ASC;

-- PREP: retention_collect_derivations
-- A derivation no channel, turn source, or log row cites is transient data; its symbols cascade
-- and derivations_delete_fts drops its full-text shadow.
DELETE FROM derivations
WHERE NOT EXISTS (SELECT 1 FROM entry_channel_rows c WHERE c.deep_hash = derivations.deep_hash)
  AND NOT EXISTS (SELECT 1 FROM turn_source_rows s WHERE s.deep_hash = derivations.deep_hash)
  AND NOT EXISTS (SELECT 1 FROM log_entry_rows le WHERE le.deep_hash = derivations.deep_hash);

-- PREP: retention_collect_contents
-- {§content-store} {§packet}: a body no channel, turn source, packet section item, log row, or derivation holds is transient data.
-- Runs after the collectors above, which release what they held.
DELETE FROM contents
WHERE NOT EXISTS (SELECT 1 FROM entry_channel_rows r WHERE r.content_id = contents.id)
  AND NOT EXISTS (SELECT 1 FROM turn_source_rows s WHERE s.content_id = contents.id)
  AND NOT EXISTS (SELECT 1 FROM turn_section_items tsi WHERE tsi.content_id = contents.id)
  AND NOT EXISTS (SELECT 1 FROM turn_assistant_replays tar WHERE tar.content_id = contents.id)
  AND NOT EXISTS (SELECT 1 FROM log_entry_rows le WHERE le.tx_content_id = contents.id)
  AND NOT EXISTS (SELECT 1 FROM log_entry_rows le WHERE le.rx_content_id = contents.id)
  AND NOT EXISTS (SELECT 1 FROM log_entry_rows le WHERE le.patch_content_id = contents.id)
  AND NOT EXISTS (SELECT 1 FROM derivations d WHERE d.content_id = contents.id);

-- PREP: retention_collect_native_contents
-- {§content-store}: curation flags never determine evidence ownership.
DELETE FROM native_contents
WHERE hash NOT IN (
      SELECT native_content_hash FROM log_entry_rows WHERE native_content_hash IS NOT NULL
      UNION
      SELECT json_extract(a.value, '$.contentHash') FROM log_entries le,
          json_each(CASE WHEN le.mimetype_rx = 'application/json' THEN le.rx ELSE '{}' END, '$.attachments') a
      WHERE le.mimetype_rx = 'application/json' AND json_type(a.value, '$.contentHash') = 'text'
      UNION
      SELECT json_extract(a.value, '$.contentHash') FROM loop_messages m, json_each(m.evidence, '$.attachments') a
      WHERE json_type(a.value, '$.contentHash') = 'text'
      UNION
      SELECT json_extract(a.value, '$.contentHash') FROM turns t, json_each(t.packet, '$.attachments') a
      WHERE json_type(a.value, '$.contentHash') = 'text'
  );

-- {§content-store} The daemon keeps its own file healthy: freed pages go back to the OS.

-- PREP: retention_auto_vacuum_mode
PRAGMA auto_vacuum;

-- EXEC: retention_convert_incremental
-- An auto_vacuum setter acts when SQLite PREPARES it, so a prepared setter would change the mode
-- of whichever VACUUM runs next; executed here it pairs with its own VACUUM, which applies it.
PRAGMA auto_vacuum = INCREMENTAL;
VACUUM;

-- EXEC: retention_convert_none
PRAGMA auto_vacuum = NONE;
VACUUM;

-- PREP: retention_page_counts
SELECT (SELECT page_count FROM pragma_page_count()) AS pages,
       (SELECT freelist_count FROM pragma_freelist_count()) AS free,
       (SELECT page_size FROM pragma_page_size()) AS pageSize;

-- PREP: retention_incremental_vacuum
PRAGMA incremental_vacuum;

-- PREP: retention_evict_host_cached_entries
-- {§host-resource-cache} Evict legacy tenant rows for host-backed read-only projections
-- (`skill://plurnk/**` and host-configured local `PLURNK_SKILLS_<alias>`) during startup storage
-- preparation so upgraded databases reclaim those bytes immediately without per-workspace FIND (#1712, #1840).
DELETE FROM entries
WHERE workspace_id IN (SELECT id FROM workspaces)
  AND scheme = 'skill'
  AND authority IN (SELECT value FROM json_each($authorities));

-- PREP: retention_evict_entry_derivations
-- {§content-store} {§storage-quota} Clear reproducible entry-channel derivation pointers under quota pressure.
UPDATE entry_channel_rows
SET deep_hash = NULL
WHERE deep_hash IS NOT NULL
  AND ($workspace_id IS NULL OR entry_id IN (SELECT id FROM entries WHERE workspace_id = $workspace_id));

-- PREP: retention_evict_log_derivations
-- {§content-store} {§storage-quota} Clear reproducible log derivation pointers under quota pressure.
UPDATE log_entry_rows
SET deep_hash = NULL
WHERE deep_hash IS NOT NULL
  AND ($workspace_id IS NULL OR session_id IN (SELECT id FROM sessions WHERE workspace_id = $workspace_id));

-- PREP: retention_evict_turn_source_derivations
-- {§content-store} {§storage-quota} Clear reproducible turn-source derivation pointers under quota pressure.
UPDATE turn_source_rows
SET deep_hash = NULL
WHERE deep_hash IS NOT NULL
  AND ($workspace_id IS NULL OR turn_id IN (
      SELECT t.id
      FROM turns t
      JOIN loops l ON l.id = t.loop_id
      JOIN sessions s ON s.id = l.session_id
      WHERE s.workspace_id = $workspace_id
  ));

-- PREP: retention_purge_log_bin
-- {§content-store} {§storage-quota} Purge payloads of oldest-killed retired (active=0) log rows on completed turns
-- in FIFO kill order (using log_curation_effects kill sequence, then id), pointing content FKs to the shared empty row (#1713).
UPDATE log_entry_rows
SET payloads_purged_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
    tx_content_id = (SELECT id FROM contents WHERE hash = sha256('')),
    rx_content_id = (SELECT id FROM contents WHERE hash = sha256('')),
    patch_content_id = NULL,
    native_content_hash = NULL,
    deep_hash = NULL
WHERE id IN (
    SELECT le.id
    FROM log_entry_rows le
    JOIN log_entry_projections p ON p.log_entry_id = le.id
    JOIN turns t ON t.id = le.turn_id
    JOIN loops l ON l.id = le.loop_id
    JOIN sessions s ON s.id = le.session_id
    WHERE le.payloads_purged_at IS NULL
      AND p.active = 0
      AND t.completed_at IS NOT NULL
      AND (l.status <> 102 OR le.id <= l.notice_log_cursor)
      AND ($workspace_id IS NULL OR s.workspace_id = $workspace_id)
    ORDER BY COALESCE(
        (SELECT MAX(c.operation_log_entry_id) FROM log_curation_effects c
         WHERE c.target_log_entry_id = le.id AND c.active_after = 0),
        le.id
    ) ASC, le.id ASC
    LIMIT $limit
);

-- PREP: retention_purge_turn_source_bin
-- {§content-store} {§storage-quota} Purge ops/reasoning turn-source payloads whose completed turns have
-- zero remaining active non-emission log rows, ordered oldest-turn first (#1713).
UPDATE turn_source_rows
SET content_id = (SELECT id FROM contents WHERE hash = sha256('')),
    deep_hash = NULL,
    payloads_purged_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE (turn_id, kind, sequence) IN (
    SELECT ts.turn_id, ts.kind, ts.sequence
    FROM turn_source_rows ts
    JOIN turns t ON t.id = ts.turn_id
    JOIN loops l ON l.id = t.loop_id
    JOIN sessions s ON s.id = l.session_id
    WHERE ts.payloads_purged_at IS NULL
      AND ts.kind IN ('ops', 'reasoning')
      AND t.completed_at IS NOT NULL
      AND ($workspace_id IS NULL OR s.workspace_id = $workspace_id)
      AND NOT EXISTS (
          SELECT 1
          FROM log_entry_rows le
          JOIN log_entry_projections p ON p.log_entry_id = le.id
          WHERE le.turn_id = ts.turn_id
            AND p.active = 1
            AND COALESCE(json_extract(le.attrs, '$.kind'), '') <> 'emission'
      )
    ORDER BY t.id ASC, ts.kind ASC, ts.sequence ASC
    LIMIT $limit
);

-- PREP: retention_ensure_empty_content
-- {§content-store} Lazily ensure the shared zero-byte tombstone content row exists before purging bin payloads (#1713).
INSERT INTO contents (hash, content) VALUES (sha256(''), '')
ON CONFLICT (hash) DO NOTHING;

-- PREP: retention_purge_retired_turn_packets
-- {§content-store} {§storage-quota} Strip heavy assistant/assistantRaw payloads from completed turns'
-- packet JSON once their turn_sections are retired and all non-emission log rows on the turn have been retired (#1713).
UPDATE turns
SET packet = json_remove(packet, '$.assistant', '$.assistantRaw', '$.assistantReplay')
WHERE completed_at IS NOT NULL
  AND packet IS NOT NULL
  AND (
      json_type(packet, '$.assistant') IS NOT NULL
      OR json_type(packet, '$.assistantRaw') IS NOT NULL
      OR json_type(packet, '$.assistantReplay') IS NOT NULL
  )
  AND NOT EXISTS (SELECT 1 FROM turn_sections ts WHERE ts.turn_id = turns.id)
  AND NOT EXISTS (
      SELECT 1
      FROM log_entry_rows le
      JOIN log_entry_projections p ON p.log_entry_id = le.id
      WHERE le.turn_id = turns.id
        AND p.active = 1
        AND COALESCE(json_extract(le.attrs, '$.kind'), '') <> 'emission'
  )
  AND ($workspace_id IS NULL OR loop_id IN (
      SELECT l.id
      FROM loops l
      JOIN sessions s ON s.id = l.session_id
      WHERE s.workspace_id = $workspace_id
  ));

-- PREP: retention_optimize_fts
-- {§content-store} Compact FTS5 inverted-index segments fully on pressure or explicit reclamation.
INSERT INTO derivation_fts (derivation_fts) VALUES ('optimize');

-- PREP: retention_merge_fts
-- {§content-store} Bounded incremental FTS5 merge during routine unlimited retention sweeps.
INSERT INTO derivation_fts (derivation_fts, rank) VALUES ('merge', 64);
-- PREP: retention_wal_truncate
-- {§content-store} Reclaiming pages while the WAL stays at its high-water mark is half the
-- job. With a reader still attached this reports busy and truncates on a later pass, never blocks.
PRAGMA wal_checkpoint(TRUNCATE);
