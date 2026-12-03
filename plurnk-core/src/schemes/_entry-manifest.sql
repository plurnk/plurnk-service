-- EntryManifest: the catalog listing a turn 0 find presents.

-- PREP: engine_list_catalog_entries
-- {§execution-output-identity}: canonical entries in one workspace.
-- the commons, a session's own space, or a named space — exactly one owner's rows, its perspective.
SELECT e.id AS entry_id, e.scheme, e.authority, e.pathname, e.default_channel, ec.name AS channel,
    CASE WHEN ec.segmented = 1
         THEN CASE WHEN ec.lines = 0 AND ec.first_line = 1 THEN 0 ELSE ec.first_line + ec.lines - 1 END
         ELSE ec.lines
    END AS lines,
    ec.mimetype, ec.weight AS weight, ec.deep_hash,
    json_extract(e.attributes, '$.sourceProjection.mimetype') AS source_mimetype,
    d.parse_issues, d.summary,
    s.id AS subscription_id,
    CASE WHEN s.closed_at IS NULL
        THEN CAST(unixepoch('now') - unixepoch(s.opened_at) AS INTEGER)
        ELSE NULL
    END AS seconds,
    s.close_status
FROM entries e
JOIN entry_channel_rows ec ON ec.entry_id = e.id
LEFT JOIN derivations d ON d.deep_hash = ec.deep_hash
LEFT JOIN subscriptions s ON s.id = (
    SELECT latest.id
    FROM subscriptions latest
    WHERE latest.entry_id = e.id
    ORDER BY latest.id DESC
    LIMIT 1
)
WHERE e.workspace_id = $workspace_id
  AND ($scheme IS NULL OR e.scheme = $scheme)
  AND ($authority IS NULL OR e.authority = $authority)
ORDER BY e.updated_at ASC, e.id ASC, ec.name;
