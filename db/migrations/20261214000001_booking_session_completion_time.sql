-- migrate:up
-- The baseline and checkout writers already use this column. Some older databases predate it.
ALTER TABLE booking_sessions ADD COLUMN IF NOT EXISTS completed_at TIMESTAMPTZ(6);

-- migrate:down
-- This column belongs to the baseline. Preserve any checkout completion times on rollback.
SELECT 1;
