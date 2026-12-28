-- An owner can rotate a key in place. Reconnecting after revocation always
-- creates a different connection, so old grants cannot become valid again.
CREATE TABLE connections (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    owner_user_id bigint NOT NULL REFERENCES users(id),
    bot_id bigint,
    audience text NOT NULL CHECK (audience IN ('http','client','admin')),
    client_id text NOT NULL DEFAULT '',
    mask text NOT NULL DEFAULT '',
    scopes text[] NOT NULL DEFAULT '{}',
    revision bigint NOT NULL DEFAULT 1 CHECK (revision > 0),
    created_at timestamptz NOT NULL,
    updated_at timestamptz NOT NULL,
    revoked_at timestamptz,
    webhook_url text NOT NULL DEFAULT '',
    webhook_secret bytea,
    webhook_revision bigint NOT NULL DEFAULT 0 CHECK (webhook_revision >= 0),
    webhook_after_event_id bigint NOT NULL DEFAULT 0 CHECK (webhook_after_event_id >= 0),
    UNIQUE (id,owner_user_id),
    FOREIGN KEY (bot_id,owner_user_id) REFERENCES bots(id,owner_user_id),
    CHECK ((audience='http') = (bot_id IS NOT NULL)),
    CHECK ((audience='http') = (mask<>'')),
    CHECK ((audience='http') = (client_id='')),
    CHECK ((webhook_url='') = (webhook_secret IS NULL)),
    CHECK (webhook_url='' OR audience='http')
);
CREATE UNIQUE INDEX active_bot_connection ON connections(bot_id)
    WHERE audience='http' AND revoked_at IS NULL;
CREATE UNIQUE INDEX active_agent_connection ON connections(owner_user_id,client_id,audience)
    WHERE audience<>'http' AND revoked_at IS NULL;
CREATE INDEX bot_connection_history ON connections(bot_id,id DESC);
CREATE INDEX player_connections ON connections(owner_user_id,id DESC);

CREATE TABLE credential_digests (
    digest bytea PRIMARY KEY CHECK (octet_length(digest)=32),
    connection_id bigint NOT NULL REFERENCES connections(id),
    revision bigint NOT NULL CHECK (revision > 0),
    created_at timestamptz NOT NULL,
    revoked_at timestamptz,
    UNIQUE (connection_id,revision)
);
CREATE UNIQUE INDEX active_credential ON credential_digests(connection_id) WHERE revoked_at IS NULL;

-- Only short-lived authorization state is eligible for physical cleanup.
-- Signatures and one-use handles are indexed by digest.
CREATE TABLE oauth_grants (
    kind text NOT NULL CHECK (kind IN ('request','code','pkce','access')),
    digest bytea NOT NULL CHECK (octet_length(digest)=32),
    request_id text NOT NULL,
    client_id text NOT NULL,
    audience text NOT NULL CHECK (audience IN ('client','admin','bot')),
    connection_id bigint REFERENCES connections(id),
    session jsonb NOT NULL CHECK (jsonb_typeof(session)='object'),
    revision bigint NOT NULL DEFAULT 1 CHECK (revision > 0),
    created_at timestamptz NOT NULL,
    expires_at timestamptz NOT NULL CHECK (expires_at>created_at),
    revoked_at timestamptz,
    PRIMARY KEY (kind,digest),
    CHECK (kind='request' OR connection_id IS NOT NULL)
);
CREATE INDEX grant_expiry ON oauth_grants(expires_at);
CREATE INDEX connection_grants ON oauth_grants(connection_id);
CREATE INDEX request_grants ON oauth_grants(request_id);

CREATE TABLE agent_intents (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    connection_id bigint NOT NULL,
    user_id bigint NOT NULL REFERENCES users(id),
    request_id text NOT NULL,
    kind text NOT NULL,
    target text NOT NULL,
    fingerprint bytea NOT NULL CHECK (octet_length(fingerprint)=32),
    quote_id uuid UNIQUE REFERENCES trade_quotes(id),
    terms jsonb NOT NULL CHECK (jsonb_typeof(terms)='object'),
    revision bigint NOT NULL DEFAULT 1 CHECK (revision > 0),
    status text NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending','processing','declined','expired','confirmed','rejected')),
    created_at timestamptz NOT NULL,
    expires_at timestamptz NOT NULL CHECK (expires_at>created_at),
    decided_at timestamptz,
    decision_request_id text,
    result jsonb,
    FOREIGN KEY (connection_id,user_id) REFERENCES connections(id,owner_user_id),
    UNIQUE (user_id,request_id),
    UNIQUE (user_id,decision_request_id)
);
CREATE INDEX agent_inbox ON agent_intents(user_id,id DESC);
CREATE INDEX pending_connection_intents ON agent_intents(connection_id) WHERE status='pending';

-- The immutable event is also the command receipt. No key material belongs
-- in parameters, previous state, or result.
CREATE TABLE integration_events (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    actor_id bigint NOT NULL REFERENCES users(id),
    request_id text NOT NULL,
    kind text NOT NULL,
    connection_id bigint REFERENCES connections(id),
    fingerprint bytea NOT NULL CHECK (octet_length(fingerprint)=32),
    parameters jsonb NOT NULL,
    previous jsonb NOT NULL,
    result jsonb NOT NULL CHECK (jsonb_typeof(result)='object'),
    created_at timestamptz NOT NULL,
    UNIQUE (actor_id,request_id)
);
CREATE INDEX connection_events ON integration_events(connection_id,id DESC);
CREATE TRIGGER immutable_integration_events BEFORE UPDATE OR DELETE OR TRUNCATE ON integration_events
FOR EACH STATEMENT EXECUTE FUNCTION reject_ledger_edit();

CREATE TABLE webhook_deliveries (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    connection_id bigint NOT NULL REFERENCES connections(id),
    payment_event_id bigint NOT NULL REFERENCES payment_events(id),
    webhook_revision bigint NOT NULL CHECK (webhook_revision > 0),
    revision bigint NOT NULL DEFAULT 1 CHECK (revision > 0),
    status text NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending','delivering','delivered','failed','canceled')),
    attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    next_attempt_at timestamptz NOT NULL,
    last_http_status integer,
    last_code text NOT NULL DEFAULT '',
    updated_at timestamptz NOT NULL,
    UNIQUE (connection_id,payment_event_id)
);
CREATE INDEX due_webhooks ON webhook_deliveries(next_attempt_at,id) WHERE status IN ('pending','delivering');
CREATE INDEX connection_deliveries ON webhook_deliveries(connection_id,id DESC);
