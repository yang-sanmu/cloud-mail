-- Restore the old indexes before rolling back the Worker. Keep the existing compound address index.
CREATE INDEX IF NOT EXISTS idx_email_to_email_nocase ON email(to_email COLLATE NOCASE);
CREATE INDEX IF NOT EXISTS idx_email_user_id_account_id ON email(user_id, account_id);
CREATE INDEX IF NOT EXISTS idx_email_list_user ON email(user_id, type, is_del, email_id);
CREATE INDEX IF NOT EXISTS idx_email_list_account ON email(user_id, account_id, type, is_del, email_id);
CREATE INDEX IF NOT EXISTS idx_email_user_create_time ON email(user_id, create_time);

DROP INDEX IF EXISTS idx_email_owned_time;
DROP INDEX IF EXISTS idx_email_owned_account;
DROP INDEX IF EXISTS idx_email_owned_user;
