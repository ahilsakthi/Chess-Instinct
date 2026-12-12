-- Saved-study drawings only. Committed moves and active-game tables are unchanged.
ALTER TABLE analysis_nodes ADD COLUMN marks_json TEXT
  CHECK(marks_json IS NULL OR (json_valid(marks_json) AND json_type(marks_json)='array' AND json_array_length(marks_json)<=128));
