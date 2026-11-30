-- {§service-quiescence} — active queued or running loops across the daemon.
-- PREP: quiescence_active_loop_ids
SELECT id
FROM loops
WHERE status IN (100, 102)
ORDER BY id;
