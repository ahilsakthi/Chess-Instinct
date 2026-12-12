-- Personal collection membership and analysis branches are separate from committed game moves.
CREATE TABLE IF NOT EXISTS game_collections (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL CHECK(length(trim(name)) BETWEEN 1 AND 80),
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS collection_games (
  collection_id TEXT NOT NULL REFERENCES game_collections(id) ON DELETE CASCADE,
  game_id TEXT NOT NULL REFERENCES games(id) ON DELETE CASCADE,
  added_at TEXT NOT NULL,
  PRIMARY KEY(collection_id,game_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_collection_games_game ON collection_games(game_id);
CREATE TABLE IF NOT EXISTS analysis_studies (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL CHECK(length(trim(title)) BETWEEN 1 AND 120),
  root_fen TEXT NOT NULL,
  source_game_id TEXT REFERENCES games(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS analysis_nodes (
  id TEXT PRIMARY KEY,
  study_id TEXT NOT NULL REFERENCES analysis_studies(id) ON DELETE CASCADE,
  parent_id TEXT REFERENCES analysis_nodes(id) ON DELETE CASCADE,
  uci TEXT,
  san TEXT,
  fen TEXT NOT NULL,
  comment TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  CHECK ((parent_id IS NULL AND uci IS NULL AND san IS NULL) OR (parent_id IS NOT NULL AND uci IS NOT NULL AND san IS NOT NULL)),
  UNIQUE(study_id,parent_id,uci)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_study_one_root ON analysis_nodes(study_id) WHERE parent_id IS NULL;
CREATE INDEX IF NOT EXISTS idx_study_nodes_parent ON analysis_nodes(study_id,parent_id);
CREATE TRIGGER IF NOT EXISTS trg_study_same_tree BEFORE INSERT ON analysis_nodes
WHEN NEW.parent_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM analysis_nodes p WHERE p.id=NEW.parent_id AND p.study_id=NEW.study_id)
BEGIN SELECT RAISE(ABORT,'An analysis move must belong to its parent study'); END;
CREATE TRIGGER IF NOT EXISTS trg_study_node_identity BEFORE UPDATE OF study_id,parent_id,uci,san,fen ON analysis_nodes
BEGIN SELECT RAISE(ABORT,'Analysis positions are immutable; add a new variation'); END;
CREATE TABLE IF NOT EXISTS study_evaluations (
  id TEXT PRIMARY KEY,
  node_id TEXT NOT NULL REFERENCES analysis_nodes(id) ON DELETE CASCADE,
  source TEXT NOT NULL,
  label TEXT NOT NULL,
  cp INTEGER,
  mate INTEGER,
  depth INTEGER NOT NULL CHECK(depth >= 0),
  pv_uci TEXT NOT NULL CHECK(json_valid(pv_uci)),
  created_at TEXT NOT NULL,
  CHECK(cp IS NOT NULL OR mate IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS idx_study_eval_node_source ON study_evaluations(node_id,source,created_at);
CREATE TABLE IF NOT EXISTS custom_exercises (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  fen TEXT NOT NULL,
  solution_uci TEXT NOT NULL CHECK(json_valid(solution_uci)),
  rating INTEGER NOT NULL CHECK(rating BETWEEN 100 AND 3500),
  source_study_id TEXT REFERENCES analysis_studies(id) ON DELETE SET NULL,
  source_node_id TEXT REFERENCES analysis_nodes(id) ON DELETE SET NULL,
  engine_source TEXT NOT NULL,
  analysis_depth INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS guess_sessions (
  id TEXT PRIMARY KEY,
  game_id TEXT NOT NULL REFERENCES games(id) ON DELETE CASCADE,
  player_color TEXT NOT NULL CHECK(player_color IN('WHITE','BLACK')),
  next_ply INTEGER NOT NULL,
  first_try INTEGER NOT NULL DEFAULT 1 CHECK(first_try IN(0,1)),
  attempted INTEGER NOT NULL DEFAULT 0 CHECK(attempted >= 0),
  correct INTEGER NOT NULL DEFAULT 0 CHECK(correct BETWEEN 0 AND attempted),
  completed INTEGER NOT NULL DEFAULT 0 CHECK(completed IN(0,1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
