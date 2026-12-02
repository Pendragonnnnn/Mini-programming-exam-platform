-- Remember what a validation run checked, so a later save of identical content keeps the result
-- (previously every save, even a title change, wiped it and blocked publishing).
ALTER TABLE validation_jobs ADD COLUMN IF NOT EXISTS content_hash text;
ALTER TABLE validation_jobs ADD COLUMN IF NOT EXISTS result jsonb;
CREATE INDEX IF NOT EXISTS validation_jobs_question_hash ON validation_jobs(question_id, content_hash);
