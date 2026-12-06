-- Offline read-only schema probe ({§db-migrations}).

-- PREP: usage_schema_info
SELECT (SELECT user_version FROM pragma_user_version) AS user_version,
       EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'workspaces') AS has_tables;
