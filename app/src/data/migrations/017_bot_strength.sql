-- Rebuild checked columns in the migration transaction. Keep foreign keys enabled.
-- Stage branches before dropping their parent, and restore completed rows before
-- recreating the registration guards. No ALTER RENAME rewrites external triggers.
CREATE TEMP TABLE v17_play AS SELECT * FROM casual_play;
CREATE TEMP TABLE v17_branches AS SELECT * FROM casual_branches;
CREATE TEMP TABLE v17_watch AS SELECT * FROM watch_sessions;
DROP TABLE casual_branches;
DROP TABLE casual_play;
DROP TABLE watch_sessions;

CREATE TABLE casual_play (
  game_id TEXT PRIMARY KEY REFERENCES games(id) ON DELETE CASCADE,
  bot_id TEXT NOT NULL CHECK (bot_id IN ('pip','milo','luna','robin','nova','sage','elo1800','elo2000','elo2200','elo2400','elo2600','elo2800','elo3000','elo3190','max')),
  free_hint_used INTEGER NOT NULL DEFAULT 0 CHECK (free_hint_used IN (0,1)),
  hint_uses INTEGER NOT NULL DEFAULT 0 CHECK (hint_uses >= 0)
);
CREATE TABLE casual_branches (
  id TEXT PRIMARY KEY,
  game_id TEXT NOT NULL REFERENCES casual_play(game_id) ON DELETE CASCADE,
  from_ply INTEGER NOT NULL,
  target_ply INTEGER NOT NULL CHECK (target_ply >= 0 AND target_ply < from_ply),
  original_fen TEXT NOT NULL,
  target_fen TEXT NOT NULL,
  original_white_ms INTEGER NOT NULL,
  original_black_ms INTEGER NOT NULL,
  target_white_ms INTEGER NOT NULL CHECK (target_white_ms >= 0),
  target_black_ms INTEGER NOT NULL CHECK (target_black_ms >= 0),
  branch_json TEXT NOT NULL CHECK (json_valid(branch_json)),
  state TEXT NOT NULL CHECK (state IN ('APPLYING','DONE')),
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX idx_casual_applying ON casual_branches(game_id) WHERE state = 'APPLYING';
CREATE TABLE watch_sessions (
  id TEXT PRIMARY KEY,
  study_id TEXT NOT NULL REFERENCES analysis_studies(id) ON DELETE CASCADE,
  node_id TEXT NOT NULL REFERENCES analysis_nodes(id),
  white_bot_id TEXT NOT NULL CHECK(white_bot_id IN('pip','milo','luna','robin','nova','sage','elo1800','elo2000','elo2200','elo2400','elo2600','elo2800','elo3000','elo3190','max')),
  black_bot_id TEXT NOT NULL CHECK(black_bot_id IN('pip','milo','luna','robin','nova','sage','elo1800','elo2000','elo2200','elo2400','elo2600','elo2800','elo3000','elo3190','max')),
  status TEXT NOT NULL CHECK(status IN('PAUSED','RUNNING','COMPLETED')),
  result TEXT NOT NULL DEFAULT '*' CHECK(result IN('*','1-0','0-1','1/2-1/2')),
  reason TEXT,
  plies INTEGER NOT NULL DEFAULT 0 CHECK(plies>=0),
  generation INTEGER NOT NULL DEFAULT 0,
  owner_token TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

INSERT INTO casual_play SELECT * FROM temp.v17_play;
INSERT INTO casual_branches SELECT * FROM temp.v17_branches;
INSERT INTO watch_sessions SELECT * FROM temp.v17_watch;
DROP TABLE temp.v17_branches;
DROP TABLE temp.v17_play;
DROP TABLE temp.v17_watch;

CREATE TRIGGER trg_casual_register BEFORE INSERT ON casual_play
WHEN NOT EXISTS (SELECT 1 FROM games g WHERE g.id = NEW.game_id AND g.source = 'IN_APP_COACHING' AND g.status = 'ACTIVE')
 OR EXISTS (SELECT 1 FROM casual_play WHERE game_id = NEW.game_id)
 OR NEW.free_hint_used != 0 OR NEW.hint_uses != 0
BEGIN SELECT RAISE(ABORT, 'Casual play must be registered once for an active local coaching game'); END;
CREATE TRIGGER trg_casual_identity BEFORE UPDATE ON casual_play
WHEN NEW.game_id IS NOT OLD.game_id OR NEW.bot_id IS NOT OLD.bot_id
 OR NEW.free_hint_used < OLD.free_hint_used OR NEW.hint_uses < OLD.hint_uses
BEGIN SELECT RAISE(ABORT, 'Casual allowances cannot be reset'); END;
CREATE TRIGGER trg_casual_no_active_delete BEFORE DELETE ON casual_play
WHEN EXISTS (SELECT 1 FROM games WHERE id = OLD.game_id AND status = 'ACTIVE')
BEGIN SELECT RAISE(ABORT, 'Casual allowances stay with the active game'); END;
CREATE TRIGGER trg_casual_branch_plan BEFORE INSERT ON casual_branches
WHEN NEW.state != 'APPLYING'
 OR (SELECT COUNT(*) FROM casual_branches WHERE game_id = NEW.game_id AND state = 'DONE') >= 3
 OR NOT EXISTS (SELECT 1 FROM games g JOIN casual_play c ON c.game_id = g.id WHERE g.id = NEW.game_id
   AND g.status = 'ACTIVE' AND g.source = 'IN_APP_COACHING' AND g.current_fen = NEW.original_fen
   AND g.white_clock_ms = NEW.original_white_ms AND g.black_clock_ms = NEW.original_black_ms
   AND NEW.from_ply = (SELECT MAX(ply) FROM game_moves WHERE game_id = g.id)
   AND NEW.target_ply = (SELECT MAX(ply) - 1 FROM game_moves WHERE game_id = g.id AND side = g.player_color)
   AND NEW.target_fen = (SELECT fen_before FROM game_moves WHERE game_id = g.id AND ply = NEW.target_ply + 1)
   AND NEW.target_white_ms <= g.white_clock_ms - g.time_control_increment_sec * 1000 *
     (SELECT COUNT(*) FROM game_moves WHERE game_id = g.id AND ply > NEW.target_ply AND side = 'WHITE')
   AND NEW.target_black_ms <= g.black_clock_ms - g.time_control_increment_sec * 1000 *
     (SELECT COUNT(*) FROM game_moves WHERE game_id = g.id AND ply > NEW.target_ply AND side = 'BLACK'))
 OR json_array_length(NEW.branch_json, '$.moves') != NEW.from_ply - NEW.target_ply
 OR EXISTS (SELECT 1 FROM game_moves m WHERE m.game_id = NEW.game_id AND m.ply > NEW.target_ply
   AND NOT EXISTS (SELECT 1 FROM json_each(NEW.branch_json, '$.moves') j
     WHERE json_extract(j.value,'$.id') = m.id AND json_extract(j.value,'$.ply') = m.ply
       AND json_extract(j.value,'$.fen_before') = m.fen_before AND json_extract(j.value,'$.fen_after') = m.fen_after
       AND json_extract(j.value,'$.uci') = m.uci AND json_extract(j.value,'$.san') = m.san))
BEGIN SELECT RAISE(ABORT, 'Casual branch must archive the exact last player move and bot reply without clock credit'); END;
CREATE TRIGGER trg_casual_branch_seal BEFORE UPDATE ON casual_branches
WHEN OLD.state != 'APPLYING' OR NEW.state != 'DONE' OR NEW.id IS NOT OLD.id OR NEW.game_id IS NOT OLD.game_id
 OR NEW.from_ply IS NOT OLD.from_ply OR NEW.target_ply IS NOT OLD.target_ply OR NEW.branch_json IS NOT OLD.branch_json
 OR NEW.original_fen IS NOT OLD.original_fen OR NEW.target_fen IS NOT OLD.target_fen
 OR NEW.original_white_ms IS NOT OLD.original_white_ms OR NEW.original_black_ms IS NOT OLD.original_black_ms
 OR NEW.target_white_ms IS NOT OLD.target_white_ms OR NEW.target_black_ms IS NOT OLD.target_black_ms
 OR NEW.created_at IS NOT OLD.created_at
 OR NOT EXISTS (SELECT 1 FROM games g WHERE g.id = NEW.game_id AND g.current_fen = NEW.target_fen
   AND g.white_clock_ms = NEW.target_white_ms AND g.black_clock_ms = NEW.target_black_ms AND g.clock_running_since IS NULL)
 OR EXISTS (SELECT 1 FROM game_moves WHERE game_id = NEW.game_id AND ply > NEW.target_ply)
BEGIN SELECT RAISE(ABORT, 'A casual branch must finish exactly as archived'); END;
CREATE TRIGGER trg_casual_branch_no_active_delete BEFORE DELETE ON casual_branches
WHEN EXISTS (SELECT 1 FROM games WHERE id = OLD.game_id AND status = 'ACTIVE')
BEGIN SELECT RAISE(ABORT, 'The active casual game keeps its branch history'); END;
CREATE TRIGGER trg_casual_not_local BEFORE INSERT ON casual_play
WHEN EXISTS(SELECT 1 FROM local_play WHERE game_id=NEW.game_id)
BEGIN SELECT RAISE(ABORT,'Two-player games cannot use casual computer help'); END;
