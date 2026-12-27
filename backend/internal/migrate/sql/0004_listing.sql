CREATE TABLE bots (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    telegram_id bigint UNIQUE NOT NULL CHECK (telegram_id > 0),
    owner_user_id bigint NOT NULL REFERENCES users(id),
    username text NOT NULL CHECK (username COLLATE "C" ~ '^[a-z0-9_]+$'),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (id, owner_user_id)
);

CREATE TABLE listing_applications (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    owner_user_id bigint NOT NULL REFERENCES users(id),
    bot_id bigint,
    revision bigint NOT NULL DEFAULT 1 CHECK (revision > 0),
    draft jsonb NOT NULL CHECK (jsonb_typeof(draft) = 'object'),
    status text NOT NULL DEFAULT 'draft'
        CHECK (status IN ('draft','pending','revision','rejected','approved')),
    verification_status text NOT NULL DEFAULT 'unverified'
        CHECK (verification_status IN ('unverified','pending','verified','failed')),
    verification_requested_at timestamptz,
    verification_decided_at timestamptz,
    verification_reason text NOT NULL DEFAULT '',
    moderation_reason text NOT NULL DEFAULT '',
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (bot_id, owner_user_id) REFERENCES bots(id, owner_user_id),
    UNIQUE (id, bot_id),
    CHECK (verification_status <> 'verified' OR bot_id IS NOT NULL),
    CHECK (verification_status = 'unverified' OR verification_requested_at IS NOT NULL),
    CHECK ((verification_status IN ('verified','failed')) = (verification_decided_at IS NOT NULL)),
    CHECK ((verification_status IN ('verified','failed')) = (verification_reason <> '')),
    CHECK (status IN ('draft','revision') OR verification_status = 'verified'),
    CHECK (status NOT IN ('revision','rejected') OR moderation_reason <> '')
);
CREATE UNIQUE INDEX one_active_listing ON listing_applications(bot_id)
    WHERE bot_id IS NOT NULL AND status <> 'rejected';
CREATE INDEX owner_listings ON listing_applications(owner_user_id, id DESC);
CREATE INDEX verification_queue ON listing_applications(id DESC) WHERE verification_status = 'pending';
CREATE INDEX moderation_queue ON listing_applications(id DESC) WHERE status = 'pending';

CREATE TABLE listing_requests (
    actor_id bigint NOT NULL REFERENCES users(id),
    request_id uuid NOT NULL,
    application_id bigint REFERENCES listing_applications(id),
    admin boolean NOT NULL,
    fingerprint bytea NOT NULL CHECK (octet_length(fingerprint) = 32),
    result jsonb NOT NULL CHECK (jsonb_typeof(result) = 'object'),
    PRIMARY KEY (actor_id, request_id)
);

CREATE TABLE listing_events (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    application_id bigint NOT NULL REFERENCES listing_applications(id),
    revision bigint NOT NULL CHECK (revision > 0),
    actor_id bigint NOT NULL REFERENCES users(id),
    roles text[] NOT NULL CHECK (cardinality(roles) > 0),
    request_id uuid NOT NULL,
    kind text NOT NULL,
    previous_status text NOT NULL,
    status text NOT NULL,
    previous_verification text NOT NULL,
    verification text NOT NULL,
    reason text NOT NULL DEFAULT '',
    parameters jsonb NOT NULL DEFAULT '{}',
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (actor_id, request_id) REFERENCES listing_requests(actor_id, request_id),
    UNIQUE (actor_id, request_id, kind)
);
CREATE INDEX listing_history ON listing_events(application_id, id);
CREATE UNIQUE INDEX primary_share_issue ON listing_events(application_id) WHERE kind = 'shares_issued';

CREATE TABLE markets (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    application_id bigint UNIQUE NOT NULL,
    bot_id bigint UNIQUE NOT NULL REFERENCES bots(id),
    ticker text UNIQUE NOT NULL CHECK (ticker COLLATE "C" ~ '^[A-Z][A-Z0-9]{0,15}$'),
    status text NOT NULL DEFAULT 'awaiting_open' CHECK (status = 'awaiting_open'),
    base_price_minor bigint NOT NULL CHECK (base_price_minor > 0),
    issued_quantity bigint NOT NULL CHECK (issued_quantity > 0),
    reserve_quantity bigint NOT NULL CHECK (reserve_quantity BETWEEN 0 AND issued_quantity),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (application_id, bot_id) REFERENCES listing_applications(id, bot_id),
    CHECK (reserve_quantity = issued_quantity),
    CHECK (base_price_minor::numeric * issued_quantity <= 9223372036854775807)
);

CREATE TRIGGER immutable_listing_requests BEFORE UPDATE OR DELETE OR TRUNCATE ON listing_requests
FOR EACH STATEMENT EXECUTE FUNCTION reject_ledger_edit();
CREATE TRIGGER immutable_listing_events BEFORE UPDATE OR DELETE OR TRUNCATE ON listing_events
FOR EACH STATEMENT EXECUTE FUNCTION reject_ledger_edit();
CREATE TRIGGER immutable_initial_markets BEFORE UPDATE OR DELETE OR TRUNCATE ON markets
FOR EACH STATEMENT EXECUTE FUNCTION reject_ledger_edit();
