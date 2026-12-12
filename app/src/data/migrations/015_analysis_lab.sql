-- New evaluations keep their complete checked MultiPV result. Existing single-PV rows remain valid.
ALTER TABLE study_evaluations ADD COLUMN evaluation_details TEXT DEFAULT NULL
  CHECK (evaluation_details IS NULL OR CASE WHEN json_valid(evaluation_details) THEN json_type(evaluation_details) = 'object' ELSE 0 END);
