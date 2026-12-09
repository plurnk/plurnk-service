-- MIGRATE: 39 hidden recycle bin payload purging for curated (active=0) log history
-- Released in 12.4.0 and frozen ({§db-migrations}).
-- {§db-migrations} {§content-store} {§storage-quota} (#1713)
CREATE TEMP TABLE IF NOT EXISTS _support_floor_probe (id INTEGER);
CREATE TEMP TRIGGER _support_floor_guard BEFORE INSERT ON _support_floor_probe
WHEN EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'workspaces')
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'workspaces_project_root')
BEGIN
    SELECT RAISE(ABORT, 'database schema (version ' || (SELECT user_version FROM pragma_user_version) || ') precedes the 8.0.0 support floor (schema version 25); point PLURNK_SERVICE_DB_PATH at a new file or move the database and its -wal and -shm sidecars aside once every daemon holding it has stopped ({§db-migrations})');
END;
INSERT INTO _support_floor_probe (id) VALUES (1);
DROP TABLE _support_floor_probe;

-- Add monotonic payload-purged timestamps on retired log_entry_rows and turn_source_rows.
ALTER TABLE log_entry_rows ADD COLUMN payloads_purged_at TEXT;
ALTER TABLE turn_source_rows ADD COLUMN payloads_purged_at TEXT;

CREATE INDEX log_entry_rows_unpurged_id ON log_entry_rows (session_id, id) WHERE payloads_purged_at IS NULL;
CREATE INDEX turn_source_rows_unpurged_turn ON turn_source_rows (turn_id, kind) WHERE payloads_purged_at IS NULL;
CREATE INDEX turns_completed_with_packet ON turns (loop_id, id) WHERE completed_at IS NOT NULL AND packet IS NOT NULL;

-- Recreate turn_source_rows immutability trigger to allow ONLY monotonic payload purging of
-- completed-turn ops/reasoning sources with zero remaining active non-emission log rows.
DROP TRIGGER IF EXISTS turn_source_rows_immutable;
CREATE TRIGGER turn_source_rows_immutable
BEFORE UPDATE OF turn_id, kind, sequence, content_id, model_call_id ON turn_source_rows
WHEN NOT (
    OLD.payloads_purged_at IS NULL
    AND NEW.payloads_purged_at IS NOT NULL
    AND NEW.turn_id = OLD.turn_id
    AND NEW.kind = OLD.kind
    AND NEW.sequence = OLD.sequence
    AND NEW.model_call_id IS OLD.model_call_id
    AND OLD.kind IN ('ops', 'reasoning')
    AND NEW.content_id = (SELECT id FROM contents WHERE hash = sha256(''))
    AND NEW.deep_hash IS NULL
    AND (SELECT completed_at FROM turns WHERE id = OLD.turn_id) IS NOT NULL
    AND NOT EXISTS (
        SELECT 1
        FROM log_entry_rows le
        JOIN log_entry_projections p ON p.log_entry_id = le.id
        WHERE le.turn_id = OLD.turn_id
          AND p.active = 1
          AND COALESCE(json_extract(le.attrs, '$.kind'), '') <> 'emission'
    )
)
BEGIN
    SELECT RAISE(ABORT, 'turn source evidence is immutable outside monotonic recycle-bin payload purge');
END;

CREATE TRIGGER turn_source_rows_purge_immutable
BEFORE UPDATE OF payloads_purged_at, content_id ON turn_source_rows
WHEN OLD.payloads_purged_at IS NOT NULL
  AND (
      NEW.payloads_purged_at IS NOT OLD.payloads_purged_at
      OR NEW.content_id != OLD.content_id
  )
BEGIN
    SELECT RAISE(ABORT, 'purged turn source payloads are permanently immutable');
END;

-- 2. Monotonic purge trigger allowances on `log_entry_rows` (retired active=0 rows on completed turns only).
DROP TRIGGER IF EXISTS log_entry_rows_immutable_core;
DROP TRIGGER IF EXISTS log_entry_rows_emission_frozen;
DROP TRIGGER IF EXISTS log_entry_rows_emission_shape;

CREATE TRIGGER log_entry_rows_immutable_core
BEFORE UPDATE OF
    session_id, loop_id, turn_id, sequence, at, origin, source, inherited_history, model_call_id,
    op, signal, scheme, username, password, hostname,
    port, pathname, query, fragment, lineMarker, tx_content_id, mimetype_tx, mimetype_rx, initial_folded,
    payloads_purged_at
ON log_entry_rows
WHEN NOT (
    OLD.payloads_purged_at IS NULL
    AND NEW.payloads_purged_at IS NOT NULL
    AND NEW.session_id = OLD.session_id
    AND NEW.loop_id = OLD.loop_id
    AND NEW.turn_id = OLD.turn_id
    AND NEW.sequence = OLD.sequence
    AND NEW.at = OLD.at
    AND NEW.origin = OLD.origin
    AND NEW.source IS OLD.source
    AND NEW.inherited_history = OLD.inherited_history
    AND NEW.model_call_id IS OLD.model_call_id
    AND NEW.op IS OLD.op
    AND NEW.signal IS OLD.signal
    AND NEW.scheme IS OLD.scheme
    AND NEW.username IS OLD.username
    AND NEW.password IS OLD.password
    AND NEW.hostname IS OLD.hostname
    AND NEW.port IS OLD.port
    AND NEW.pathname IS OLD.pathname
    AND NEW.query IS OLD.query
    AND NEW.fragment IS OLD.fragment
    AND NEW.lineMarker IS OLD.lineMarker
    AND NEW.mimetype_tx = OLD.mimetype_tx
    AND NEW.mimetype_rx = OLD.mimetype_rx
    AND NEW.initial_folded = OLD.initial_folded
    AND NEW.tx_content_id = (SELECT id FROM contents WHERE hash = sha256(''))
    AND NEW.rx_content_id = (SELECT id FROM contents WHERE hash = sha256(''))
    AND NEW.patch_content_id IS NULL
    AND NEW.native_content_hash IS NULL
    AND NEW.deep_hash IS NULL
    AND (SELECT completed_at FROM turns WHERE id = OLD.turn_id) IS NOT NULL
    AND EXISTS (SELECT 1 FROM log_entry_projections p WHERE p.log_entry_id = OLD.id AND p.active = 0)
)
BEGIN
    SELECT RAISE(ABORT, 'log_entries core fields are immutable; only lifecycle outcome and derived attachments may change');
END;

CREATE TRIGGER log_entry_rows_purge_immutable
BEFORE UPDATE OF payloads_purged_at, tx_content_id, rx_content_id, patch_content_id, native_content_hash ON log_entry_rows
WHEN OLD.payloads_purged_at IS NOT NULL
  AND (
      NEW.payloads_purged_at IS NOT OLD.payloads_purged_at
      OR NEW.tx_content_id != OLD.tx_content_id
      OR NEW.rx_content_id != OLD.rx_content_id
      OR NEW.patch_content_id IS NOT OLD.patch_content_id
      OR NEW.native_content_hash IS NOT OLD.native_content_hash
  )
BEGIN
    SELECT RAISE(ABORT, 'purged log entry payloads are permanently immutable');
END;

CREATE TRIGGER log_entry_rows_emission_frozen
BEFORE UPDATE OF rx_content_id, status_rx, state, outcome, weight ON log_entry_rows
WHEN json_extract(OLD.attrs, '$.kind') = 'emission'
  AND NOT (
      OLD.payloads_purged_at IS NULL
      AND NEW.payloads_purged_at IS NOT NULL
      AND NEW.status_rx IS OLD.status_rx
      AND NEW.state IS OLD.state
      AND NEW.outcome IS OLD.outcome
      AND NEW.weight = OLD.weight
      AND NEW.rx_content_id = (SELECT id FROM contents WHERE hash = sha256(''))
      AND (SELECT completed_at FROM turns WHERE id = OLD.turn_id) IS NOT NULL
      AND EXISTS (SELECT 1 FROM log_entry_projections p WHERE p.log_entry_id = OLD.id AND p.active = 0)
  )
BEGIN
    SELECT RAISE(ABORT, 'an emission row is frozen');
END;

DROP TRIGGER IF EXISTS log_entry_rows_emission_shape;
CREATE TRIGGER log_entry_rows_emission_shape
BEFORE INSERT ON log_entry_rows
WHEN json_extract(NEW.attrs, '$.kind') = 'emission'
  AND NOT COALESCE((
      NEW.op = 'read'
      AND NEW.origin = '_plurnk'
      AND NEW.source IS NULL
      AND NEW.model_call_id IS NULL
      AND NEW.lineMarker IS NULL
      AND NEW.scheme = 'ops'
      AND NEW.status_rx = 200
      AND NEW.state = 'resolved'
      AND NEW.mimetype_rx = 'application/json'
      AND json(NEW.initial_folded) = json('[[1,-1]]')
      AND (
          (
              NEW.payloads_purged_at IS NULL
              AND json_type((SELECT content FROM contents WHERE id = NEW.rx_content_id), '$.content') = 'text'
              AND length(json_extract((SELECT content FROM contents WHERE id = NEW.rx_content_id), '$.content')) > 0
          )
          OR (
              NEW.inherited_history = 1
              AND NEW.payloads_purged_at IS NOT NULL
          )
      )
      AND NEW.pathname = (
          SELECT '/' || l.sequence || '/' || t.sequence
          FROM turns t JOIN loops l ON l.id = t.loop_id
          WHERE t.id = NEW.turn_id
      )
      AND (SELECT kind FROM turns WHERE id = NEW.turn_id) IN ('inference', 'initialization')
      AND EXISTS (
          SELECT 1 FROM turn_source_rows
          WHERE turn_id = NEW.turn_id AND kind = 'ops' AND sequence = 0
      )
      AND NOT EXISTS (
          SELECT 1 FROM log_entry_rows
          WHERE turn_id = NEW.turn_id AND sequence > NEW.sequence
      )
      AND (
          NEW.inherited_history = 1
          OR NEW.hostname = (SELECT name FROM sessions WHERE id = NEW.session_id)
      )
  ), 0)
BEGIN
    SELECT RAISE(ABORT, 'an emission row is one born-folded _plurnk announcement of its own turn''s admitted ops source');
END;

-- 3. Recreate `turn_sources` and `log_entries` views + INSTEAD OF triggers exposing `payloads_purged_at`.
DROP VIEW IF EXISTS turn_sources;
CREATE VIEW turn_sources AS
SELECT r.turn_id, r.kind, r.sequence,
       c.content AS content,
       r.model_call_id, r.deep_hash, r.payloads_purged_at
FROM turn_source_rows r
LEFT JOIN contents c ON c.id = r.content_id;

CREATE TRIGGER turn_sources_insert
INSTEAD OF INSERT ON turn_sources
BEGIN
    SELECT RAISE(ABORT, 'NOT NULL constraint failed: turn_source_rows.content') WHERE NEW.content IS NULL;
    INSERT INTO contents (hash, content) VALUES (sha256(NEW.content), NEW.content)
    ON CONFLICT (hash) DO NOTHING;
    INSERT INTO turn_source_rows (turn_id, kind, sequence, content_id, model_call_id, deep_hash, payloads_purged_at)
    VALUES (
        NEW.turn_id,
        NEW.kind,
        COALESCE(NEW.sequence, 0),
        (SELECT id FROM contents WHERE hash = sha256(NEW.content)),
        NEW.model_call_id,
        NEW.deep_hash,
        NEW.payloads_purged_at
    );
END;

CREATE TRIGGER turn_sources_update
INSTEAD OF UPDATE ON turn_sources
BEGIN
    SELECT RAISE(ABORT, 'turn source evidence is immutable')
    WHERE NEW.turn_id IS NOT OLD.turn_id
       OR NEW.kind IS NOT OLD.kind
       OR NEW.sequence IS NOT OLD.sequence
       OR NEW.content IS NOT OLD.content
       OR NEW.model_call_id IS NOT OLD.model_call_id
       OR NEW.payloads_purged_at IS NOT OLD.payloads_purged_at;
    UPDATE turn_source_rows
    SET deep_hash = NEW.deep_hash
    WHERE turn_id = OLD.turn_id AND kind = OLD.kind AND sequence = OLD.sequence
      AND NEW.deep_hash IS NOT OLD.deep_hash;
END;

CREATE TRIGGER turn_sources_delete
INSTEAD OF DELETE ON turn_sources
BEGIN
    DELETE FROM turn_source_rows
    WHERE turn_id = OLD.turn_id AND kind = OLD.kind AND sequence = OLD.sequence;
END;

DROP VIEW IF EXISTS log_entries;
CREATE VIEW log_entries AS
SELECT r.id, r.session_id, r.loop_id, r.turn_id, r.sequence,
       r.at, r.origin, r.source, r.ambient_event_id, r.inherited_history,
       r.deep_hash, r.model_call_id, r.subscription_publication_id,
       r.op, r.signal, r.scheme, r.username, r.password,
       r.hostname, r.port, r.pathname, r.query, r.fragment, r.lineMarker,
       tx_c.content AS tx, r.mimetype_tx,
       rx_c.content AS rx, r.mimetype_rx, r.status_rx, r.native_content_hash,
       r.weight, r.state, r.outcome, r.attrs, r.initial_folded,
       patch_c.content AS patch, r.payloads_purged_at
FROM log_entry_rows r
LEFT JOIN contents tx_c ON tx_c.id = r.tx_content_id
LEFT JOIN contents rx_c ON rx_c.id = r.rx_content_id
LEFT JOIN contents patch_c ON patch_c.id = r.patch_content_id;

CREATE TRIGGER log_entries_insert
INSTEAD OF INSERT ON log_entries
BEGIN
    SELECT RAISE(ABORT, 'NOT NULL constraint failed: log_entry_rows.tx') WHERE NEW.tx IS NULL;
    SELECT RAISE(ABORT, 'NOT NULL constraint failed: log_entry_rows.rx') WHERE NEW.rx IS NULL;
    INSERT INTO contents (hash, content) VALUES (sha256(NEW.tx), NEW.tx)
    ON CONFLICT (hash) DO NOTHING;
    INSERT INTO contents (hash, content) VALUES (sha256(NEW.rx), NEW.rx)
    ON CONFLICT (hash) DO NOTHING;
    INSERT INTO contents (hash, content)
    SELECT sha256(NEW.patch), NEW.patch WHERE NEW.patch IS NOT NULL
    ON CONFLICT (hash) DO NOTHING;
    INSERT INTO log_entry_rows (
        id, session_id, loop_id, turn_id, sequence, at, origin, source,
        ambient_event_id, inherited_history, deep_hash, model_call_id, subscription_publication_id,
        op, signal, scheme, username, password, hostname, port, pathname, query, fragment, lineMarker,
        tx_content_id, mimetype_tx, rx_content_id, mimetype_rx, status_rx, native_content_hash,
        weight, state, outcome, attrs, initial_folded, patch_content_id, payloads_purged_at
    ) VALUES (
        COALESCE(
            NEW.id,
            MAX(
                COALESCE((SELECT MAX(id) FROM log_entry_rows), 0),
                COALESCE((SELECT seq FROM entity_sequences WHERE name = 'log_entry_rows'), 0)
            ) + 1
        ),
        NEW.session_id,
        NEW.loop_id,
        NEW.turn_id,
        NEW.sequence,
        COALESCE(NEW.at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        NEW.origin,
        NEW.source,
        NEW.ambient_event_id,
        COALESCE(NEW.inherited_history, 0),
        NEW.deep_hash,
        NEW.model_call_id,
        NEW.subscription_publication_id,
        NEW.op,
        NEW.signal,
        NEW.scheme,
        NEW.username,
        NEW.password,
        NEW.hostname,
        NEW.port,
        NEW.pathname,
        NEW.query,
        NEW.fragment,
        NEW.lineMarker,
        (SELECT id FROM contents WHERE hash = sha256(NEW.tx)),
        NEW.mimetype_tx,
        (SELECT id FROM contents WHERE hash = sha256(NEW.rx)),
        NEW.mimetype_rx,
        NEW.status_rx,
        CASE WHEN NEW.mimetype_rx = 'application/json' AND json_valid(NEW.rx)
             THEN json_extract(NEW.rx, '$.nativeContentHash') END,
        COALESCE(NEW.weight, 0),
        COALESCE(NEW.state, 'resolved'),
        NEW.outcome,
        COALESCE(NEW.attrs, '{}'),
        COALESCE(NEW.initial_folded, '[]'),
        CASE WHEN NEW.patch IS NOT NULL
             THEN (SELECT id FROM contents WHERE hash = sha256(NEW.patch)) END,
        NEW.payloads_purged_at
    );
END;

CREATE TRIGGER log_entries_update
INSTEAD OF UPDATE ON log_entries
BEGIN
    SELECT RAISE(ABORT, 'log_entries core fields are immutable; only lifecycle outcome and derived attachments may change')
    WHERE NEW.id IS NOT OLD.id
       OR NEW.session_id IS NOT OLD.session_id
       OR NEW.loop_id IS NOT OLD.loop_id
       OR NEW.turn_id IS NOT OLD.turn_id
       OR NEW.sequence IS NOT OLD.sequence
       OR NEW.at IS NOT OLD.at
       OR NEW.origin IS NOT OLD.origin
       OR NEW.source IS NOT OLD.source
       OR NEW.inherited_history IS NOT OLD.inherited_history
       OR NEW.model_call_id IS NOT OLD.model_call_id
       OR NEW.op IS NOT OLD.op
       OR NEW.signal IS NOT OLD.signal
       OR NEW.scheme IS NOT OLD.scheme
       OR NEW.username IS NOT OLD.username
       OR NEW.password IS NOT OLD.password
       OR NEW.hostname IS NOT OLD.hostname
       OR NEW.port IS NOT OLD.port
       OR NEW.pathname IS NOT OLD.pathname
       OR NEW.query IS NOT OLD.query
       OR NEW.fragment IS NOT OLD.fragment
       OR NEW.lineMarker IS NOT OLD.lineMarker
       OR NEW.tx IS NOT OLD.tx
       OR NEW.mimetype_tx IS NOT OLD.mimetype_tx
       OR NEW.mimetype_rx IS NOT OLD.mimetype_rx
       OR NEW.initial_folded IS NOT OLD.initial_folded
       OR NEW.payloads_purged_at IS NOT OLD.payloads_purged_at;
    SELECT RAISE(ABORT, 'an emission row is frozen')
    WHERE json_extract(OLD.attrs, '$.kind') = 'emission'
      AND (NEW.rx IS NOT OLD.rx OR NEW.status_rx IS NOT OLD.status_rx
           OR NEW.state IS NOT OLD.state OR NEW.outcome IS NOT OLD.outcome
           OR NEW.weight IS NOT OLD.weight);
    SELECT RAISE(ABORT, 'NOT NULL constraint failed: log_entry_rows.rx') WHERE NEW.rx IS NULL;
    INSERT INTO contents (hash, content)
    SELECT sha256(NEW.rx), NEW.rx WHERE NEW.rx IS NOT OLD.rx
    ON CONFLICT (hash) DO NOTHING;
    INSERT INTO contents (hash, content)
    SELECT sha256(NEW.patch), NEW.patch WHERE NEW.patch IS NOT OLD.patch AND NEW.patch IS NOT NULL
    ON CONFLICT (hash) DO NOTHING;
    UPDATE log_entry_rows
    SET rx_content_id = (SELECT id FROM contents WHERE hash = sha256(NEW.rx)),
        native_content_hash = CASE WHEN NEW.mimetype_rx = 'application/json' AND json_valid(NEW.rx)
                                   THEN json_extract(NEW.rx, '$.nativeContentHash') END,
        status_rx = NEW.status_rx,
        state = NEW.state,
        outcome = NEW.outcome,
        weight = NEW.weight
    WHERE id = OLD.id
      AND (NEW.rx IS NOT OLD.rx OR NEW.status_rx IS NOT OLD.status_rx
           OR NEW.state IS NOT OLD.state OR NEW.outcome IS NOT OLD.outcome
           OR NEW.weight IS NOT OLD.weight);
    UPDATE log_entry_rows
    SET patch_content_id = CASE WHEN NEW.patch IS NOT NULL
                                THEN (SELECT id FROM contents WHERE hash = sha256(NEW.patch)) END
    WHERE id = OLD.id AND NEW.patch IS NOT OLD.patch;
    UPDATE log_entry_rows
    SET attrs = NEW.attrs
    WHERE id = OLD.id AND NEW.attrs IS NOT OLD.attrs;
    UPDATE log_entry_rows
    SET ambient_event_id = NEW.ambient_event_id
    WHERE id = OLD.id AND NEW.ambient_event_id IS NOT OLD.ambient_event_id;
    UPDATE log_entry_rows
    SET subscription_publication_id = NEW.subscription_publication_id
    WHERE id = OLD.id AND NEW.subscription_publication_id IS NOT OLD.subscription_publication_id;
    UPDATE log_entry_rows
    SET deep_hash = NEW.deep_hash
    WHERE id = OLD.id AND NEW.deep_hash IS NOT OLD.deep_hash;
END;

CREATE TRIGGER log_entries_delete
INSTEAD OF DELETE ON log_entries
BEGIN
    DELETE FROM log_entry_rows WHERE id = OLD.id;
END;

DROP VIEW IF EXISTS active_log_entries;
CREATE VIEW active_log_entries AS
SELECT le.id, le.session_id, le.loop_id, le.turn_id, le.sequence,
       le.at, le.origin, le.source, le.ambient_event_id, le.inherited_history, le.deep_hash, le.model_call_id,
       le.subscription_publication_id,
       le.op, le.signal, le.scheme, le.username, le.password,
       le.hostname, le.port, le.pathname, le.query, le.fragment, le.lineMarker,
       le.tx, le.mimetype_tx, le.rx, le.mimetype_rx, le.status_rx, le.native_content_hash, le.weight,
       le.state, le.outcome, le.attrs, le.initial_folded, le.patch, le.payloads_purged_at,
       p.folded
FROM log_entries le
JOIN log_entry_projections p ON p.log_entry_id = le.id
WHERE p.active = 1;
