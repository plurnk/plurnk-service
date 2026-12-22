-- Online WAL-consistent backup snapshot and integrity check ({§share}, {§installation}).

-- PREP: backup_snapshot
VACUUM INTO :path;

-- PREP: backup_quick_check
PRAGMA quick_check;
