-- {§host-resource-cache} Rebuildable read-only host SQLite cache for universal read-only projections.

-- INIT: host_cache_schema
CREATE TABLE IF NOT EXISTS meta (
    key   TEXT NOT NULL PRIMARY KEY,
    value TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS resources (
    id              INTEGER NOT NULL PRIMARY KEY,
    authority       TEXT    NOT NULL,
    pathname        TEXT    NOT NULL,
    mimetype        TEXT    NOT NULL,
    source_mimetype TEXT    NOT NULL,
    content         TEXT    NOT NULL,
    weight          INTEGER NOT NULL,
    lines           INTEGER NOT NULL,
    summary         TEXT,
    deep_hash       TEXT    NOT NULL,
    UNIQUE (authority, pathname)
) STRICT;

CREATE VIRTUAL TABLE IF NOT EXISTS derivation_fts USING fts5(
    content,
    content='resources',
    content_rowid='id',
    tokenize='unicode61 tokenchars ''_'''
);

CREATE TABLE IF NOT EXISTS symbol_defs (
    resource_id INTEGER NOT NULL REFERENCES resources(id) ON DELETE CASCADE,
    name        TEXT    NOT NULL,
    kind        TEXT    NOT NULL,
    container   TEXT,
    line        INTEGER NOT NULL,
    column      INTEGER,
    end_line    INTEGER,
    end_column  INTEGER
) STRICT;

CREATE INDEX IF NOT EXISTS host_symbol_defs_name ON symbol_defs (name);
CREATE INDEX IF NOT EXISTS host_symbol_defs_resource ON symbol_defs (resource_id);

CREATE TABLE IF NOT EXISTS symbol_refs (
    resource_id INTEGER NOT NULL REFERENCES resources(id) ON DELETE CASCADE,
    name        TEXT    NOT NULL,
    kind        TEXT    NOT NULL,
    container   TEXT,
    line        INTEGER NOT NULL,
    column      INTEGER,
    end_line    INTEGER,
    end_column  INTEGER
) STRICT;

CREATE INDEX IF NOT EXISTS host_resources_authority ON resources (authority);
CREATE INDEX IF NOT EXISTS host_symbol_refs_name ON symbol_refs (name);
CREATE INDEX IF NOT EXISTS host_symbol_refs_resource ON symbol_refs (resource_id);

-- PREP: host_begin
BEGIN IMMEDIATE;

-- PREP: host_commit
COMMIT;

-- PREP: host_rollback
ROLLBACK;

-- PREP: host_put_meta
INSERT INTO meta (key, value) VALUES ($key, $value)
ON CONFLICT (key) DO UPDATE SET value = excluded.value;

-- PREP: host_put_resource
INSERT INTO resources (authority, pathname, mimetype, source_mimetype, content, weight, lines, summary, deep_hash)
VALUES ($authority, $pathname, $mimetype, $source_mimetype, $content, $weight, $lines, $summary, $deep_hash)
RETURNING id;

-- PREP: host_index_fts
INSERT INTO derivation_fts (rowid, content)
VALUES ($resource_id, $content);

-- PREP: host_put_symbol_defs_bulk
INSERT INTO symbol_defs (resource_id, name, kind, container, line, column, end_line, end_column)
SELECT $resource_id,
       json_extract(value, '$.name'), json_extract(value, '$.kind'),
       json_extract(value, '$.container'), json_extract(value, '$.line'),
       json_extract(value, '$.column'), json_extract(value, '$.endLine'), json_extract(value, '$.endColumn')
FROM json_each($rows);

-- PREP: host_put_symbol_refs_bulk
INSERT INTO symbol_refs (resource_id, name, kind, container, line, column, end_line, end_column)
SELECT $resource_id,
       json_extract(value, '$.name'), json_extract(value, '$.kind'),
       json_extract(value, '$.container'), json_extract(value, '$.line'),
       json_extract(value, '$.column'), json_extract(value, '$.endLine'), json_extract(value, '$.endColumn')
FROM json_each($rows);

-- PREP: host_optimize_fts
INSERT INTO derivation_fts (derivation_fts) VALUES ('optimize');

-- PREP: host_seal_journal
PRAGMA journal_mode = DELETE;

-- PREP: host_seal_vacuum
VACUUM;
