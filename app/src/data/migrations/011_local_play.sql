-- Two people share a real, clocked game. Computer watch is a study simulation and never enters games.
CREATE TABLE local_play (
  game_id TEXT PRIMARY KEY REFERENCES games(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL
);
CREATE TRIGGER trg_local_register BEFORE INSERT ON local_play
BEGIN
  SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM games WHERE id=NEW.game_id AND status='ACTIVE' AND source='IN_APP_COACHING')
    OR EXISTS(SELECT 1 FROM game_moves WHERE game_id=NEW.game_id)
    OR EXISTS(SELECT 1 FROM casual_play WHERE game_id=NEW.game_id)
    THEN RAISE(ABORT,'Two-player games must be registered before play') END;
END;
CREATE TRIGGER trg_local_identity BEFORE UPDATE ON local_play BEGIN SELECT RAISE(ABORT,'Two-player registration is immutable'); END;
CREATE TRIGGER trg_local_active_delete BEFORE DELETE ON local_play
WHEN EXISTS(SELECT 1 FROM games WHERE id=OLD.game_id AND status='ACTIVE')
BEGIN SELECT RAISE(ABORT,'Active two-player registration is immutable'); END;
CREATE TRIGGER trg_local_source BEFORE UPDATE OF source ON games
WHEN NEW.source IS NOT OLD.source AND EXISTS(SELECT 1 FROM local_play WHERE game_id=OLD.id)
BEGIN SELECT RAISE(ABORT,'Two-player game source is immutable'); END;
CREATE TRIGGER trg_local_abort BEFORE UPDATE OF status ON games
WHEN NEW.status!='ACTIVE' AND NEW.termination_reason='ABORT_BEFORE_FIRST_MOVE'
  AND EXISTS(SELECT 1 FROM local_play WHERE game_id=OLD.id)
  AND EXISTS(SELECT 1 FROM game_moves WHERE game_id=OLD.id)
BEGIN SELECT RAISE(ABORT,'Two-player games can abort only before any move'); END;
CREATE TRIGGER trg_casual_not_local BEFORE INSERT ON casual_play
WHEN EXISTS(SELECT 1 FROM local_play WHERE game_id=NEW.game_id)
BEGIN SELECT RAISE(ABORT,'Two-player games cannot use casual computer help'); END;

CREATE TABLE watch_sessions (
  id TEXT PRIMARY KEY,
  study_id TEXT NOT NULL REFERENCES analysis_studies(id) ON DELETE CASCADE,
  node_id TEXT NOT NULL REFERENCES analysis_nodes(id),
  white_bot_id TEXT NOT NULL CHECK(white_bot_id IN('pip','milo','luna','robin','nova','sage')),
  black_bot_id TEXT NOT NULL CHECK(black_bot_id IN('pip','milo','luna','robin','nova','sage')),
  status TEXT NOT NULL CHECK(status IN('PAUSED','RUNNING','COMPLETED')),
  result TEXT NOT NULL DEFAULT '*' CHECK(result IN('*','1-0','0-1','1/2-1/2')),
  reason TEXT,
  plies INTEGER NOT NULL DEFAULT 0 CHECK(plies>=0),
  generation INTEGER NOT NULL DEFAULT 0,
  owner_token TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
