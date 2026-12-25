CREATE TABLE bots (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    owner_user_id bigint NOT NULL REFERENCES users(id),
    telegram_id bigint NOT NULL UNIQUE CHECK (telegram_id > 0),
    username text NOT NULL CHECK (username COLLATE "C" ~ '^[a-z0-9_]+$'),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (id, owner_user_id)
);

CREATE TABLE listing_applications (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    owner_user_id bigint NOT NULL REFERENCES users(id),
    bot_id bigint,
    draft jsonb NOT NULL CHECK (jsonb_typeof(draft) = 'object'),
    revision bigint NOT NULL DEFAULT 1 CHECK (revision > 0),
    status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','revision','pending','approved','rejected')),
    verification_status text NOT NULL DEFAULT 'unverified'
        CHECK (verification_status IN ('unverified','pending','verified','failed')),
    verification_requested_at timestamptz,
    verification_checked_at timestamptz,
    -- Only the applicant-visible reason is stored here. Staff notes belong in listing_events.reason.
    verification_reason text NOT NULL DEFAULT '',
    moderation_reason text NOT NULL DEFAULT '',
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (bot_id, owner_user_id) REFERENCES bots(id, owner_user_id),
    CHECK (verification_status <> 'verified' OR bot_id IS NOT NULL),
    CHECK (status NOT IN ('pending','approved','rejected') OR verification_status = 'verified'),
    UNIQUE (id, bot_id)
);
CREATE INDEX listing_owner_page ON listing_applications(owner_user_id, id DESC);
CREATE UNIQUE INDEX listing_active_bot ON listing_applications(bot_id)
    WHERE bot_id IS NOT NULL AND status <> 'rejected';

CREATE TABLE listing_requests (
    actor_id bigint NOT NULL REFERENCES users(id),
    request_id uuid NOT NULL,
    application_id bigint REFERENCES listing_applications(id),
    kind text NOT NULL,
    permission text NOT NULL CHECK (permission IN ('listing.write.self','listing.moderate')),
    fingerprint bytea NOT NULL CHECK (octet_length(fingerprint) = 32),
    result jsonb NOT NULL CHECK (jsonb_typeof(result) = 'object'),
    PRIMARY KEY (actor_id, request_id)
);

CREATE TABLE listing_events (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    application_id bigint NOT NULL REFERENCES listing_applications(id),
    revision bigint NOT NULL CHECK (revision > 0),
    actor_id bigint NOT NULL REFERENCES users(id),
    actor_roles text[] NOT NULL CHECK (cardinality(actor_roles) > 0),
    request_id uuid NOT NULL,
    kind text NOT NULL,
    outcome text NOT NULL CHECK (outcome IN ('confirmed','rejected')),
    previous_status text,
    new_status text NOT NULL,
    previous_verification text,
    new_verification text NOT NULL,
    reason text NOT NULL DEFAULT '',
    owner_reason text NOT NULL DEFAULT '',
    parameters jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(parameters) = 'object'),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (actor_id, request_id) REFERENCES listing_requests(actor_id, request_id)
        DEFERRABLE INITIALLY DEFERRED,
    UNIQUE (actor_id, request_id, kind)
);
CREATE INDEX listing_application_history ON listing_events(application_id, id);

CREATE TABLE markets (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    application_id bigint NOT NULL UNIQUE,
    bot_id bigint NOT NULL UNIQUE REFERENCES bots(id),
    ticker text NOT NULL UNIQUE CHECK (ticker COLLATE "C" ~ '^[A-Z][A-Z0-9]{0,15}$'),
    status text NOT NULL DEFAULT 'awaiting_open' CHECK (status = 'awaiting_open'),
    base_price_minor bigint NOT NULL CHECK (base_price_minor > 0),
    issued_quantity bigint NOT NULL CHECK (issued_quantity > 0),
    reserve_quantity bigint NOT NULL CHECK (reserve_quantity BETWEEN 0 AND issued_quantity),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (application_id, bot_id) REFERENCES listing_applications(id, bot_id),
    CHECK (status <> 'awaiting_open' OR reserve_quantity = issued_quantity),
    CHECK (base_price_minor::numeric * issued_quantity <= 9223372036854775807)
);

CREATE FUNCTION reject_listing_edit() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'immutable listing history' USING ERRCODE = '55000';
END
$$;
CREATE TRIGGER immutable_listing_events BEFORE UPDATE OR DELETE OR TRUNCATE ON listing_events
    FOR EACH STATEMENT EXECUTE FUNCTION reject_listing_edit();
CREATE TRIGGER immutable_listing_requests BEFORE UPDATE OR DELETE OR TRUNCATE ON listing_requests
    FOR EACH STATEMENT EXECUTE FUNCTION reject_listing_edit();
