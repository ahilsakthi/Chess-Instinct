-- Legacy Lichess rows include the opponent's first move. Curated solver-first rows omit it.
ALTER TABLE puzzles ADD COLUMN setup_plies INTEGER NOT NULL DEFAULT 1 CHECK (setup_plies IN (0, 1));
