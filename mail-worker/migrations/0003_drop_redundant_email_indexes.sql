-- Apply after deploying the Worker whose public emailList uses PRIMARY KEY (afterEmailId)
-- and idx_email_create_time (startTime) instead of idx_email_type_id / idx_email_type_create_time.
CREATE INDEX IF NOT EXISTS idx_email_create_time ON email(create_time);
DROP INDEX IF EXISTS idx_email_type_id;
DROP INDEX IF EXISTS idx_email_type_create_time;
