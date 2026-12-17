-- Apply after deploying the Worker that uses idx_email_to_type_del_id for address searches.
CREATE INDEX IF NOT EXISTS idx_email_to_type_del_id ON email(to_email COLLATE NOCASE, type, is_del, email_id DESC);
CREATE INDEX IF NOT EXISTS idx_email_owned_user ON email(user_id, type, is_del, email_id) WHERE user_id > 0;
CREATE INDEX IF NOT EXISTS idx_email_owned_account ON email(user_id, account_id, type, is_del, email_id) WHERE user_id > 0;
CREATE INDEX IF NOT EXISTS idx_email_owned_time ON email(user_id, create_time) WHERE user_id > 0;

DROP INDEX IF EXISTS idx_email_to_email_nocase;
DROP INDEX IF EXISTS idx_email_user_id_account_id;
DROP INDEX IF EXISTS idx_email_list_user;
DROP INDEX IF EXISTS idx_email_list_account;
DROP INDEX IF EXISTS idx_email_user_create_time;
