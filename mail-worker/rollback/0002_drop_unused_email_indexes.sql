-- Restore the 5 secondary email indexes if needed.
CREATE INDEX IF NOT EXISTS idx_email_name_nocase ON email(name COLLATE NOCASE);
CREATE INDEX IF NOT EXISTS idx_email_subject_nocase ON email(subject COLLATE NOCASE);
CREATE INDEX IF NOT EXISTS idx_email_send_email_nocase ON email(send_email COLLATE NOCASE);
CREATE INDEX IF NOT EXISTS idx_email_noone_id ON email(email_id) WHERE status = 7;
CREATE INDEX IF NOT EXISTS idx_email_type_name ON email(type, name);
