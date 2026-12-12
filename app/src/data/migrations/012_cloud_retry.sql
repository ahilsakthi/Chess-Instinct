-- Retry controls survive app restarts; saved progress/outbox revisions remain independent.
ALTER TABLE cloud_sync_state ADD COLUMN retry_until TEXT;
ALTER TABLE cloud_sync_state ADD COLUMN retry_mandatory INTEGER NOT NULL DEFAULT 0 CHECK(retry_mandatory IN(0,1));
ALTER TABLE cloud_sync_state ADD COLUMN retry_attempts INTEGER NOT NULL DEFAULT 0 CHECK(retry_attempts>=0);
ALTER TABLE cloud_sync_state ADD COLUMN restore_pending INTEGER NOT NULL DEFAULT 0 CHECK(restore_pending IN(0,1));
