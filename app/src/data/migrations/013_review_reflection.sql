-- Private post-game notes are linked to the exact move, including in the mistake journal.
ALTER TABLE game_moves ADD COLUMN player_reflection TEXT CHECK (length(player_reflection) <= 500);
CREATE INDEX idx_journal_source_move ON mistake_journal(source_game_move_id) WHERE source_game_move_id IS NOT NULL;
