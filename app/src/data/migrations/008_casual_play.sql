-- BRD v21 exception: only explicitly registered local COACHING bot games may branch.
-- No global bypass switch exists. A transaction must archive the exact suffix first.
CREATE TABLE casual_play (
  game_id TEXT PRIMARY KEY REFERENCES games(id) ON DELETE CASCADE,
  bot_id TEXT NOT NULL CHECK (bot_id IN ('pip','milo','luna','robin','nova','sage')),
  free_hint_used INTEGER NOT NULL DEFAULT 0 CHECK (free_hint_used IN (0,1)),
  hint_uses INTEGER NOT NULL DEFAULT 0 CHECK (hint_uses >= 0)
);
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

DROP TRIGGER trg_no_move_delete_active;
CREATE TRIGGER trg_no_move_delete_active BEFORE DELETE ON game_moves
WHEN (SELECT status FROM games WHERE id = OLD.game_id) = 'ACTIVE'
 AND NOT EXISTS (SELECT 1 FROM casual_branches b JOIN games g ON g.id = b.game_id
   WHERE b.game_id = OLD.game_id AND b.state = 'APPLYING' AND g.source = 'IN_APP_COACHING'
     AND OLD.ply > b.target_ply AND OLD.ply <= b.from_ply
     AND EXISTS (SELECT 1 FROM json_each(b.branch_json,'$.moves') j WHERE json_extract(j.value,'$.id') = OLD.id))
BEGIN SELECT RAISE(ABORT, 'Zero-takeback: moves of an active game cannot be deleted'); END;

DROP TRIGGER trg_active_fen_follows_moves;
CREATE TRIGGER trg_active_fen_follows_moves BEFORE UPDATE ON games
WHEN OLD.status = 'ACTIVE' AND NEW.current_fen IS NOT OLD.current_fen
 AND NEW.current_fen IS NOT (SELECT fen_after FROM game_moves WHERE game_id = OLD.id ORDER BY ply DESC LIMIT 1)
 AND NOT EXISTS (SELECT 1 FROM casual_branches b WHERE b.game_id = OLD.id AND b.state = 'APPLYING'
   AND OLD.source = 'IN_APP_COACHING' AND b.original_fen = OLD.current_fen AND b.target_fen = NEW.current_fen
   AND b.target_ply = 0 AND NEW.current_fen = OLD.starting_fen
   AND NOT EXISTS (SELECT 1 FROM game_moves WHERE game_id = OLD.id))
BEGIN SELECT RAISE(ABORT, 'Zero-takeback: current_fen must equal the last committed move'); END;

DROP TRIGGER trg_active_clock_flow;
CREATE TRIGGER trg_active_clock_flow BEFORE UPDATE ON games
WHEN OLD.status = 'ACTIVE'
 AND (NEW.white_clock_ms IS NOT OLD.white_clock_ms OR NEW.black_clock_ms IS NOT OLD.black_clock_ms OR NEW.clock_running_since IS NOT OLD.clock_running_since)
 AND NOT (
   (NEW.current_fen IS NOT OLD.current_fen
     AND CASE WHEN instr(OLD.current_fen, ' b ') > 0
       THEN NEW.white_clock_ms IS OLD.white_clock_ms AND NEW.black_clock_ms IS (SELECT clock_remaining_ms FROM game_moves WHERE game_id = OLD.id ORDER BY ply DESC LIMIT 1)
       ELSE NEW.black_clock_ms IS OLD.black_clock_ms AND NEW.white_clock_ms IS (SELECT clock_remaining_ms FROM game_moves WHERE game_id = OLD.id ORDER BY ply DESC LIMIT 1) END)
   OR (NEW.current_fen IS OLD.current_fen AND NEW.white_clock_ms <= OLD.white_clock_ms AND NEW.black_clock_ms <= OLD.black_clock_ms
     AND CASE WHEN instr(OLD.current_fen, ' b ') > 0 THEN NEW.white_clock_ms = OLD.white_clock_ms ELSE NEW.black_clock_ms = OLD.black_clock_ms END
     AND (OLD.clock_running_since IS NULL OR NEW.clock_running_since IS NULL OR (NEW.clock_running_since >= OLD.clock_running_since
       AND (julianday(NEW.clock_running_since) - julianday(OLD.clock_running_since)) * 86400000.0
         - CASE WHEN instr(OLD.current_fen, ' b ') > 0 THEN OLD.black_clock_ms - NEW.black_clock_ms ELSE OLD.white_clock_ms - NEW.white_clock_ms END <= 250)))
   OR EXISTS (SELECT 1 FROM casual_branches b WHERE b.game_id = OLD.id AND b.state = 'APPLYING'
     AND OLD.source = 'IN_APP_COACHING' AND b.original_fen = OLD.current_fen AND b.target_fen = NEW.current_fen
     AND NEW.white_clock_ms = b.target_white_ms AND NEW.black_clock_ms = b.target_black_ms
     AND NEW.white_clock_ms <= OLD.white_clock_ms AND NEW.black_clock_ms <= OLD.black_clock_ms AND NEW.clock_running_since IS NULL)
 )
BEGIN SELECT RAISE(ABORT, 'Zero-takeback: clocks change only through the move and pause flow'); END;
