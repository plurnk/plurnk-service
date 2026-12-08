-- MIGRATE: 38 monotonic entity and log sequence high-water marks across deletions
-- Released in 12.1.0 and frozen ({§db-migrations}).
-- {§db-migrations} {§log-history-projection}
CREATE TEMP TABLE IF NOT EXISTS _support_floor_probe (id INTEGER);
CREATE TEMP TRIGGER _support_floor_guard BEFORE INSERT ON _support_floor_probe
WHEN EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'workspaces')
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'workspaces_project_root')
BEGIN
    SELECT RAISE(ABORT, 'database schema (version ' || (SELECT user_version FROM pragma_user_version) || ') precedes the 8.0.0 support floor (schema version 25); point PLURNK_SERVICE_DB_PATH at a new file or move the database and its -wal and -shm sidecars aside once every daemon holding it has stopped ({§db-migrations})');
END;
INSERT INTO _support_floor_probe (id) VALUES (1);
DROP TABLE _support_floor_probe;

CREATE TABLE entity_sequences (
    name TEXT    NOT NULL PRIMARY KEY,
    seq  INTEGER NOT NULL CHECK (seq >= 0)
) STRICT, WITHOUT ROWID;

INSERT INTO entity_sequences (name, seq) VALUES
    ('workspaces',                COALESCE((SELECT MAX(id) FROM workspaces), 0)),
    ('sessions',                  COALESCE((SELECT MAX(id) FROM sessions), 0)),
    ('ambient_events',            COALESCE((SELECT MAX(id) FROM ambient_events), 0)),
    ('loops',                     COALESCE((SELECT MAX(id) FROM loops), 0)),
    ('turns',                     COALESCE((SELECT MAX(id) FROM turns), 0)),
    ('loop_messages',             COALESCE((SELECT MAX(id) FROM loop_messages), 0)),
    ('inference_calls',           COALESCE((SELECT MAX(id) FROM inference_calls), 0)),
    ('turn_attempts',             COALESCE((SELECT MAX(id) FROM turn_attempts), 0)),
    ('provider_requests',         COALESCE((SELECT MAX(id) FROM provider_requests), 0)),
    ('entries',                   COALESCE((SELECT MAX(id) FROM entries), 0)),
    ('subscriptions',             COALESCE((SELECT MAX(id) FROM subscriptions), 0)),
    ('subscription_publications', COALESCE((SELECT MAX(id) FROM subscription_publications), 0)),
    ('log_entry_rows',            COALESCE((SELECT MAX(id) FROM log_entry_rows), 0));

DROP TRIGGER IF EXISTS entry_publication_insert;
CREATE TRIGGER entry_publication_insert
INSTEAD OF INSERT ON entry_publication
BEGIN
    SELECT CASE WHEN json_type(NEW.channels) IS NOT 'object'
        THEN RAISE(ABORT, 'entry publication requires a channel object') END;
    INSERT INTO entries (id, workspace_id, scheme, authority, pathname, attributes, default_channel, output, synced_sig)
    VALUES (
        COALESCE(
            (SELECT id FROM entries WHERE workspace_id = NEW.workspace_id
               AND scheme = NEW.scheme AND authority = NEW.authority AND pathname = NEW.pathname),
            MAX(
                COALESCE((SELECT MAX(id) FROM entries), 0),
                COALESCE((SELECT seq FROM entity_sequences WHERE name = 'entries'), 0)
            ) + 1
        ),
        NEW.workspace_id, NEW.scheme, NEW.authority, NEW.pathname,
        COALESCE(NEW.attributes, '{}'), NEW.default_channel, NEW.output, NEW.synced_sig
    )
    ON CONFLICT (workspace_id, scheme, authority, pathname) DO UPDATE SET
        attributes = COALESCE(NEW.attributes, entries.attributes),
        default_channel = excluded.default_channel,
        output = MAX(entries.output, excluded.output),
        synced_sig = excluded.synced_sig;
    DELETE FROM entry_channels WHERE entry_id = (
        SELECT id FROM entries WHERE workspace_id = NEW.workspace_id
          AND scheme = NEW.scheme AND authority = NEW.authority AND pathname = NEW.pathname
    ) AND name NOT IN (SELECT key FROM json_each(NEW.channels));
    UPDATE entry_channels
    SET content = json_extract(c.value, '$.content'),
        mimetype = json_extract(c.value, '$.mimetype'),
        weight = json_extract(c.value, '$.weight'),
        content_hash = json_extract(c.value, '$.content_hash'),
        state = json_extract(c.value, '$.state'),
        producer_result = json_extract(c.value, '$.producer_result')
    FROM (SELECT key, value FROM json_each(NEW.channels)) AS c
    WHERE entry_channels.name = c.key
      AND entry_channels.entry_id = (
        SELECT id FROM entries WHERE workspace_id = NEW.workspace_id
          AND scheme = NEW.scheme AND authority = NEW.authority AND pathname = NEW.pathname
      );
    INSERT INTO entry_channels (entry_id, name, content, mimetype, weight, content_hash, state, producer_result)
    SELECT e.id, c.key, json_extract(c.value, '$.content'), json_extract(c.value, '$.mimetype'),
           json_extract(c.value, '$.weight'), json_extract(c.value, '$.content_hash'),
           json_extract(c.value, '$.state'), json_extract(c.value, '$.producer_result')
    FROM entries e, json_each(NEW.channels) c
    WHERE e.workspace_id = NEW.workspace_id AND e.scheme = NEW.scheme
      AND e.authority = NEW.authority AND e.pathname = NEW.pathname
      AND NOT EXISTS (SELECT 1 FROM entry_channel_rows r WHERE r.entry_id = e.id AND r.name = c.key);
END;

DROP TRIGGER IF EXISTS log_entries_insert;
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
        weight, state, outcome, attrs, initial_folded, patch_content_id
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
             THEN (SELECT id FROM contents WHERE hash = sha256(NEW.patch)) END
    );
END;
