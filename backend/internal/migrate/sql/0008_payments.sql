-- Keep user keys, including pre-existing trade requests, in economy_requests.
CREATE TABLE bot_requests (
    actor_bot_id bigint NOT NULL REFERENCES bots(id),
    request_id text NOT NULL,
    fingerprint bytea NOT NULL CHECK (octet_length(fingerprint) = 32),
    result jsonb NOT NULL CHECK (jsonb_typeof(result) = 'object'),
    PRIMARY KEY (actor_bot_id,request_id)
);

ALTER TABLE operations
    ALTER COLUMN actor_id DROP NOT NULL,
    ADD COLUMN actor_bot_id bigint REFERENCES bots(id),
    ADD CHECK (
        (actor_id IS NOT NULL AND actor_bot_id IS NULL AND initiator <> 'bot') OR
        (actor_id IS NULL AND actor_bot_id IS NOT NULL AND initiator = 'bot'
            AND kind IN ('transfer','payment','reward'))
    ),
    ADD UNIQUE (actor_bot_id,request_id),
    ADD FOREIGN KEY (actor_bot_id,request_id) REFERENCES bot_requests(actor_bot_id,request_id)
        DEFERRABLE INITIALLY DEFERRED;

-- Global transfer settings cannot grant access to any player's account.
CREATE TABLE transfer_permissions (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    user_id bigint NOT NULL REFERENCES users(id),
    bot_id bigint NOT NULL REFERENCES bots(id),
    per_transfer_minor bigint NOT NULL CHECK (per_transfer_minor > 0),
    budget_minor bigint NOT NULL CHECK (budget_minor > 0),
    spent_minor bigint NOT NULL DEFAULT 0 CHECK (spent_minor BETWEEN 0 AND budget_minor),
    revision bigint NOT NULL DEFAULT 1 CHECK (revision > 0),
    updated_at timestamptz NOT NULL,
    revoked_at timestamptz,
    UNIQUE (user_id,bot_id)
);
CREATE INDEX player_permissions ON transfer_permissions(user_id,id DESC);

CREATE TABLE transfer_permission_events (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    permission_id bigint NOT NULL REFERENCES transfer_permissions(id),
    actor_id bigint NOT NULL REFERENCES users(id),
    request_id text NOT NULL,
    kind text NOT NULL,
    reason text NOT NULL,
    parameters jsonb NOT NULL,
    previous jsonb NOT NULL,
    result jsonb NOT NULL,
    created_at timestamptz NOT NULL,
    UNIQUE (actor_id,request_id),
    FOREIGN KEY (actor_id,request_id) REFERENCES economy_requests(actor_id,request_id)
        DEFERRABLE INITIALLY DEFERRED
);

CREATE TABLE payment_requests (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    provider_bot_id bigint NOT NULL REFERENCES bots(id),
    payer_user_id bigint REFERENCES users(id),
    payer_bot_id bigint REFERENCES bots(id),
    purpose text NOT NULL CHECK (purpose <> ''),
    amount_minor bigint NOT NULL CHECK (amount_minor > 0),
    status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','paid','canceled','expired')),
    revision bigint NOT NULL DEFAULT 1 CHECK (revision > 0),
    created_at timestamptz NOT NULL,
    expires_at timestamptz NOT NULL CHECK (expires_at > created_at),
    operation_id bigint UNIQUE REFERENCES operations(id),
    CHECK (num_nonnulls(payer_user_id,payer_bot_id) = 1),
    CHECK (payer_bot_id IS DISTINCT FROM provider_bot_id),
    CHECK ((status = 'paid') = (operation_id IS NOT NULL))
);
CREATE INDEX open_payment_expiry ON payment_requests(expires_at,id) WHERE status = 'open';

CREATE TABLE payment_events (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    payment_id bigint NOT NULL REFERENCES payment_requests(id),
    status text NOT NULL CHECK (status IN ('open','paid','canceled','expired')),
    actor_id bigint REFERENCES users(id),
    actor_bot_id bigint REFERENCES bots(id),
    request_id text,
    created_at timestamptz NOT NULL,
    CHECK (status = 'expired' OR (request_id IS NOT NULL AND num_nonnulls(actor_id,actor_bot_id) = 1)),
    UNIQUE (payment_id,status)
);
CREATE UNIQUE INDEX one_terminal_payment_event ON payment_events(payment_id) WHERE status <> 'open';

-- A receipt references two actual postings. The reserve's fee leg never
-- makes its operator a party to the private transaction.
CREATE TABLE transfer_receipts (
    operation_id bigint PRIMARY KEY REFERENCES operations(id),
    sender_wallet_id bigint NOT NULL,
    recipient_wallet_id bigint NOT NULL,
    permission_id bigint REFERENCES transfer_permissions(id),
    CHECK (sender_wallet_id <> recipient_wallet_id),
    FOREIGN KEY (sender_wallet_id,operation_id) REFERENCES postings(wallet_id,operation_id),
    FOREIGN KEY (recipient_wallet_id,operation_id) REFERENCES postings(wallet_id,operation_id)
);
CREATE INDEX outgoing_receipts ON transfer_receipts(sender_wallet_id,operation_id DESC);
CREATE INDEX incoming_receipts ON transfer_receipts(recipient_wallet_id,operation_id DESC);

CREATE TRIGGER immutable_bot_requests BEFORE UPDATE OR DELETE OR TRUNCATE ON bot_requests
FOR EACH STATEMENT EXECUTE FUNCTION reject_ledger_edit();
CREATE TRIGGER immutable_permission_events BEFORE UPDATE OR DELETE OR TRUNCATE ON transfer_permission_events
FOR EACH STATEMENT EXECUTE FUNCTION reject_ledger_edit();
CREATE TRIGGER immutable_payment_events BEFORE UPDATE OR DELETE OR TRUNCATE ON payment_events
FOR EACH STATEMENT EXECUTE FUNCTION reject_ledger_edit();
CREATE TRIGGER immutable_transfer_receipts BEFORE UPDATE OR DELETE OR TRUNCATE ON transfer_receipts
FOR EACH STATEMENT EXECUTE FUNCTION reject_ledger_edit();

-- Existing rates, including explicit zeroes, take precedence. Audit and
-- previously recorded request outcomes retain the historical settings.
UPDATE economy_settings
SET values_json = ('{"transferRate":"0.5","paymentRate":"0.5","rewardRate":"0","adminRate":"0"}'::jsonb || values_json)
    - ARRAY['rewardLimitMinor','rewardBudgetMinor','rewardPeriodSeconds']
WHERE singleton;
