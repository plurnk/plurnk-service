-- {§db-migrations} {§log-history-projection}: daemon-wide entity and event primary keys
-- advance monotonically through `entity_sequences` and never reuse deleted high-water IDs (#1698).

-- INIT: workspaces_advance_sequence
DROP TRIGGER IF EXISTS workspaces_advance_sequence;
CREATE TRIGGER workspaces_advance_sequence
AFTER INSERT ON workspaces
BEGIN
    SELECT CASE
        WHEN NEW.id <= COALESCE((SELECT seq FROM entity_sequences WHERE name = 'workspaces'), 0)
         AND NOT EXISTS (SELECT 1 FROM workspaces WHERE id > NEW.id)
        THEN RAISE(ABORT, 'deleted high-water entity id cannot be reused; allocate id from entity_sequences')
    END;
    INSERT INTO entity_sequences (name, seq) VALUES ('workspaces', NEW.id)
    ON CONFLICT (name) DO UPDATE SET seq = MAX(entity_sequences.seq, excluded.seq);
END;

-- INIT: sessions_advance_sequence
DROP TRIGGER IF EXISTS sessions_advance_sequence;
CREATE TRIGGER sessions_advance_sequence
AFTER INSERT ON sessions
BEGIN
    SELECT CASE
        WHEN NEW.id <= COALESCE((SELECT seq FROM entity_sequences WHERE name = 'sessions'), 0)
         AND NOT EXISTS (SELECT 1 FROM sessions WHERE id > NEW.id)
        THEN RAISE(ABORT, 'deleted high-water entity id cannot be reused; allocate id from entity_sequences')
    END;
    INSERT INTO entity_sequences (name, seq) VALUES ('sessions', NEW.id)
    ON CONFLICT (name) DO UPDATE SET seq = MAX(entity_sequences.seq, excluded.seq);
END;

-- INIT: ambient_events_advance_sequence
DROP TRIGGER IF EXISTS ambient_events_advance_sequence;
CREATE TRIGGER ambient_events_advance_sequence
AFTER INSERT ON ambient_events
BEGIN
    SELECT CASE
        WHEN NEW.id <= COALESCE((SELECT seq FROM entity_sequences WHERE name = 'ambient_events'), 0)
         AND NOT EXISTS (SELECT 1 FROM ambient_events WHERE id > NEW.id)
        THEN RAISE(ABORT, 'deleted high-water entity id cannot be reused; allocate id from entity_sequences')
    END;
    INSERT INTO entity_sequences (name, seq) VALUES ('ambient_events', NEW.id)
    ON CONFLICT (name) DO UPDATE SET seq = MAX(entity_sequences.seq, excluded.seq);
END;

-- INIT: loops_advance_sequence
DROP TRIGGER IF EXISTS loops_advance_sequence;
CREATE TRIGGER loops_advance_sequence
AFTER INSERT ON loops
BEGIN
    SELECT CASE
        WHEN NEW.id <= COALESCE((SELECT seq FROM entity_sequences WHERE name = 'loops'), 0)
         AND NOT EXISTS (SELECT 1 FROM loops WHERE id > NEW.id)
        THEN RAISE(ABORT, 'deleted high-water entity id cannot be reused; allocate id from entity_sequences')
    END;
    INSERT INTO entity_sequences (name, seq) VALUES ('loops', NEW.id)
    ON CONFLICT (name) DO UPDATE SET seq = MAX(entity_sequences.seq, excluded.seq);
END;

-- INIT: turns_advance_sequence
DROP TRIGGER IF EXISTS turns_advance_sequence;
CREATE TRIGGER turns_advance_sequence
AFTER INSERT ON turns
BEGIN
    SELECT CASE
        WHEN NEW.id <= COALESCE((SELECT seq FROM entity_sequences WHERE name = 'turns'), 0)
         AND NOT EXISTS (SELECT 1 FROM turns WHERE id > NEW.id)
        THEN RAISE(ABORT, 'deleted high-water entity id cannot be reused; allocate id from entity_sequences')
    END;
    INSERT INTO entity_sequences (name, seq) VALUES ('turns', NEW.id)
    ON CONFLICT (name) DO UPDATE SET seq = MAX(entity_sequences.seq, excluded.seq);
END;

-- INIT: loop_messages_advance_sequence
DROP TRIGGER IF EXISTS loop_messages_advance_sequence;
CREATE TRIGGER loop_messages_advance_sequence
AFTER INSERT ON loop_messages
BEGIN
    SELECT CASE
        WHEN NEW.id <= COALESCE((SELECT seq FROM entity_sequences WHERE name = 'loop_messages'), 0)
         AND NOT EXISTS (SELECT 1 FROM loop_messages WHERE id > NEW.id)
        THEN RAISE(ABORT, 'deleted high-water entity id cannot be reused; allocate id from entity_sequences')
    END;
    INSERT INTO entity_sequences (name, seq) VALUES ('loop_messages', NEW.id)
    ON CONFLICT (name) DO UPDATE SET seq = MAX(entity_sequences.seq, excluded.seq);
END;

-- INIT: inference_calls_advance_sequence
DROP TRIGGER IF EXISTS inference_calls_advance_sequence;
CREATE TRIGGER inference_calls_advance_sequence
AFTER INSERT ON inference_calls
BEGIN
    SELECT CASE
        WHEN NEW.id <= COALESCE((SELECT seq FROM entity_sequences WHERE name = 'inference_calls'), 0)
         AND NOT EXISTS (SELECT 1 FROM inference_calls WHERE id > NEW.id)
        THEN RAISE(ABORT, 'deleted high-water entity id cannot be reused; allocate id from entity_sequences')
    END;
    INSERT INTO entity_sequences (name, seq) VALUES ('inference_calls', NEW.id)
    ON CONFLICT (name) DO UPDATE SET seq = MAX(entity_sequences.seq, excluded.seq);
END;

-- INIT: turn_attempts_advance_sequence
DROP TRIGGER IF EXISTS turn_attempts_advance_sequence;
CREATE TRIGGER turn_attempts_advance_sequence
AFTER INSERT ON turn_attempts
BEGIN
    SELECT CASE
        WHEN NEW.id <= COALESCE((SELECT seq FROM entity_sequences WHERE name = 'turn_attempts'), 0)
         AND NOT EXISTS (SELECT 1 FROM turn_attempts WHERE id > NEW.id)
        THEN RAISE(ABORT, 'deleted high-water entity id cannot be reused; allocate id from entity_sequences')
    END;
    INSERT INTO entity_sequences (name, seq) VALUES ('turn_attempts', NEW.id)
    ON CONFLICT (name) DO UPDATE SET seq = MAX(entity_sequences.seq, excluded.seq);
END;

-- INIT: provider_requests_advance_sequence
DROP TRIGGER IF EXISTS provider_requests_advance_sequence;
CREATE TRIGGER provider_requests_advance_sequence
AFTER INSERT ON provider_requests
BEGIN
    SELECT CASE
        WHEN NEW.id <= COALESCE((SELECT seq FROM entity_sequences WHERE name = 'provider_requests'), 0)
         AND NOT EXISTS (SELECT 1 FROM provider_requests WHERE id > NEW.id)
        THEN RAISE(ABORT, 'deleted high-water entity id cannot be reused; allocate id from entity_sequences')
    END;
    INSERT INTO entity_sequences (name, seq) VALUES ('provider_requests', NEW.id)
    ON CONFLICT (name) DO UPDATE SET seq = MAX(entity_sequences.seq, excluded.seq);
END;

-- INIT: entries_advance_sequence
DROP TRIGGER IF EXISTS entries_advance_sequence;
CREATE TRIGGER entries_advance_sequence
AFTER INSERT ON entries
BEGIN
    SELECT CASE
        WHEN NEW.id <= COALESCE((SELECT seq FROM entity_sequences WHERE name = 'entries'), 0)
         AND NOT EXISTS (SELECT 1 FROM entries WHERE id > NEW.id)
        THEN RAISE(ABORT, 'deleted high-water entity id cannot be reused; allocate id from entity_sequences')
    END;
    INSERT INTO entity_sequences (name, seq) VALUES ('entries', NEW.id)
    ON CONFLICT (name) DO UPDATE SET seq = MAX(entity_sequences.seq, excluded.seq);
END;

-- INIT: subscriptions_advance_sequence
DROP TRIGGER IF EXISTS subscriptions_advance_sequence;
CREATE TRIGGER subscriptions_advance_sequence
AFTER INSERT ON subscriptions
BEGIN
    SELECT CASE
        WHEN NEW.id <= COALESCE((SELECT seq FROM entity_sequences WHERE name = 'subscriptions'), 0)
         AND NOT EXISTS (SELECT 1 FROM subscriptions WHERE id > NEW.id)
        THEN RAISE(ABORT, 'deleted high-water entity id cannot be reused; allocate id from entity_sequences')
    END;
    INSERT INTO entity_sequences (name, seq) VALUES ('subscriptions', NEW.id)
    ON CONFLICT (name) DO UPDATE SET seq = MAX(entity_sequences.seq, excluded.seq);
END;

-- INIT: subscription_publications_advance_sequence
DROP TRIGGER IF EXISTS subscription_publications_advance_sequence;
CREATE TRIGGER subscription_publications_advance_sequence
AFTER INSERT ON subscription_publications
BEGIN
    SELECT CASE
        WHEN NEW.id <= COALESCE((SELECT seq FROM entity_sequences WHERE name = 'subscription_publications'), 0)
         AND NOT EXISTS (SELECT 1 FROM subscription_publications WHERE id > NEW.id)
        THEN RAISE(ABORT, 'deleted high-water entity id cannot be reused; allocate id from entity_sequences')
    END;
    INSERT INTO entity_sequences (name, seq) VALUES ('subscription_publications', NEW.id)
    ON CONFLICT (name) DO UPDATE SET seq = MAX(entity_sequences.seq, excluded.seq);
END;

-- INIT: log_entry_rows_advance_sequence
DROP TRIGGER IF EXISTS log_entry_rows_advance_sequence;
CREATE TRIGGER log_entry_rows_advance_sequence
AFTER INSERT ON log_entry_rows
BEGIN
    SELECT CASE
        WHEN NEW.id <= COALESCE((SELECT seq FROM entity_sequences WHERE name = 'log_entry_rows'), 0)
         AND NOT EXISTS (SELECT 1 FROM log_entry_rows WHERE id > NEW.id)
        THEN RAISE(ABORT, 'deleted high-water entity id cannot be reused; allocate id from entity_sequences')
    END;
    INSERT INTO entity_sequences (name, seq) VALUES ('log_entry_rows', NEW.id)
    ON CONFLICT (name) DO UPDATE SET seq = MAX(entity_sequences.seq, excluded.seq);
END;
