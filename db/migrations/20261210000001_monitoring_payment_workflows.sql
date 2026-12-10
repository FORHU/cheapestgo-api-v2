-- migrate:up
CREATE TABLE monitoring_payment_workflows (
    payment_key char(64) PRIMARY KEY,
    workflow_id uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX monitoring_payment_workflows_created ON monitoring_payment_workflows(created_at);

-- migrate:down
DROP TABLE monitoring_payment_workflows;
