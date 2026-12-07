-- MIGRATE: 35 mailbox sovereignty and sender loop obligations
-- Released in 12.0.0 and frozen ({§db-migrations}).
-- {§db-migrations} {§message-completion} {§loop-completion}
-- Enforce recipient-session ownership on `message_completions.response_id` and expose `sender_loop_id` on `message_senders`.
CREATE TEMP TABLE IF NOT EXISTS _support_floor_probe (id INTEGER);
CREATE TEMP TRIGGER _support_floor_guard BEFORE INSERT ON _support_floor_probe
WHEN EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'workspaces')
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'workspaces_project_root')
BEGIN
    SELECT RAISE(ABORT, 'database schema (version ' || (SELECT user_version FROM pragma_user_version) || ') precedes the 8.0.0 support floor (schema version 25); point PLURNK_SERVICE_DB_PATH at a new file or move the database and its -wal and -shm sidecars aside once every daemon holding it has stopped ({§db-migrations})');
END;
INSERT INTO _support_floor_probe (id) VALUES (1);
DROP TABLE _support_floor_probe;

UPDATE message_completions
SET response_id = NULL
WHERE response_id IS NOT NULL
  AND (SELECT le.origin FROM log_entry_rows le WHERE le.id = message_completions.response_id) != 'client'
  AND (SELECT le.session_id FROM log_entry_rows le WHERE le.id = message_completions.response_id)
      IS NOT (SELECT l.session_id FROM loop_messages m JOIN loops l ON l.id = m.loop_id WHERE m.id = message_completions.message_id);

CREATE TRIGGER message_completions_same_session_insert
BEFORE INSERT ON message_completions
WHEN NEW.response_id IS NOT NULL
 AND (SELECT le.origin FROM log_entry_rows le WHERE le.id = NEW.response_id) != 'client'
 AND (SELECT le.session_id FROM log_entry_rows le WHERE le.id = NEW.response_id)
     IS NOT (SELECT l.session_id FROM loop_messages m JOIN loops l ON l.id = m.loop_id WHERE m.id = NEW.message_id)
BEGIN
    SELECT RAISE(ABORT, 'message completion response must belong to the message recipient session');
END;

CREATE TRIGGER message_completions_same_session_update
BEFORE UPDATE OF message_id, response_id ON message_completions
WHEN NEW.response_id IS NOT NULL
 AND (SELECT le.origin FROM log_entry_rows le WHERE le.id = NEW.response_id) != 'client'
 AND (SELECT le.session_id FROM log_entry_rows le WHERE le.id = NEW.response_id)
     IS NOT (SELECT l.session_id FROM loop_messages m JOIN loops l ON l.id = m.loop_id WHERE m.id = NEW.message_id)
BEGIN
    SELECT RAISE(ABORT, 'message completion response must belong to the message recipient session');
END;

DROP VIEW IF EXISTS message_senders;
CREATE VIEW message_senders AS
SELECT m.id AS message_id, sender.session_id AS sender_session_id, sender.id AS sender_loop_id
FROM loop_messages m
JOIN turns opened ON opened.id = m.opened_turn_id
JOIN loops sender ON sender.id = opened.loop_id;

DROP VIEW IF EXISTS message_responses;
CREATE VIEW message_responses AS
SELECT DISTINCT r.id, m.loop_id, m.session_id, r.source, r.content, r.rx
FROM log_responses r
JOIN sessions producer ON producer.id = r.session_id
JOIN json_each(r.rx, '$.repliedTo') reply
JOIN message_sources m ON m.key_path = reply.value AND m.workspace_id = producer.workspace_id AND (m.session_id = r.session_id OR r.origin = 'client')
UNION ALL
SELECT r.id, r.loop_id, r.session_id, r.source, r.content, r.rx
FROM log_responses r WHERE json_array_length(r.rx, '$.repliedTo') = 0;

DROP VIEW IF EXISTS message_reply_deliveries;
CREATE VIEW message_reply_deliveries AS
SELECT DISTINCT r.id AS source_record_id, r.loop_id, m.workspace_id,
       r.session_id AS producer_session_id, m.session_id AS recipient_session_id
FROM log_responses r
JOIN sessions producer ON producer.id = r.session_id
JOIN json_each(r.rx, '$.repliedTo') reply
JOIN message_sources m ON m.key_path = reply.value AND m.workspace_id = producer.workspace_id AND r.origin = 'client'
UNION
SELECT r.id, r.loop_id, m.workspace_id, r.session_id, s.sender_session_id
FROM log_responses r
JOIN sessions producer ON producer.id = r.session_id
JOIN json_each(r.rx, '$.repliedTo') reply
JOIN message_sources m ON m.key_path = reply.value AND m.workspace_id = producer.workspace_id AND (m.session_id = r.session_id OR r.origin = 'client')
JOIN message_senders s ON s.message_id = m.id;
