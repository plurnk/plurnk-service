-- ResourceState invariant queries ({§test-artifact-retention}).
-- Read-only; integration and demo harnesses run these checks over their specimens.

-- PREP: ws_dup_identities
-- {§db-migrations} in PRACTICE: no two rows may share the identity tuple. The
-- Check stored identities independently of the uniqueness constraint.
SELECT e.workspace_id, e.scheme, e.authority, e.pathname, COUNT(*) AS n
FROM entries e GROUP BY e.workspace_id, e.scheme, e.authority, e.pathname
HAVING n > 1;

-- PREP: ws_file_keys
-- {§fs-namespace} fixpoint inputs: every file-class key with its workspace root.
SELECT e.workspace_id, e.pathname, w.project_root
FROM entries e
JOIN workspaces w ON w.id = e.workspace_id
WHERE e.scheme = 'file';

-- PREP: ws_orphan_channels
SELECT COUNT(*) AS n FROM entry_channels c LEFT JOIN entries e ON e.id = c.entry_id WHERE e.id IS NULL;

-- PREP: ws_alien_origin
-- The closed admission set ({§fs-write-surface}): Git and constraint are the only
-- represented file-membership grantors.
SELECT e.workspace_id, e.pathname, e.membership_origin
FROM entries e WHERE e.scheme = 'file' AND e.membership_origin IS NOT NULL
  AND membership_origin NOT IN ('git', 'constraint');

-- PREP: ws_sig_on_nonfile
-- synced_sig is the file-class disk gate; on any other scheme it is machinery leaking.
SELECT COUNT(*) AS n FROM entries WHERE scheme != 'file' AND synced_sig IS NOT NULL;

-- PREP: ws_entry_count
SELECT COUNT(*) AS n FROM entries;

-- PREP: ws_cross_session_completions
-- {§message-completion}: every non-null completion response belongs to the message's recipient session.
SELECT COUNT(*) AS n
FROM message_completions c
JOIN log_entry_rows le ON le.id = c.response_id
JOIN loop_messages m ON m.id = c.message_id
JOIN loops l ON l.id = m.loop_id
WHERE le.origin != 'client' AND le.session_id != l.session_id;
