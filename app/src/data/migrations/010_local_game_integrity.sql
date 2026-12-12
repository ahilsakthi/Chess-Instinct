-- Local play cannot append moves after completion. External PGN/Lichess imports insert completed games first.
CREATE TRIGGER trg_completed_local_no_append BEFORE INSERT ON game_moves
WHEN EXISTS (SELECT 1 FROM games g WHERE g.id=NEW.game_id AND g.source LIKE 'IN_APP_%' AND g.status!='ACTIVE')
BEGIN SELECT RAISE(ABORT,'Cannot append a move to a completed local game'); END;
CREATE TRIGGER trg_completed_local_source BEFORE UPDATE OF source ON games
WHEN OLD.status!='ACTIVE' AND OLD.source LIKE 'IN_APP_%' AND NEW.source IS NOT OLD.source
BEGIN SELECT RAISE(ABORT,'A completed local game cannot be relabelled as an external import'); END;

-- Match migration002's250ms clock-read tolerance, but never let NULL->running establish a future time refund.
CREATE TRIGGER trg_clock_not_future_insert BEFORE INSERT ON games
WHEN NEW.status='ACTIVE' AND NEW.clock_running_since IS NOT NULL
 AND (julianday(NEW.clock_running_since) IS NULL OR julianday(NEW.clock_running_since)>julianday('now')+250.0/86400000.0)
BEGIN SELECT RAISE(ABORT,'The running clock cannot start in the future'); END;
CREATE TRIGGER trg_clock_not_future_update BEFORE UPDATE OF clock_running_since ON games
WHEN NEW.status='ACTIVE' AND NEW.clock_running_since IS NOT NULL AND NEW.clock_running_since IS NOT OLD.clock_running_since
 AND (julianday(NEW.clock_running_since) IS NULL OR julianday(NEW.clock_running_since)>julianday('now')+250.0/86400000.0)
BEGIN SELECT RAISE(ABORT,'The running clock cannot start in the future'); END;

-- Approved narrow Abort: preserve the stored opponent move, no result, no reopening or deletion path.
DROP TRIGGER trg_game_status_transition;
CREATE TRIGGER trg_game_status_transition BEFORE UPDATE OF status ON games
WHEN NEW.status IS NOT OLD.status
 AND NOT (OLD.status='ACTIVE' AND NEW.status='COMPLETED' AND (
   NEW.result IN ('1-0','0-1','1/2-1/2')
   OR (NEW.result='*' AND OLD.source='IN_APP_BRIDGE' AND NEW.termination_reason='BRIDGE_CAP'
       AND (SELECT COUNT(*) FROM game_moves WHERE game_id=OLD.id)>=30)
   OR (NEW.result='*' AND OLD.source LIKE 'IN_APP_%' AND NEW.termination_reason='ABORT_BEFORE_FIRST_MOVE'
       AND NEW.clock_running_since IS NULL
       AND NOT EXISTS (SELECT 1 FROM game_moves WHERE game_id=OLD.id AND side=OLD.player_color)
       AND (SELECT COUNT(*) FROM game_moves WHERE game_id=OLD.id)<=1
       AND NOT EXISTS (SELECT 1 FROM casual_branches WHERE game_id=OLD.id))))
BEGIN SELECT RAISE(ABORT,'Zero-takeback: a game can only go from ACTIVE to COMPLETED'); END;
