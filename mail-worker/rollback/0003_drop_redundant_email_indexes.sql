CREATE INDEX IF NOT EXISTS idx_email_type_id ON email(type, email_id);
CREATE INDEX IF NOT EXISTS idx_email_type_create_time ON email(type, create_time);
