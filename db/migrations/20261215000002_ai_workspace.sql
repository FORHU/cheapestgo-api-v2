-- migrate:up
CREATE TABLE persona_routing_override (
    persona text PRIMARY KEY,
    routing_mode text NOT NULL CHECK (routing_mode IN ('auto','manual')),
    pinned_model text,
    tool_overrides jsonb NOT NULL DEFAULT '{}',
    updated_by uuid NOT NULL,
    updated_by_email text NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now(),
    CHECK ((routing_mode = 'manual') = (pinned_model IS NOT NULL))
);

CREATE TABLE llm_usage (
    turn_id text PRIMARY KEY,
    created_at timestamptz NOT NULL DEFAULT now(),
    brand text CHECK (brand IN ('CheapestGo','AirangGo')),
    persona text NOT NULL,
    provider text NOT NULL,
    model_used text NOT NULL,
    routing_mode text NOT NULL,
    decision_source text NOT NULL,
    conversation_id text NOT NULL,
    booking_id text,
    input_tokens integer NOT NULL CHECK (input_tokens >= 0),
    output_tokens integer NOT NULL CHECK (output_tokens >= 0),
    cached_input_tokens integer NOT NULL DEFAULT 0 CHECK (cached_input_tokens BETWEEN 0 AND input_tokens),
    estimated_cost_usd numeric(18,8) CHECK (estimated_cost_usd >= 0),
    success boolean NOT NULL
);
CREATE INDEX llm_usage_recent ON llm_usage (created_at DESC, turn_id);
CREATE INDEX llm_usage_brand_recent ON llm_usage (brand, created_at DESC);

-- migrate:down
DROP TABLE llm_usage;
DROP TABLE persona_routing_override;
