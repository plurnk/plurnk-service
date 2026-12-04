-- MIGRATE: 34 passive streams and uncapped segmented channel storage
-- Released in 11.0.0 and frozen ({§db-migrations}).
-- {§db-migrations} {§stream} {§channels} {§content-store}
-- Uncap SQLite `contents` storage, replace single-cell stream `buffer` storage with
-- line-segmented `entry_channel_segments`, and add `'passive'` channel state.
CREATE TEMP TABLE IF NOT EXISTS _support_floor_probe (id INTEGER);
CREATE TEMP TRIGGER _support_floor_guard BEFORE INSERT ON _support_floor_probe
WHEN EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'workspaces')
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'workspaces_project_root')
BEGIN
    SELECT RAISE(ABORT, 'database schema (version ' || (SELECT user_version FROM pragma_user_version) || ') precedes the 8.0.0 support floor (schema version 25); point PLURNK_SERVICE_DB_PATH at a new file or move the database and its -wal and -shm sidecars aside once every daemon holding it has stopped ({§db-migrations})');
END;
INSERT INTO _support_floor_probe (id) VALUES (1);
DROP TABLE _support_floor_probe;

-- Drop process triggers and views referencing `contents` or `entry_channel_rows` before altering `contents` and rebuilding `entry_channel_rows`.
DROP TRIGGER IF EXISTS derivations_delete_fts;
DROP TRIGGER IF EXISTS derivations_fts_follow;
DROP TRIGGER IF EXISTS log_entries_initialize_projection;
DROP TRIGGER IF EXISTS log_entries_settle_projection;
DROP TRIGGER IF EXISTS log_entries_apply_curation;
DROP TRIGGER IF EXISTS message_complete_on_reply;
DROP TRIGGER IF EXISTS log_entries_deliver_replies;
DROP TRIGGER IF EXISTS log_entries_append_ambient_event_insert;
DROP TRIGGER IF EXISTS log_entries_append_ambient_event_resolve;
DROP TRIGGER IF EXISTS log_entries_advance_subscription_publication;
DROP TRIGGER IF EXISTS subscriptions_output_changed;
DROP TRIGGER IF EXISTS subscriptions_segment_inserted;
DROP TRIGGER IF EXISTS subscriptions_segment_updated;
DROP TRIGGER IF EXISTS subscriptions_segment_cleared;
DROP TRIGGER IF EXISTS subscriptions_settle_channels;
DROP TRIGGER IF EXISTS subscriptions_seed_publications;
DROP TRIGGER IF EXISTS entry_channel_rows_settle_publications;
DROP TRIGGER IF EXISTS entry_channels_invalidate_derivation;
DROP TRIGGER IF EXISTS entries_touch_on_channel_write;
DROP TRIGGER IF EXISTS entries_touch_on_channel_update;
DROP TRIGGER IF EXISTS sessions_fork_copies_history;
DROP TRIGGER IF EXISTS loops_settle_mailbox_on_terminate;
DROP VIEW IF EXISTS unobserved_session_completions;

DROP VIEW IF EXISTS ambient_activity_candidates;
DROP VIEW IF EXISTS active_log_entries;
DROP VIEW IF EXISTS delivered_message_replies;
DROP VIEW IF EXISTS delegated_task_replies;
DROP VIEW IF EXISTS message_reply_deliveries;
DROP VIEW IF EXISTS message_responses;
DROP VIEW IF EXISTS log_responses;
DROP TRIGGER IF EXISTS model_calls_native_inputs_valid;
DROP TRIGGER IF EXISTS log_entry_rows_emission_shape;
DROP TRIGGER IF EXISTS log_entries_insert;
DROP TRIGGER IF EXISTS log_entries_update;
DROP TRIGGER IF EXISTS log_entries_delete;
DROP VIEW IF EXISTS log_entries;

DROP TRIGGER IF EXISTS subscriptions_channel_results_contract;
DROP TRIGGER IF EXISTS entry_publication_insert;
DROP VIEW IF EXISTS entry_publication;
DROP TRIGGER IF EXISTS entry_channels_insert;
DROP TRIGGER IF EXISTS entry_channels_update;
DROP TRIGGER IF EXISTS entry_channels_delete;
DROP VIEW IF EXISTS entry_channels;

DROP TRIGGER IF EXISTS turn_sources_insert;
DROP TRIGGER IF EXISTS turn_sources_update;
DROP TRIGGER IF EXISTS turn_sources_delete;
DROP VIEW IF EXISTS turn_sources;
DROP VIEW IF EXISTS derivation_texts;
DROP TRIGGER IF EXISTS contents_immutable;

-- 1. Uncap `contents.content` in place while preserving `contents(id)` foreign-key targets.
ALTER TABLE contents ADD COLUMN content_uncapped TEXT NOT NULL DEFAULT '';
UPDATE contents SET content_uncapped = content;
ALTER TABLE contents DROP COLUMN content;
ALTER TABLE contents RENAME COLUMN content_uncapped TO content;

CREATE TRIGGER contents_immutable
BEFORE UPDATE ON contents
BEGIN
    SELECT RAISE(ABORT, 'content is immutable');
END;

CREATE VIEW derivation_texts AS
SELECT derivations.id AS id, contents.content AS content
FROM derivations
JOIN contents ON contents.id = derivations.content_id;

CREATE VIEW turn_sources AS
SELECT r.turn_id, r.kind, r.sequence,
       c.content AS content,
       r.model_call_id, r.deep_hash
FROM turn_source_rows r
LEFT JOIN contents c ON c.id = r.content_id;

CREATE TRIGGER turn_sources_insert
INSTEAD OF INSERT ON turn_sources
BEGIN
    SELECT RAISE(ABORT, 'NOT NULL constraint failed: turn_source_rows.content') WHERE NEW.content IS NULL;
    INSERT INTO contents (hash, content) VALUES (sha256(NEW.content), NEW.content)
    ON CONFLICT (hash) DO NOTHING;
    INSERT INTO turn_source_rows (turn_id, kind, sequence, content_id, model_call_id, deep_hash)
    VALUES (
        NEW.turn_id,
        NEW.kind,
        COALESCE(NEW.sequence, 0),
        (SELECT id FROM contents WHERE hash = sha256(NEW.content)),
        NEW.model_call_id,
        NEW.deep_hash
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
       OR NEW.model_call_id IS NOT OLD.model_call_id;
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

-- 2. Rebuild `entry_channel_rows` with segmented stream accounting and `'passive'` state, and add `entry_channel_segments`.
CREATE TEMP TABLE _migrated_channel_buffers (
    entry_id INTEGER NOT NULL,
    name     TEXT    NOT NULL,
    lines    INTEGER NOT NULL,
    bytes    INTEGER NOT NULL,
    content  TEXT    NOT NULL
);

INSERT INTO _migrated_channel_buffers (entry_id, name, lines, bytes, content)
SELECT entry_id, name, lines, length(CAST(buffer AS BLOB)), buffer
FROM entry_channel_rows
WHERE buffer IS NOT NULL AND length(buffer) > 0;

CREATE TABLE entry_channel_rows_new (
    entry_id        INTEGER NOT NULL,
    name            TEXT    NOT NULL           CHECK (length(name) > 0),
    content_id      INTEGER REFERENCES contents(id),
    segmented       INTEGER NOT NULL DEFAULT 0 CHECK (segmented IN (0, 1)),
    first_line      INTEGER NOT NULL DEFAULT 1 CHECK (first_line >= 1),
    lines           INTEGER NOT NULL           CHECK (lines >= 0),
    retained_bytes  INTEGER NOT NULL DEFAULT 0 CHECK (retained_bytes >= 0),
    mimetype        TEXT    NOT NULL           CHECK (length(mimetype) > 0),
    weight          INTEGER NOT NULL DEFAULT 0 CHECK (weight >= 0),
    deep_hash       TEXT,
    state           TEXT    NOT NULL DEFAULT 'static' CHECK (state IN ('static', 'active', 'passive', 'closed', 'errored')),
    producer_result TEXT,
    CONSTRAINT entry_channel_producer_result_contract CHECK (
        CASE
            WHEN producer_result IS NULL THEN 1
            WHEN NOT json_valid(producer_result) THEN 0
            ELSE
                json_type(producer_result) IS 'object'
                AND json_type(producer_result, '$.status') IS 'integer'
                AND json_extract(producer_result, '$.status') BETWEEN 200 AND 599
                AND json_extract(producer_result, '$.status') != 202
                AND CASE
                    WHEN json_extract(producer_result, '$.status') < 400 THEN
                        json_type(producer_result, '$.problem') IS NULL
                    ELSE
                        json_type(producer_result, '$.problem') IS 'object'
                        AND json_type(producer_result, '$.problem.status') IS 'integer'
                        AND json_extract(producer_result, '$.problem.status')
                            = json_extract(producer_result, '$.status')
                        AND json_type(producer_result, '$.problem.type') IS 'text'
                        AND length(json_extract(producer_result, '$.problem.type')) > 0
                        AND json_type(producer_result, '$.problem.title') IS 'text'
                        AND length(json_extract(producer_result, '$.problem.title')) > 0
                        AND json_type(producer_result, '$.problem.detail') IS 'text'
                        AND length(json_extract(producer_result, '$.problem.detail')) > 0
                END
        END
    ),
    CHECK ((content_id IS NULL) = (segmented = 1)),
    CHECK (segmented = 1 OR (first_line = 1 AND retained_bytes = 0)),
    PRIMARY KEY (entry_id, name),
    FOREIGN KEY (entry_id) REFERENCES entries(id) ON DELETE CASCADE,
    FOREIGN KEY (deep_hash) REFERENCES derivations(deep_hash)
) STRICT, WITHOUT ROWID;

INSERT INTO entry_channel_rows_new (
    entry_id, name, content_id, segmented, first_line, lines, retained_bytes,
    mimetype, weight, deep_hash, state, producer_result
)
SELECT
    entry_id, name,
    content_id,
    CASE WHEN buffer IS NOT NULL THEN 1 ELSE 0 END,
    1,
    lines,
    CASE WHEN buffer IS NOT NULL THEN length(CAST(buffer AS BLOB)) ELSE 0 END,
    mimetype, weight, deep_hash, state, producer_result
FROM entry_channel_rows;

DROP TABLE entry_channel_rows;
ALTER TABLE entry_channel_rows_new RENAME TO entry_channel_rows;

CREATE INDEX entry_channel_rows_deep_hash ON entry_channel_rows (deep_hash) WHERE deep_hash IS NOT NULL;
CREATE INDEX entry_channel_rows_content ON entry_channel_rows (content_id) WHERE content_id IS NOT NULL;

CREATE TABLE entry_channel_segments (
    entry_id   INTEGER NOT NULL,
    name       TEXT    NOT NULL CHECK (length(name) > 0),
    seq        INTEGER NOT NULL CHECK (seq >= 1),
    start_line INTEGER NOT NULL CHECK (start_line >= 1),
    lines      INTEGER NOT NULL CHECK (lines >= 0),
    bytes      INTEGER NOT NULL CHECK (bytes >= 0),
    created_at TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    content    TEXT    NOT NULL,
    PRIMARY KEY (entry_id, name, seq),
    FOREIGN KEY (entry_id, name) REFERENCES entry_channel_rows(entry_id, name) ON DELETE CASCADE
) STRICT, WITHOUT ROWID;

CREATE INDEX entry_channel_segments_lines
    ON entry_channel_segments (entry_id, name, start_line);

INSERT INTO entry_channel_segments (entry_id, name, seq, start_line, lines, bytes, content)
SELECT entry_id, name, 1, 1, lines, bytes, content
FROM _migrated_channel_buffers;

DROP TABLE _migrated_channel_buffers;

-- 3. Recreate `entry_channels` view, `entry_publication`, subscription guard, and `log_entries` views/triggers.
CREATE VIEW entry_channels AS
SELECT entry_channel_rows.entry_id, entry_channel_rows.name,
       CASE WHEN entry_channel_rows.segmented = 1
            THEN COALESCE((
                SELECT group_concat(seg.content, '')
                FROM (
                    SELECT content
                    FROM entry_channel_segments s
                    WHERE s.entry_id = entry_channel_rows.entry_id
                      AND s.name = entry_channel_rows.name
                    ORDER BY s.seq ASC
                ) seg
            ), '')
            ELSE contents.content
       END AS content,
       entry_channel_rows.mimetype, entry_channel_rows.weight,
       entry_channel_rows.first_line, entry_channel_rows.lines, entry_channel_rows.retained_bytes,
       contents.hash AS content_hash, entry_channel_rows.deep_hash, entry_channel_rows.state,
       entry_channel_rows.producer_result
FROM entry_channel_rows
LEFT JOIN contents ON contents.id = entry_channel_rows.content_id;

CREATE TRIGGER entry_channels_insert
INSTEAD OF INSERT ON entry_channels
BEGIN
    SELECT RAISE(ABORT, 'a channel requires content') WHERE NEW.content IS NULL;
    SELECT RAISE(ABORT, 'content_hash does not match content')
    WHERE NEW.content_hash IS NOT NULL AND NEW.content_hash IS NOT sha256(NEW.content);
    INSERT INTO contents (hash, content)
    SELECT COALESCE(NEW.content_hash, sha256(NEW.content)), NEW.content
    WHERE COALESCE(NEW.state, 'static') NOT IN ('active', 'passive')
    ON CONFLICT (hash) DO NOTHING;
    INSERT INTO entry_channel_rows (
        entry_id, name, content_id, segmented, first_line, lines, retained_bytes,
        mimetype, weight, deep_hash, state, producer_result
    )
    VALUES (
        NEW.entry_id, NEW.name,
        CASE WHEN COALESCE(NEW.state, 'static') NOT IN ('active', 'passive')
             THEN (SELECT id FROM contents WHERE hash = COALESCE(NEW.content_hash, sha256(NEW.content))) END,
        CASE WHEN COALESCE(NEW.state, 'static') IN ('active', 'passive') THEN 1 ELSE 0 END,
        1,
        CASE WHEN length(NEW.content) = 0 THEN 0
             ELSE length(NEW.content) - length(replace(NEW.content, char(10), ''))
                + length(NEW.content) - length(replace(NEW.content, char(13), ''))
                - (length(NEW.content) - length(replace(NEW.content, char(13) || char(10), ''))) / 2
                + CASE WHEN substr(NEW.content, -1) IN (char(10), char(13)) THEN 0 ELSE 1 END END,
        CASE WHEN COALESCE(NEW.state, 'static') IN ('active', 'passive')
             THEN length(CAST(NEW.content AS BLOB)) ELSE 0 END,
        NEW.mimetype, COALESCE(NEW.weight, 0),
        NEW.deep_hash, COALESCE(NEW.state, 'static'), NEW.producer_result
    );
    INSERT INTO entry_channel_segments (entry_id, name, seq, start_line, lines, bytes, content)
    SELECT NEW.entry_id, NEW.name, 1, 1,
           length(NEW.content) - length(replace(NEW.content, char(10), ''))
               + length(NEW.content) - length(replace(NEW.content, char(13), ''))
               - (length(NEW.content) - length(replace(NEW.content, char(13) || char(10), ''))) / 2
               + CASE WHEN substr(NEW.content, -1) IN (char(10), char(13)) THEN 0 ELSE 1 END,
           length(CAST(NEW.content AS BLOB)),
           NEW.content
    WHERE COALESCE(NEW.state, 'static') IN ('active', 'passive')
      AND length(NEW.content) > 0;
END;

CREATE TRIGGER entry_channels_update
INSTEAD OF UPDATE ON entry_channels
BEGIN
    SELECT RAISE(ABORT, 'a channel is addressed by (entry_id, name)')
    WHERE NEW.entry_id IS NOT OLD.entry_id OR NEW.name IS NOT OLD.name;
    SELECT RAISE(ABORT, 'a channel requires content') WHERE NEW.content IS NULL;
    SELECT RAISE(ABORT, 'content_hash does not match content')
    WHERE NEW.content_hash IS NOT NULL AND NEW.content_hash IS NOT OLD.content_hash
      AND NEW.content_hash IS NOT sha256(NEW.content);
    -- Intern into `contents` only when transitioning to `static` or updating non-streaming content.
    INSERT INTO contents (hash, content)
    SELECT sha256(NEW.content), NEW.content
    WHERE NEW.state = 'static'
       OR (NEW.content IS NOT OLD.content AND NEW.state NOT IN ('active', 'passive'))
    ON CONFLICT (hash) DO NOTHING;
    DELETE FROM entry_channel_segments
    WHERE entry_id = OLD.entry_id AND name = OLD.name
      AND (NEW.content IS NOT OLD.content OR NEW.state = 'static');
    UPDATE entry_channel_rows
    SET content_id = CASE WHEN NEW.state IN ('active', 'passive') THEN NULL
                          ELSE (SELECT id FROM contents WHERE hash = sha256(NEW.content)) END,
        segmented = CASE WHEN NEW.state IN ('active', 'passive') THEN 1 ELSE 0 END,
        first_line = 1,
        lines = CASE WHEN length(NEW.content) = 0 THEN 0
             ELSE length(NEW.content) - length(replace(NEW.content, char(10), ''))
                + length(NEW.content) - length(replace(NEW.content, char(13), ''))
                - (length(NEW.content) - length(replace(NEW.content, char(13) || char(10), ''))) / 2
                + CASE WHEN substr(NEW.content, -1) IN (char(10), char(13)) THEN 0 ELSE 1 END END,
        retained_bytes = CASE WHEN NEW.state IN ('active', 'passive')
                              THEN length(CAST(NEW.content AS BLOB)) ELSE 0 END
    WHERE entry_id = OLD.entry_id AND name = OLD.name
      AND (
          NEW.content IS NOT OLD.content
          OR (NEW.state = 'static' AND segmented = 1)
          OR (NEW.state IN ('active', 'passive') AND segmented = 0)
      );
    INSERT INTO entry_channel_segments (entry_id, name, seq, start_line, lines, bytes, content)
    SELECT OLD.entry_id, OLD.name, 1, 1,
           length(NEW.content) - length(replace(NEW.content, char(10), ''))
               + length(NEW.content) - length(replace(NEW.content, char(13), ''))
               - (length(NEW.content) - length(replace(NEW.content, char(13) || char(10), ''))) / 2
               + CASE WHEN substr(NEW.content, -1) IN (char(10), char(13)) THEN 0 ELSE 1 END,
           length(CAST(NEW.content AS BLOB)),
           NEW.content
    WHERE NEW.state IN ('active', 'passive')
      AND length(NEW.content) > 0
      AND (NEW.content IS NOT OLD.content OR NOT EXISTS (
          SELECT 1 FROM entry_channel_segments s WHERE s.entry_id = OLD.entry_id AND s.name = OLD.name
      ));
    UPDATE entry_channel_rows
    SET mimetype = NEW.mimetype, weight = NEW.weight, state = NEW.state, producer_result = NEW.producer_result
    WHERE entry_id = OLD.entry_id AND name = OLD.name
      AND (NEW.mimetype IS NOT OLD.mimetype OR NEW.weight IS NOT OLD.weight
           OR NEW.state IS NOT OLD.state OR NEW.producer_result IS NOT OLD.producer_result);
    UPDATE entry_channel_rows
    SET deep_hash = NEW.deep_hash
    WHERE entry_id = OLD.entry_id AND name = OLD.name AND NEW.deep_hash IS NOT OLD.deep_hash;
END;

CREATE TRIGGER entry_channels_delete
INSTEAD OF DELETE ON entry_channels
BEGIN
    DELETE FROM entry_channel_rows WHERE entry_id = OLD.entry_id AND name = OLD.name;
END;

CREATE VIEW entry_publication AS
SELECT NULL AS workspace_id, NULL AS scheme, NULL AS authority, NULL AS pathname,
       NULL AS attributes, NULL AS default_channel, NULL AS output,
       NULL AS channels, NULL AS created, NULL AS synced_sig
WHERE 0;

CREATE TRIGGER entry_publication_insert
INSTEAD OF INSERT ON entry_publication
BEGIN
    SELECT CASE WHEN json_type(NEW.channels) IS NOT 'object'
        THEN RAISE(ABORT, 'entry publication requires a channel object') END;
    INSERT INTO entries (workspace_id, scheme, authority, pathname, attributes, default_channel, output, synced_sig)
    VALUES (NEW.workspace_id, NEW.scheme, NEW.authority, NEW.pathname,
            COALESCE(NEW.attributes, '{}'), NEW.default_channel, NEW.output, NEW.synced_sig)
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

CREATE TRIGGER subscriptions_channel_results_contract
BEFORE UPDATE OF closed_at, close_status, close_result, channel_results ON subscriptions
WHEN NEW.closed_at IS NOT NULL AND (
    EXISTS (
        SELECT 1
        FROM json_each(NEW.channel_results) AS channel_result
        LEFT JOIN entry_channel_rows ec
          ON ec.entry_id = NEW.entry_id AND ec.name = channel_result.key
        WHERE ec.name IS NULL
           OR json_type(channel_result.value) != 'object'
           OR json_type(channel_result.value, '$.status') != 'integer'
           OR json_extract(channel_result.value, '$.status') NOT BETWEEN 200 AND 599
           OR json_extract(channel_result.value, '$.status') = 202
           OR (
                json_extract(channel_result.value, '$.status') < 400
                AND json_type(channel_result.value, '$.problem') IS NOT NULL
           )
           OR (
                json_extract(channel_result.value, '$.status') >= 400
                AND (
                    json_type(channel_result.value, '$.problem') != 'object'
                    OR json_extract(channel_result.value, '$.problem.status')
                        != json_extract(channel_result.value, '$.status')
                )
           )
    )
)
BEGIN
    SELECT RAISE(ABORT, 'subscription channel result violates the channel producer contract');
END;

CREATE VIEW log_entries AS
SELECT r.id, r.session_id, r.loop_id, r.turn_id, r.sequence,
       r.at, r.origin, r.source, r.ambient_event_id, r.inherited_history,
       r.deep_hash, r.model_call_id, r.subscription_publication_id,
       r.op, r.signal, r.scheme, r.username, r.password,
       r.hostname, r.port, r.pathname, r.query, r.fragment, r.lineMarker,
       tx_c.content AS tx, r.mimetype_tx,
       rx_c.content AS rx, r.mimetype_rx, r.status_rx, r.native_content_hash,
       r.weight, r.state, r.outcome, r.attrs, r.initial_folded,
       patch_c.content AS patch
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
        weight, state, outcome, attrs, initial_folded, patch_content_id
    ) VALUES (
        NEW.id,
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
       OR NEW.initial_folded IS NOT OLD.initial_folded;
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
      AND json_type((SELECT content FROM contents WHERE id = NEW.rx_content_id), '$.content') = 'text'
      AND length(json_extract((SELECT content FROM contents WHERE id = NEW.rx_content_id), '$.content')) > 0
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

CREATE TRIGGER model_calls_native_inputs_valid
BEFORE UPDATE OF native_inputs ON model_calls
WHEN (
    SELECT COUNT(*) != COUNT(DISTINCT value)
        OR SUM(CASE WHEN type != 'text' OR length(value) = 0 THEN 1 ELSE 0 END) > 0
    FROM json_each(NEW.native_inputs)
)
OR EXISTS (
    SELECT 1
    FROM json_each(NEW.native_inputs) native
    WHERE NOT EXISTS (
        SELECT 1
        FROM inference_calls call
        JOIN turns request_turn ON request_turn.id = call.turn_id
        JOIN loops request_loop ON request_loop.id = request_turn.loop_id
        JOIN log_entries entry ON entry.session_id = request_loop.session_id
        JOIN turns entry_turn ON entry_turn.id = entry.turn_id
        JOIN loops entry_loop ON entry_loop.id = entry_turn.loop_id
        WHERE call.id = NEW.id
          AND entry.op = 'read'
          AND entry.status_rx < 400
          AND (entry_loop.sequence || '/' || entry_turn.sequence || '/' || entry.sequence) = native.value
    )
)
BEGIN
    SELECT RAISE(ABORT, 'model call native inputs must be unique successful read coordinates owned by its session');
END;

CREATE VIEW log_responses AS
SELECT le.id, le.loop_id, le.turn_id, le.session_id, le.sequence, le.source, le.origin,
       CASE WHEN json_valid(le.rx) THEN le.rx END AS rx,
       CASE WHEN json_valid(le.tx) THEN COALESCE(json_extract(le.tx, '$.body.raw'), json_extract(le.tx, '$.body'), '') END AS content
FROM log_entries le
    WHERE le.state = 'resolved'
      AND le.op IN ('send', 'done', 'fail', 'kill') AND le.status_rx BETWEEN 200 AND 299
      AND le.source IS NULL AND le.inherited_history = 0
      AND json_valid(le.tx)
      AND json_type(CASE WHEN json_valid(le.rx) THEN le.rx END, '$.repliedTo') = 'array'
      AND typeof(content) = 'text';

CREATE VIEW message_responses AS
SELECT DISTINCT r.id, m.loop_id, m.session_id, r.source, r.content, r.rx
FROM log_responses r
JOIN sessions producer ON producer.id = r.session_id
JOIN json_each(r.rx, '$.repliedTo') reply
JOIN message_sources m ON m.key_path = reply.value AND m.workspace_id = producer.workspace_id
UNION ALL
SELECT r.id, r.loop_id, r.session_id, r.source, r.content, r.rx
FROM log_responses r WHERE json_array_length(r.rx, '$.repliedTo') = 0;

CREATE VIEW message_reply_deliveries AS
SELECT DISTINCT r.id AS source_record_id, r.loop_id, m.workspace_id,
       r.session_id AS producer_session_id, m.session_id AS recipient_session_id
FROM log_responses r
JOIN sessions producer ON producer.id = r.session_id
JOIN json_each(r.rx, '$.repliedTo') reply
JOIN message_sources m ON m.key_path = reply.value AND m.workspace_id = producer.workspace_id
UNION
SELECT r.id, r.loop_id, m.workspace_id, r.session_id, s.sender_session_id
FROM log_responses r
JOIN sessions producer ON producer.id = r.session_id
JOIN json_each(r.rx, '$.repliedTo') reply
JOIN message_sources m ON m.key_path = reply.value AND m.workspace_id = producer.workspace_id
JOIN message_senders s ON s.message_id = m.id;

CREATE VIEW delegated_task_replies AS
SELECT r.id AS source_record_id, producer.parent_session_id AS recipient_session_id
FROM log_responses r
JOIN sessions producer ON producer.id = r.session_id
JOIN json_each(r.rx, '$.repliedTo') reply
JOIN message_sources m ON m.key_path = reply.value AND m.workspace_id = producer.workspace_id
JOIN message_senders s ON s.message_id = m.id
WHERE m.loop_id = r.loop_id AND m.ordinal = 1 AND s.sender_session_id = producer.parent_session_id;

CREATE VIEW delivered_message_replies AS
SELECT d.* FROM message_reply_deliveries d
WHERE NOT EXISTS (
    SELECT 1 FROM delegated_task_replies t
    WHERE t.source_record_id = d.source_record_id AND t.recipient_session_id = d.recipient_session_id
);

CREATE VIEW active_log_entries AS
SELECT le.id, le.session_id, le.loop_id, le.turn_id, le.sequence,
       le.origin, le.source,
       le.deep_hash,
       le.op, le.signal, le.scheme, le.username, le.password,
       le.hostname, le.port, le.pathname, le.query, le.fragment,
       le.tx, le.mimetype_tx,
       le.rx, le.mimetype_rx, le.status_rx, le.weight,
       le.state, le.outcome, le.attrs, le.initial_folded, le.patch, projection.folded
FROM log_entries le
JOIN log_entry_projections projection ON projection.log_entry_id = le.id
WHERE projection.active = 1;

CREATE VIEW ambient_activity_candidates AS
SELECT *
FROM (
    SELECT w.workspace_id,
           le.session_id AS producer_session_id,
           CASE
               WHEN NOT (
                   le.state = 'resolved'
                   AND le.status_rx BETWEEN 200 AND 399
                   AND le.status_rx NOT IN (204, 304)
               ) THEN NULL
               WHEN t.producer = '_plurnk' AND t.kind IN ('operation', 'initialization', 'maintenance') THEN NULL
               WHEN EXISTS (
                   SELECT 1 FROM message_reply_deliveries d
                   WHERE d.source_record_id = le.id AND d.recipient_session_id = w.parent_session_id
               ) THEN NULL
               ELSE w.parent_session_id
           END AS recipient_session_id,
           CASE
               WHEN le.state = 'resolved'
                AND NOT (t.producer = '_plurnk' AND t.kind = 'maintenance')
                AND le.status_rx BETWEEN 200 AND 399
                AND le.status_rx NOT IN (204, 304)
                AND (
                    (
                        le.op IN ('edit', 'kill')
                        AND le.scheme = 'workspace'
                        AND le.hostname IS NULL
                        AND le.pathname IS NOT NULL
                    )
                    OR (
                        le.op IN ('copy', 'move')
                        AND json_valid(le.rx)
                        AND EXISTS (
                            SELECT 1 FROM json_each(le.rx, '$.effects') effect
                            WHERE json_type(effect.value) = 'object'
                              AND substr(CAST(json_extract(effect.value, '$.target') AS TEXT), 1, 13) = 'workspace:///'
                        )
                    )
                )
               THEN 1 ELSE 0
           END AS workspace_broadcast,
           le.id AS source_record_id,
           le.at,
           le.source,
           le.op,
           le.signal,
           le.scheme,
           le.username,
           le.password,
           le.hostname,
           le.port,
           le.pathname,
           le.query,
           le.fragment,
           le.lineMarker AS line_marker,
           le.tx,
           le.mimetype_tx,
           le.rx,
           le.mimetype_rx,
           le.status_rx,
           le.state,
           le.outcome,
           json_remove(le.attrs, '$.__plurnk_curation') AS attrs
    FROM log_entries le
    JOIN sessions w ON w.id = le.session_id
    JOIN turns t ON t.id = le.turn_id
    WHERE le.ambient_event_id IS NULL
      AND le.inherited_history = 0
      AND le.state = 'resolved'
      AND le.status_rx BETWEEN 200 AND 399
      AND le.status_rx NOT IN (204, 304)
      AND COALESCE(json_extract(le.attrs, '$.kind'), '') != 'message'
      AND (
          le.op IN ('edit', 'copy', 'move', 'work', 'fork')
          OR (le.op IN ('send', 'done', 'fail') AND (
              json_extract(CASE WHEN json_valid(le.tx) THEN le.tx END, '$.target') IS NOT NULL
              OR json_type(CASE WHEN json_valid(le.rx) THEN le.rx END, '$.repliedTo') = 'array'
          ))
          OR CASE WHEN json_valid(le.tx) THEN json_type(le.tx, '$.runtime') END = 'text'
          OR (le.op = 'kill' AND COALESCE(le.scheme, 'file') != 'log'
              AND json_extract(CASE WHEN json_valid(le.tx) THEN le.tx END, '$.target') IS NOT NULL)
      )
) candidate
WHERE recipient_session_id IS NOT NULL OR workspace_broadcast = 1;

-- 4. Allow passive-stream environment deltas (`attrs.$.kind = 'passive_stream'`) to address workspace sessions and emit multiple epochs over time.
DROP INDEX IF EXISTS ambient_events_source_identity;
CREATE UNIQUE INDEX ambient_events_source_identity
    ON ambient_events (producer_session_id, kind, source_record_id)
    WHERE kind != 'reply' AND COALESCE(json_extract(attrs, '$.kind'), '') != 'passive_stream';

DROP TRIGGER IF EXISTS ambient_events_structural_audience;
CREATE TRIGGER ambient_events_structural_audience
BEFORE INSERT ON ambient_events
WHEN NOT EXISTS (
    SELECT 1
    FROM sessions producer
    WHERE producer.id = NEW.producer_session_id
      AND producer.workspace_id = NEW.workspace_id
      AND (
          NEW.recipient_session_id IS NULL
          OR NEW.recipient_session_id = producer.parent_session_id
          OR (
              (NEW.kind = 'reply' OR COALESCE(json_extract(NEW.attrs, '$.kind'), '') = 'passive_stream')
              AND EXISTS (
                  SELECT 1 FROM sessions recipient
                  WHERE recipient.id = NEW.recipient_session_id
                    AND recipient.workspace_id = NEW.workspace_id
              )
          )
      )
)
BEGIN
    SELECT RAISE(ABORT, 'ambient event audience must be in the producer workspace; non-reply recipients must be its direct parent');
END;
