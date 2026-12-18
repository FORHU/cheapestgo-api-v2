-- migrate:up
ALTER TABLE support_conversations
  ADD COLUMN waiting_on text NOT NULL DEFAULT 'team' CHECK (waiting_on IN ('team','hotel','payment','traveler')),
  ADD COLUMN next_update_at timestamptz;
CREATE TABLE support_case_notifications (
  conversation_id uuid NOT NULL REFERENCES support_conversations(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('reply','reminder')),
  message_id uuid REFERENCES support_messages(id) ON DELETE CASCADE,
  due_at timestamptz NOT NULL,
  delivery_id uuid NOT NULL DEFAULT gen_random_uuid(),
  PRIMARY KEY (conversation_id,kind)
);
CREATE INDEX support_case_notifications_due ON support_case_notifications(due_at);

-- migrate:down
DROP TABLE support_case_notifications;
ALTER TABLE support_conversations DROP COLUMN next_update_at, DROP COLUMN waiting_on;
