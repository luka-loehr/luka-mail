PRAGMA foreign_keys = ON;

-- Reviewed batch selections are immutable 24-hour snapshots. Storing the
-- original identity and folder lets execution detect drift instead of acting
-- on a different mailbox state than the operator reviewed.
CREATE TABLE IF NOT EXISTS mail_selections (
  id TEXT PRIMARY KEY,
  key_id TEXT NOT NULL REFERENCES api_keys(id) ON DELETE CASCADE,
  name TEXT,
  identity_address TEXT NOT NULL,
  folder TEXT NOT NULL,
  query TEXT NOT NULL DEFAULT '',
  mode TEXT NOT NULL CHECK (mode IN ('all', 'duplicates', 'thread-earlier')),
  selected_count INTEGER NOT NULL CHECK (selected_count >= 0),
  retained_count INTEGER NOT NULL CHECK (retained_count >= 0),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  expires_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS mail_selections_key_name_idx
  ON mail_selections(key_id, name) WHERE name IS NOT NULL;
CREATE INDEX IF NOT EXISTS mail_selections_expiry_idx ON mail_selections(expires_at);
CREATE INDEX IF NOT EXISTS mail_selections_key_identity_idx ON mail_selections(key_id, identity_address);

CREATE TABLE IF NOT EXISTS mail_selection_items (
  selection_id TEXT NOT NULL REFERENCES mail_selections(id) ON DELETE CASCADE,
  message_id TEXT NOT NULL,
  identity_address TEXT NOT NULL,
  original_folder TEXT NOT NULL,
  retained INTEGER NOT NULL DEFAULT 0 CHECK (retained IN (0, 1)),
  ordinal INTEGER NOT NULL,
  PRIMARY KEY (selection_id, message_id)
);

CREATE INDEX IF NOT EXISTS mail_selection_items_selection_idx
  ON mail_selection_items(selection_id, retained, ordinal);

PRAGMA optimize;
