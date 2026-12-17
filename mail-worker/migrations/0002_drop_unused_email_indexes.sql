-- Apply after deploying the Worker that removes INDEXED BY idx_email_send_email_nocase.
DROP INDEX IF EXISTS idx_email_name_nocase;
DROP INDEX IF EXISTS idx_email_subject_nocase;
DROP INDEX IF EXISTS idx_email_send_email_nocase;
DROP INDEX IF EXISTS idx_email_noone_id;
DROP INDEX IF EXISTS idx_email_type_name;
