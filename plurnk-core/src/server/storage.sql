-- {§storage-quota} Physical SQLite limit controls and logical per-workspace / per-session
-- storage attribution queries.

-- EXEC: storage_set_journal_size_limit
PRAGMA journal_size_limit = $limit;

-- EXEC: storage_set_max_page_count
PRAGMA max_page_count = $pages;

-- PREP: storage_read_pragmas
SELECT (SELECT journal_size_limit FROM pragma_journal_size_limit()) AS journalSizeLimit,
       (SELECT max_page_count FROM pragma_max_page_count()) AS maxPageCount;

-- PREP: storage_workspaces
-- Logical database footprint, domain buckets, and metadata per workspace, deduplicated per content hash.
SELECT
    w.id,
    w.name,
    w.project_root,
    w.created_at,
    w.archived_at,
    json_extract(wms.state, '$.key') AS storage_key,
    MAX(
        w.created_at,
        COALESCE((SELECT MAX(e.updated_at) FROM entries e WHERE e.workspace_id = w.id), w.created_at),
        COALESCE((SELECT MAX(le.at) FROM log_entry_rows le JOIN sessions s ON s.id = le.session_id WHERE s.workspace_id = w.id), w.created_at),
        COALESCE((SELECT MAX(s.created_at) FROM sessions s WHERE s.workspace_id = w.id), w.created_at)
    ) AS updated_at,
    (
        COALESCE((
            SELECT SUM(ec.retained_bytes)
            FROM entries e
            JOIN entry_channel_rows ec ON ec.entry_id = e.id
            WHERE e.workspace_id = w.id AND ec.segmented = 1
        ), 0)
        + COALESCE((
            SELECT SUM(length(CAST(c.content AS BLOB)))
            FROM contents c
            WHERE c.id IN (
                SELECT DISTINCT ec.content_id
                FROM entries e
                JOIN entry_channel_rows ec ON ec.entry_id = e.id
                WHERE e.workspace_id = w.id AND ec.content_id IS NOT NULL
                UNION
                SELECT DISTINCT le.tx_content_id
                FROM log_entry_rows le
                JOIN sessions s ON s.id = le.session_id
                WHERE s.workspace_id = w.id
                UNION
                SELECT DISTINCT le.rx_content_id
                FROM log_entry_rows le
                JOIN sessions s ON s.id = le.session_id
                WHERE s.workspace_id = w.id
                UNION
                SELECT DISTINCT le.patch_content_id
                FROM log_entry_rows le
                JOIN sessions s ON s.id = le.session_id
                WHERE s.workspace_id = w.id AND le.patch_content_id IS NOT NULL
                UNION
                SELECT DISTINCT ts.content_id
                FROM turn_source_rows ts
                JOIN turns t ON t.id = ts.turn_id
                JOIN loops l ON l.id = t.loop_id
                JOIN sessions s ON s.id = l.session_id
                WHERE s.workspace_id = w.id
                UNION
                SELECT DISTINCT tsi.content_id
                FROM turn_section_items tsi
                JOIN turns t ON t.id = tsi.turn_id
                JOIN loops l ON l.id = t.loop_id
                JOIN sessions s ON s.id = l.session_id
                WHERE s.workspace_id = w.id
            )
        ), 0)
        + COALESCE((
            SELECT SUM(length(nc.content))
            FROM native_contents nc
            WHERE nc.hash IN (
                SELECT DISTINCT le.native_content_hash
                FROM log_entry_rows le
                JOIN sessions s ON s.id = le.session_id
                WHERE s.workspace_id = w.id AND le.native_content_hash IS NOT NULL
            )
        ), 0)
        + COALESCE((
            SELECT SUM(length(CAST(t.packet AS BLOB)))
            FROM sessions s
            JOIN loops l ON l.session_id = s.id
            JOIN turns t ON t.loop_id = l.id
            WHERE s.workspace_id = w.id AND t.packet IS NOT NULL
        ), 0)
        + COALESCE((
            SELECT SUM(length(CAST(r.response AS BLOB)))
            FROM model_call_responses r
            JOIN inference_calls ic ON ic.id = r.id
            WHERE ic.workspace_id = w.id
        ), 0)
        + COALESCE((
            SELECT SUM(length(CAST(pr.evidence AS BLOB)))
            FROM provider_requests pr
            JOIN inference_calls ic ON ic.id = pr.inference_call_id
            WHERE ic.workspace_id = w.id AND pr.evidence IS NOT NULL
        ), 0)
        + COALESCE((
            SELECT SUM(length(CAST(m.body AS BLOB)) + length(CAST(m.evidence AS BLOB)))
            FROM loop_messages m
            JOIN loops l ON l.id = m.loop_id
            JOIN sessions s ON s.id = l.session_id
            WHERE s.workspace_id = w.id
        ), 0)
    ) AS db_bytes,
    (
        COALESCE((
            SELECT SUM(ec.retained_bytes)
            FROM entries e
            JOIN entry_channel_rows ec ON ec.entry_id = e.id
            WHERE e.workspace_id = w.id
              AND e.scheme IN ('workspace', 'session')
              AND e.pathname <> ''
              AND ec.segmented = 1
        ), 0)
        + COALESCE((
            SELECT SUM(length(CAST(c.content AS BLOB)))
            FROM contents c
            WHERE c.id IN (
                SELECT DISTINCT ec.content_id
                FROM entries e
                JOIN entry_channel_rows ec ON ec.entry_id = e.id
                WHERE e.workspace_id = w.id
                  AND e.scheme IN ('workspace', 'session')
                  AND e.pathname <> ''
                  AND ec.content_id IS NOT NULL
            )
        ), 0)
    ) AS extended_bytes,
    (
        COALESCE((
            SELECT SUM(length(CAST(r.response AS BLOB)))
            FROM model_call_responses r
            JOIN inference_calls ic ON ic.id = r.id
            WHERE ic.workspace_id = w.id
        ), 0)
        + COALESCE((
            SELECT SUM(length(CAST(pr.evidence AS BLOB)))
            FROM provider_requests pr
            JOIN inference_calls ic ON ic.id = pr.inference_call_id
            WHERE ic.workspace_id = w.id AND pr.evidence IS NOT NULL
        ), 0)
        + COALESCE((
            SELECT SUM(length(CAST(m.body AS BLOB)) + length(CAST(m.evidence AS BLOB)))
            FROM loop_messages m
            JOIN loops l ON l.id = m.loop_id
            JOIN sessions s ON s.id = l.session_id
            WHERE s.workspace_id = w.id
        ), 0)
        + COALESCE((
            SELECT SUM(length(CAST(t.packet AS BLOB)))
            FROM sessions s
            JOIN loops l ON l.session_id = s.id
            JOIN turns t ON t.loop_id = l.id
            WHERE s.workspace_id = w.id AND t.packet IS NOT NULL
        ), 0)
        + COALESCE((
            SELECT SUM(length(nc.content))
            FROM native_contents nc
            WHERE nc.hash IN (
                SELECT DISTINCT le.native_content_hash
                FROM log_entry_rows le
                JOIN sessions s ON s.id = le.session_id
                WHERE s.workspace_id = w.id AND le.native_content_hash IS NOT NULL
            )
        ), 0)
        + COALESCE((
            SELECT SUM(length(CAST(c.content AS BLOB)))
            FROM contents c
            WHERE c.id IN (
                SELECT DISTINCT le.tx_content_id
                FROM log_entry_rows le
                JOIN sessions s ON s.id = le.session_id
                WHERE s.workspace_id = w.id
                UNION
                SELECT DISTINCT le.rx_content_id
                FROM log_entry_rows le
                JOIN sessions s ON s.id = le.session_id
                WHERE s.workspace_id = w.id
                UNION
                SELECT DISTINCT le.patch_content_id
                FROM log_entry_rows le
                JOIN sessions s ON s.id = le.session_id
                WHERE s.workspace_id = w.id AND le.patch_content_id IS NOT NULL
                UNION
                SELECT DISTINCT ts.content_id
                FROM turn_source_rows ts
                JOIN turns t ON t.id = ts.turn_id
                JOIN loops l ON l.id = t.loop_id
                JOIN sessions s ON s.id = l.session_id
                WHERE s.workspace_id = w.id
                UNION
                SELECT DISTINCT tsi.content_id
                FROM turn_section_items tsi
                JOIN turns t ON t.id = tsi.turn_id
                JOIN loops l ON l.id = t.loop_id
                JOIN sessions s ON s.id = l.session_id
                WHERE s.workspace_id = w.id
            )
            AND c.id NOT IN (
                SELECT DISTINCT ec.content_id
                FROM entries e
                JOIN entry_channel_rows ec ON ec.entry_id = e.id
                WHERE e.workspace_id = w.id
                  AND e.scheme IN ('workspace', 'session')
                  AND e.pathname <> ''
                  AND ec.content_id IS NOT NULL
            )
        ), 0)
    ) AS sessions_bytes
FROM workspaces w
LEFT JOIN workspace_module_state wms
  ON wms.workspace_id = w.id AND wms.namespace_owner = '@plurnk/plurnk-service/storage'
ORDER BY w.id ASC;

-- PREP: storage_daemon_buckets
-- Daemon-wide deduplicated Extended Storage and session history byte counts.
SELECT
    (
        COALESCE((
            SELECT SUM(ec.retained_bytes)
            FROM entries e
            JOIN entry_channel_rows ec ON ec.entry_id = e.id
            WHERE e.scheme IN ('workspace', 'session')
              AND e.pathname <> ''
              AND ec.segmented = 1
        ), 0)
        + COALESCE((
            SELECT SUM(length(CAST(c.content AS BLOB)))
            FROM contents c
            WHERE c.id IN (
                SELECT DISTINCT ec.content_id
                FROM entries e
                JOIN entry_channel_rows ec ON ec.entry_id = e.id
                WHERE e.scheme IN ('workspace', 'session')
                  AND e.pathname <> ''
                  AND ec.content_id IS NOT NULL
            )
        ), 0)
    ) AS extended_bytes,
    (
        COALESCE((
            SELECT SUM(length(CAST(r.response AS BLOB)))
            FROM model_call_responses r
        ), 0)
        + COALESCE((
            SELECT SUM(length(CAST(pr.evidence AS BLOB)))
            FROM provider_requests pr
            WHERE pr.evidence IS NOT NULL
        ), 0)
        + COALESCE((
            SELECT SUM(length(CAST(m.body AS BLOB)) + length(CAST(m.evidence AS BLOB)))
            FROM loop_messages m
        ), 0)
        + COALESCE((
            SELECT SUM(length(CAST(t.packet AS BLOB)))
            FROM turns t
            WHERE t.packet IS NOT NULL
        ), 0)
        + COALESCE((
            SELECT SUM(length(nc.content))
            FROM native_contents nc
            WHERE nc.hash IN (
                SELECT DISTINCT native_content_hash
                FROM log_entry_rows
                WHERE native_content_hash IS NOT NULL
            )
        ), 0)
        + COALESCE((
            SELECT SUM(length(CAST(c.content AS BLOB)))
            FROM contents c
            WHERE c.id IN (
                SELECT DISTINCT tx_content_id FROM log_entry_rows
                UNION
                SELECT DISTINCT rx_content_id FROM log_entry_rows
                UNION
                SELECT DISTINCT patch_content_id FROM log_entry_rows WHERE patch_content_id IS NOT NULL
                UNION
                SELECT DISTINCT content_id FROM turn_source_rows
                UNION
                SELECT DISTINCT content_id FROM turn_section_items
            )
            AND c.id NOT IN (
                SELECT DISTINCT ec.content_id
                FROM entries e
                JOIN entry_channel_rows ec ON ec.entry_id = e.id
                WHERE e.scheme IN ('workspace', 'session')
                  AND e.pathname <> ''
                  AND ec.content_id IS NOT NULL
            )
        ), 0)
    ) AS sessions_bytes;

-- PREP: storage_workspace_extended_entries
-- Top Extended Storage entries (`workspace:///` and `session://<name>/*`) for one workspace.
SELECT
    e.scheme,
    e.authority,
    e.pathname,
    e.updated_at,
    (
        COALESCE((
            SELECT SUM(ec.retained_bytes)
            FROM entry_channel_rows ec
            WHERE ec.entry_id = e.id AND ec.segmented = 1
        ), 0)
        + COALESCE((
            SELECT SUM(length(CAST(c.content AS BLOB)))
            FROM contents c
            WHERE c.id IN (
                SELECT DISTINCT ec.content_id
                FROM entry_channel_rows ec
                WHERE ec.entry_id = e.id AND ec.content_id IS NOT NULL
            )
        ), 0)
    ) AS bytes
FROM entries e
WHERE e.workspace_id = $workspace_id
  AND e.scheme IN ('workspace', 'session')
  AND e.pathname <> ''
ORDER BY bytes DESC, e.scheme ASC, e.authority ASC, e.pathname ASC
LIMIT $limit;

-- PREP: storage_workspace_exec_entries
-- {§storage-quota} Settled execution output entries (`exec:///`) without open subscriptions for one workspace.
SELECT
    e.scheme,
    e.authority,
    e.pathname,
    e.updated_at,
    (
        COALESCE((
            SELECT SUM(ec.retained_bytes)
            FROM entry_channel_rows ec
            WHERE ec.entry_id = e.id AND ec.segmented = 1
        ), 0)
        + COALESCE((
            SELECT SUM(length(CAST(c.content AS BLOB)))
            FROM contents c
            WHERE c.id IN (
                SELECT DISTINCT ec.content_id
                FROM entry_channel_rows ec
                WHERE ec.entry_id = e.id AND ec.content_id IS NOT NULL
            )
        ), 0)
    ) AS bytes
FROM entries e
WHERE e.workspace_id = $workspace_id
  AND e.scheme = 'exec'
  AND e.pathname <> ''
  AND NOT EXISTS (
      SELECT 1 FROM subscriptions sub
      WHERE sub.entry_id = e.id AND sub.closed_at IS NULL
  )
ORDER BY bytes DESC, e.pathname ASC
LIMIT $limit;

-- PREP: storage_workspace_sessions
-- Model-origin sessions of one workspace with total subtree bytes and exclusive bytes that
-- deleting the session subtree + content GC will physically release.
WITH RECURSIVE subtree(root_id, member_id) AS (
    SELECT id, id FROM sessions WHERE workspace_id = $workspace_id AND origin = 'model'
    UNION
    SELECT st.root_id, child.id
    FROM sessions child
    JOIN subtree st ON child.parent_session_id = st.member_id
    WHERE child.workspace_id = $workspace_id
)
SELECT
    s.id,
    s.name,
    s.title,
    s.archived_at,
    MAX(
        s.created_at,
        COALESCE((
            SELECT MAX(le.at)
            FROM log_entry_rows le
            WHERE le.session_id IN (SELECT member_id FROM subtree WHERE root_id = s.id)
        ), s.created_at)
    ) AS updated_at,
    CASE
        WHEN EXISTS (
            SELECT 1 FROM loops l
            WHERE l.session_id IN (SELECT member_id FROM subtree WHERE root_id = s.id)
              AND l.status IN (100, 102, 202)
        ) OR EXISTS (
            SELECT 1 FROM subscriptions sub
            WHERE sub.session_id IN (SELECT member_id FROM subtree WHERE root_id = s.id)
              AND sub.closed_at IS NULL
        ) THEN 1
        ELSE 0
    END AS active,
    (
        COALESCE((
            SELECT SUM(length(CAST(r.response AS BLOB)))
            FROM model_call_responses r
            JOIN inference_calls ic ON ic.id = r.id
            JOIN turns t ON t.id = ic.turn_id
            JOIN loops l ON l.id = t.loop_id
            WHERE l.session_id IN (SELECT member_id FROM subtree WHERE root_id = s.id)
        ), 0)
        + COALESCE((
            SELECT SUM(length(CAST(pr.evidence AS BLOB)))
            FROM provider_requests pr
            JOIN inference_calls ic ON ic.id = pr.inference_call_id
            JOIN turns t ON t.id = ic.turn_id
            JOIN loops l ON l.id = t.loop_id
            WHERE l.session_id IN (SELECT member_id FROM subtree WHERE root_id = s.id)
              AND pr.evidence IS NOT NULL
        ), 0)
        + COALESCE((
            SELECT SUM(length(CAST(m.body AS BLOB)) + length(CAST(m.evidence AS BLOB)))
            FROM loop_messages m
            JOIN loops l ON l.id = m.loop_id
            WHERE l.session_id IN (SELECT member_id FROM subtree WHERE root_id = s.id)
        ), 0)
        + COALESCE((
            SELECT SUM(length(CAST(t.packet AS BLOB)))
            FROM loops l
            JOIN turns t ON t.loop_id = l.id
            WHERE l.session_id IN (SELECT member_id FROM subtree WHERE root_id = s.id)
              AND t.packet IS NOT NULL
        ), 0)
        + COALESCE((
            SELECT SUM(length(CAST(c.content AS BLOB)))
            FROM contents c
            WHERE c.id IN (
                SELECT DISTINCT le.tx_content_id FROM log_entry_rows le
                WHERE le.session_id IN (SELECT member_id FROM subtree WHERE root_id = s.id)
                UNION
                SELECT DISTINCT le.rx_content_id FROM log_entry_rows le
                WHERE le.session_id IN (SELECT member_id FROM subtree WHERE root_id = s.id)
                UNION
                SELECT DISTINCT le.patch_content_id FROM log_entry_rows le
                WHERE le.session_id IN (SELECT member_id FROM subtree WHERE root_id = s.id)
                  AND le.patch_content_id IS NOT NULL
                UNION
                SELECT DISTINCT ts.content_id FROM turn_source_rows ts
                JOIN turns t ON t.id = ts.turn_id
                JOIN loops l ON l.id = t.loop_id
                WHERE l.session_id IN (SELECT member_id FROM subtree WHERE root_id = s.id)
                UNION
                SELECT DISTINCT tsi.content_id FROM turn_section_items tsi
                JOIN turns t ON t.id = tsi.turn_id
                JOIN loops l ON l.id = t.loop_id
                WHERE l.session_id IN (SELECT member_id FROM subtree WHERE root_id = s.id)
            )
        ), 0)
        + COALESCE((
            SELECT SUM(length(nc.content))
            FROM native_contents nc
            WHERE nc.hash IN (
                SELECT DISTINCT le.native_content_hash FROM log_entry_rows le
                WHERE le.session_id IN (SELECT member_id FROM subtree WHERE root_id = s.id)
                  AND le.native_content_hash IS NOT NULL
            )
        ), 0)
    ) AS total_bytes,
    (
        COALESCE((
            SELECT SUM(length(CAST(r.response AS BLOB)))
            FROM model_call_responses r
            JOIN inference_calls ic ON ic.id = r.id
            JOIN turns t ON t.id = ic.turn_id
            JOIN loops l ON l.id = t.loop_id
            WHERE l.session_id IN (SELECT member_id FROM subtree WHERE root_id = s.id)
        ), 0)
        + COALESCE((
            SELECT SUM(length(CAST(pr.evidence AS BLOB)))
            FROM provider_requests pr
            JOIN inference_calls ic ON ic.id = pr.inference_call_id
            JOIN turns t ON t.id = ic.turn_id
            JOIN loops l ON l.id = t.loop_id
            WHERE l.session_id IN (SELECT member_id FROM subtree WHERE root_id = s.id)
              AND pr.evidence IS NOT NULL
        ), 0)
        + COALESCE((
            SELECT SUM(length(CAST(m.body AS BLOB)) + length(CAST(m.evidence AS BLOB)))
            FROM loop_messages m
            JOIN loops l ON l.id = m.loop_id
            WHERE l.session_id IN (SELECT member_id FROM subtree WHERE root_id = s.id)
        ), 0)
        + COALESCE((
            SELECT SUM(length(CAST(t.packet AS BLOB)))
            FROM loops l
            JOIN turns t ON t.loop_id = l.id
            WHERE l.session_id IN (SELECT member_id FROM subtree WHERE root_id = s.id)
              AND t.packet IS NOT NULL
        ), 0)
        + COALESCE((
            SELECT SUM(length(CAST(c.content AS BLOB)))
            FROM contents c
            WHERE c.id IN (
                SELECT DISTINCT le.tx_content_id FROM log_entry_rows le
                WHERE le.session_id IN (SELECT member_id FROM subtree WHERE root_id = s.id)
                UNION
                SELECT DISTINCT le.rx_content_id FROM log_entry_rows le
                WHERE le.session_id IN (SELECT member_id FROM subtree WHERE root_id = s.id)
                UNION
                SELECT DISTINCT le.patch_content_id FROM log_entry_rows le
                WHERE le.session_id IN (SELECT member_id FROM subtree WHERE root_id = s.id)
                  AND le.patch_content_id IS NOT NULL
                UNION
                SELECT DISTINCT ts.content_id FROM turn_source_rows ts
                JOIN turns t ON t.id = ts.turn_id
                JOIN loops l ON l.id = t.loop_id
                WHERE l.session_id IN (SELECT member_id FROM subtree WHERE root_id = s.id)
                UNION
                SELECT DISTINCT tsi.content_id FROM turn_section_items tsi
                JOIN turns t ON t.id = tsi.turn_id
                JOIN loops l ON l.id = t.loop_id
                WHERE l.session_id IN (SELECT member_id FROM subtree WHERE root_id = s.id)
            )
            AND NOT EXISTS (SELECT 1 FROM entry_channel_rows ec WHERE ec.content_id = c.id)
            AND NOT EXISTS (SELECT 1 FROM derivations d WHERE d.content_id = c.id)
            AND NOT EXISTS (
                SELECT 1 FROM log_entry_rows le
                WHERE (le.tx_content_id = c.id OR le.rx_content_id = c.id OR le.patch_content_id = c.id)
                  AND le.session_id NOT IN (SELECT member_id FROM subtree WHERE root_id = s.id)
            )
            AND NOT EXISTS (
                SELECT 1 FROM turn_source_rows ts
                JOIN turns t ON t.id = ts.turn_id
                JOIN loops l ON l.id = t.loop_id
                WHERE ts.content_id = c.id
                  AND l.session_id NOT IN (SELECT member_id FROM subtree WHERE root_id = s.id)
            )
            AND NOT EXISTS (
                SELECT 1
                FROM turn_section_items other_tsi
                JOIN turns other_t ON other_t.id = other_tsi.turn_id
                JOIN loops other_l ON other_l.id = other_t.loop_id
                WHERE other_tsi.content_id = c.id
                  AND other_l.session_id NOT IN (SELECT member_id FROM subtree WHERE root_id = s.id)
            )
        ), 0)
        + COALESCE((
            SELECT SUM(length(nc.content))
            FROM native_contents nc
            WHERE nc.hash IN (
                SELECT DISTINCT le.native_content_hash FROM log_entry_rows le
                WHERE le.session_id IN (SELECT member_id FROM subtree WHERE root_id = s.id)
                  AND le.native_content_hash IS NOT NULL
            )
            AND NOT EXISTS (
                SELECT 1 FROM log_entry_rows le
                WHERE le.native_content_hash = nc.hash
                  AND le.session_id NOT IN (SELECT member_id FROM subtree WHERE root_id = s.id)
            )
        ), 0)
    ) AS exclusive_bytes
FROM sessions s
WHERE s.workspace_id = $workspace_id AND s.origin = 'model'
ORDER BY exclusive_bytes DESC, total_bytes DESC, s.id ASC;

-- PREP: storage_session_descendants
-- {§storage-quota} Strict descendant model session IDs (`work` children, `fork` children, and deeper
-- descendants) rooted under `$session_id` within `$workspace_id`, excluding `$session_id` itself.
WITH RECURSIVE descendants(id) AS (
    SELECT id
    FROM sessions
    WHERE workspace_id = $workspace_id
      AND parent_session_id = $session_id
      AND origin = 'model'
    UNION
    SELECT child.id
    FROM sessions child
    JOIN descendants d ON child.parent_session_id = d.id
    WHERE child.workspace_id = $workspace_id
      AND child.origin = 'model'
)
SELECT id FROM descendants;

-- PREP: storage_delete_workspace_file_entries
-- {§storage-quota} Remove file entries for an exact path or literal folder subtree deleted via plurnk.storage remove_path.
DELETE FROM entries
WHERE workspace_id = $workspace_id
  AND scheme = 'file'
  AND authority = ''
  AND (
    pathname = $exact_path
    OR (pathname >= ($exact_path || '/') AND pathname < ($exact_path || '0'))
  );

-- PREP: storage_delete_workspace_creation_constraints
-- {§storage-quota} Remove exact creation records beneath a literal path deleted via plurnk.storage remove_path.
DELETE FROM workspace_constraints
WHERE workspace_id = $workspace_id
  AND source = 'create'
  AND (
    glob = $exact_path
    OR (glob >= ($exact_path || '/') AND glob < ($exact_path || '0'))
  );
