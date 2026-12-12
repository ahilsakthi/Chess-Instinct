-- Google identities are metadata only. Native auth owns all credentials; no token column exists here.
CREATE TABLE cloud_accounts (
  player_id TEXT PRIMARY KEY,
  google_subject TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  email TEXT,
  photo_url TEXT,
  last_seen_at TEXT NOT NULL
);
CREATE TABLE cloud_session (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  player_id TEXT NOT NULL REFERENCES cloud_accounts(player_id),
  signed_in INTEGER NOT NULL CHECK (signed_in IN (0,1))
);
CREATE TABLE cloud_snapshots (
  player_id TEXT PRIMARY KEY REFERENCES cloud_accounts(player_id) ON DELETE CASCADE,
  payload TEXT NOT NULL CHECK (json_valid(payload))
);
CREATE TABLE cloud_outbox (
  player_id TEXT NOT NULL REFERENCES cloud_accounts(player_id) ON DELETE CASCADE,
  operation_key TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  PRIMARY KEY (player_id, operation_key)
);
CREATE TABLE cloud_sync_state (
  player_id TEXT PRIMARY KEY REFERENCES cloud_accounts(player_id) ON DELETE CASCADE,
  folder_id TEXT,
  file_id TEXT,
  sheet_id TEXT,
  base_hash TEXT,
  etag TEXT,
  cloud_saved_at TEXT
);
CREATE TABLE cloud_errors (
  player_id TEXT NOT NULL REFERENCES cloud_accounts(player_id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  time TEXT NOT NULL,
  build TEXT NOT NULL,
  screen TEXT NOT NULL,
  action TEXT NOT NULL,
  message TEXT NOT NULL,
  PRIMARY KEY (player_id, id)
);
CREATE TABLE cloud_game_log (
  player_id TEXT NOT NULL REFERENCES cloud_accounts(player_id) ON DELETE CASCADE,
  game_id TEXT NOT NULL,
  rating_after INTEGER,
  recorded_at TEXT NOT NULL,
  PRIMARY KEY (player_id, game_id)
);
CREATE INDEX idx_audit_event_time ON audit_log(event, created_at);
CREATE INDEX idx_rep_nodes_parent ON repertoire_nodes(parent_id);
CREATE INDEX idx_puzzle_themes_puzzle ON puzzle_themes(puzzle_id);
CREATE INDEX idx_puzzle_openings_puzzle ON puzzle_openings(puzzle_id);
CREATE INDEX idx_interruptions_game ON game_interruptions(game_id);
CREATE INDEX idx_woodpecker_attempts_time ON woodpecker_attempts(attempted_at);
CREATE INDEX idx_explorer_cache_expiry ON explorer_cache(expires_at);
