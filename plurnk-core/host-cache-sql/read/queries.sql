-- {§host-resource-cache} Read-only queries against the shared host SQLite cache (host.db).

-- PREP: host_get_meta
SELECT value FROM meta WHERE key = $key;

-- PREP: host_count_resources
SELECT COUNT(*) AS count FROM resources;

-- PREP: host_list_catalog
SELECT pathname, mimetype, source_mimetype, weight, lines, summary
FROM resources
WHERE authority = $authority
ORDER BY pathname COLLATE BINARY;

-- PREP: host_get_resource
SELECT id, pathname, mimetype, source_mimetype, content, weight, lines, summary, deep_hash
FROM resources
WHERE authority = $authority AND pathname = $pathname;

-- PREP: host_fts_rank_candidates
WITH candidates AS MATERIALIZED (
    SELECT value AS pathname
    FROM json_each($pathnames)
), matches AS MATERIALIZED (
    SELECT r.pathname, r.content,
           highlight(derivation_fts, 0, $open, $close) AS highlighted,
           bm25(derivation_fts) AS rank
    FROM derivation_fts f
    JOIN resources r ON r.id = f.rowid
    JOIN candidates c ON c.pathname = r.pathname
    WHERE r.authority = $authority
      AND f.content MATCH $query
)
SELECT m.pathname, m.content, m.highlighted
FROM matches m
ORDER BY m.rank, m.pathname COLLATE BINARY;

-- PREP: host_graph_match_candidates
WITH candidates AS MATERIALIZED (
    SELECT value AS pathname
    FROM json_each($pathnames)
),
authority_resources AS MATERIALIZED (
    SELECT r.id, r.pathname, r.content
    FROM resources r
    JOIN candidates c ON c.pathname = r.pathname
    WHERE r.authority = $authority
),
sources AS (
    SELECT DISTINCT d.resource_id,
           CASE WHEN d.container IS NULL THEN $name ELSE d.container || '.' || $name END AS qualified
    FROM symbol_defs d
    JOIN authority_resources ar ON ar.id = d.resource_id
    WHERE d.name = $name
),
targets AS (
    SELECT DISTINCT r.name
    FROM symbol_refs r
    JOIN sources s ON s.resource_id = r.resource_id AND r.container IS s.qualified
),
hits AS (
    SELECT d.resource_id, d.line, d.column, COALESCE(d.end_line, d.line) AS end_line, d.end_column
    FROM symbol_defs d
    JOIN authority_resources ar ON ar.id = d.resource_id
    WHERE ($direction = '' AND d.name = $name)
       OR ($direction = '>' AND d.name IN (SELECT name FROM targets))
    UNION
    SELECT r.resource_id, r.line, r.column, r.end_line, r.end_column
    FROM symbol_refs r
    JOIN authority_resources ar ON ar.id = r.resource_id
    WHERE $direction = '<' AND r.name = $name
)
SELECT DISTINCT ar.pathname, ar.content, h.line, h.column, h.end_line, h.end_column
FROM authority_resources ar
JOIN hits h ON h.resource_id = ar.id
ORDER BY ar.pathname COLLATE BINARY, h.line, h.column, h.end_line, h.end_column;
