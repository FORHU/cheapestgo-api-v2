-- migrate:up
CREATE TABLE staff_refunds (
    id uuid PRIMARY KEY,
    booking_id uuid NOT NULL,
    booking_source text NOT NULL,
    booking_reference text NOT NULL,
    conversation_id uuid,
    payment_intent_id text NOT NULL,
    amount_minor bigint NOT NULL CHECK (amount_minor > 0),
    currency text NOT NULL,
    reason text NOT NULL,
    requested_by uuid NOT NULL,
    approved_by uuid,
    executed_by uuid,
    status text NOT NULL DEFAULT 'requested' CHECK (status IN
        ('requested', 'approved', 'processing', 'pending', 'complete', 'failed')),
    attempt integer NOT NULL DEFAULT 0,
    attempt_started_at timestamptz,
    provider_ref text UNIQUE,
    failure_reason text,
    updated_at timestamptz NOT NULL DEFAULT now(),
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX staff_refunds_payment ON staff_refunds (payment_intent_id);
CREATE INDEX staff_refunds_booking ON staff_refunds (booking_source, booking_id);
CREATE INDEX staff_refunds_queue ON staff_refunds (status, created_at, id);

INSERT INTO role_permissions (role, permission) VALUES
    ('support_agent', 'payments.refund.request'),
    ('admin', 'payments.refund.request'),
    ('finance_manager', 'payments.refund.request'),
    ('finance_manager', 'bookings.view'),
    ('finance_manager', 'payments.refund.approve'),
    ('admin', 'payments.refund.execute'),
    ('finance_manager', 'payments.refund.execute')
ON CONFLICT DO NOTHING;

-- migrate:down
DELETE FROM role_permissions WHERE permission IN ('payments.refund.request', 'payments.refund.execute')
    OR (role = 'finance_manager' AND permission IN ('payments.refund.approve', 'bookings.view'));
DROP TABLE staff_refunds;
