CREATE TABLE wallets (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    kind text NOT NULL CHECK (kind IN ('system','user','bot')),
    owner_id bigint NOT NULL CHECK ((kind='system' AND owner_id=0) OR (kind<>'system' AND owner_id>0)),
    user_id bigint GENERATED ALWAYS AS (CASE WHEN kind='user' THEN owner_id END) STORED REFERENCES users(id),
    available_minor bigint NOT NULL DEFAULT 0 CHECK (available_minor>=0),
    locked_minor bigint NOT NULL DEFAULT 0 CHECK (locked_minor>=0),
    revision bigint NOT NULL DEFAULT 0,
    UNIQUE (kind,owner_id)
);
CREATE UNIQUE INDEX wallets_by_user ON wallets(user_id) WHERE user_id IS NOT NULL;
INSERT INTO wallets(kind,owner_id) VALUES ('system',0);

CREATE TABLE economy_settings (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    revision bigint NOT NULL DEFAULT 1,
    values_json jsonb NOT NULL DEFAULT '{"startMinor":"5000000","buyRate":"10","sellRate":"10"}'
);
INSERT INTO economy_settings DEFAULT VALUES;

CREATE TABLE operations (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    actor_id bigint NOT NULL REFERENCES users(id),
    initiator text NOT NULL,
    request_id text NOT NULL,
    kind text NOT NULL,
    asset text NOT NULL DEFAULT 'BC',
    amount_minor bigint NOT NULL CHECK (amount_minor>=0),
    fee_minor bigint NOT NULL DEFAULT 0 CHECK (fee_minor>=0),
    rate numeric,
    total_minor bigint NOT NULL CHECK (total_minor>=0),
    revision bigint NOT NULL,
    reason text NOT NULL,
    status text NOT NULL CHECK (status IN ('confirmed','rejected')),
    code text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    UNIQUE(actor_id,request_id)
);
CREATE UNIQUE INDEX one_reserve ON operations(kind) WHERE kind='reserve' AND status='confirmed';
CREATE UNIQUE INDEX one_grant ON operations(actor_id) WHERE kind='grant' AND status='confirmed';
CREATE INDEX operations_history ON operations(created_at DESC,id DESC);

CREATE TABLE postings (
    operation_id bigint NOT NULL REFERENCES operations(id),
    wallet_id bigint NOT NULL REFERENCES wallets(id),
    delta_minor bigint NOT NULL,
    before_minor bigint NOT NULL CHECK (before_minor>=0),
    after_minor bigint NOT NULL CHECK (after_minor>=0 AND after_minor-before_minor=delta_minor),
    PRIMARY KEY (wallet_id,operation_id)
);

CREATE TABLE economy_requests (
    actor_id bigint NOT NULL REFERENCES users(id),
    request_id text NOT NULL,
    fingerprint bytea NOT NULL,
    result jsonb NOT NULL,
    PRIMARY KEY(actor_id,request_id)
);

CREATE TABLE admin_audit (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    actor_id bigint NOT NULL REFERENCES users(id),
    request_id text NOT NULL,
    kind text NOT NULL,
    reason text NOT NULL,
    parameters jsonb NOT NULL,
    result jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    UNIQUE(actor_id,request_id)
);
CREATE INDEX admin_audit_history ON admin_audit(created_at DESC,id DESC);

CREATE FUNCTION reject_ledger_edit() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'immutable ledger';
END
$$;
CREATE TRIGGER immutable_operations BEFORE UPDATE OR DELETE OR TRUNCATE ON operations
FOR EACH STATEMENT EXECUTE FUNCTION reject_ledger_edit();
CREATE TRIGGER immutable_postings BEFORE UPDATE OR DELETE OR TRUNCATE ON postings
FOR EACH STATEMENT EXECUTE FUNCTION reject_ledger_edit();
CREATE TRIGGER immutable_audit BEFORE UPDATE OR DELETE OR TRUNCATE ON admin_audit
FOR EACH STATEMENT EXECUTE FUNCTION reject_ledger_edit();
CREATE TRIGGER immutable_requests BEFORE UPDATE OR DELETE OR TRUNCATE ON economy_requests
FOR EACH STATEMENT EXECUTE FUNCTION reject_ledger_edit();
