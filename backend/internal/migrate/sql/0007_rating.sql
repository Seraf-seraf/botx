-- users.telegram_id and the immutable markets.bot_id are unique. Neither
-- the session nor the current username participates in the voting key.
CREATE TABLE votes (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    user_id bigint NOT NULL REFERENCES users(id),
    market_id bigint NOT NULL REFERENCES markets(id),
    revision bigint NOT NULL CHECK (revision > 0),
    value smallint NOT NULL CHECK (value BETWEEN 1 AND 5),
    active boolean NOT NULL,
    updated_at timestamptz NOT NULL,
    UNIQUE (user_id, market_id)
);
CREATE INDEX market_votes ON votes(market_id, id DESC);

CREATE TABLE vote_restrictions (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    vote_id bigint NOT NULL REFERENCES votes(id),
    reason text NOT NULL CHECK (reason <> ''),
    created_at timestamptz NOT NULL,
    revoked_at timestamptz
);
CREATE UNIQUE INDEX one_active_restriction ON vote_restrictions(vote_id) WHERE revoked_at IS NULL;

CREATE TABLE rating_requests (
    actor_id bigint NOT NULL REFERENCES users(id),
    request_id text NOT NULL,
    fingerprint bytea NOT NULL CHECK (octet_length(fingerprint) = 32),
    admin boolean NOT NULL,
    result jsonb NOT NULL CHECK (jsonb_typeof(result) = 'object'),
    PRIMARY KEY (actor_id,request_id)
);

CREATE TABLE vote_events (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    vote_id bigint REFERENCES votes(id),
    user_id bigint NOT NULL REFERENCES users(id),
    actor_id bigint NOT NULL REFERENCES users(id),
    request_id text NOT NULL,
    kind text NOT NULL,
    reason text NOT NULL,
    parameters jsonb NOT NULL,
    previous jsonb NOT NULL,
    result jsonb NOT NULL,
    created_at timestamptz NOT NULL,
    FOREIGN KEY (actor_id,request_id) REFERENCES rating_requests(actor_id,request_id)
        DEFERRABLE INITIALLY DEFERRED,
    UNIQUE NULLS NOT DISTINCT (actor_id,request_id,vote_id)
);
CREATE INDEX user_vote_events ON vote_events(user_id,id DESC);
CREATE UNIQUE INDEX deleted_voter ON vote_events(user_id) WHERE kind='account_deleted';

CREATE TRIGGER immutable_rating_requests BEFORE UPDATE OR DELETE OR TRUNCATE ON rating_requests
FOR EACH STATEMENT EXECUTE FUNCTION reject_ledger_edit();
CREATE TRIGGER immutable_vote_events BEFORE UPDATE OR DELETE OR TRUNCATE ON vote_events
FOR EACH STATEMENT EXECUTE FUNCTION reject_ledger_edit();

CREATE TABLE rating_state (
    market_id bigint PRIMARY KEY REFERENCES markets(id),
    vote_sum bigint NOT NULL,
    n bigint NOT NULL CHECK (n >= 0),
    numerator bigint GENERATED ALWAYS AS (vote_sum + 15) STORED,
    denominator bigint GENERATED ALWAYS AS (n + 5) STORED,
    achieved_at timestamptz,
    CHECK (vote_sum BETWEEN n AND n::numeric * 5),
    CHECK ((n >= 3) = (achieved_at IS NOT NULL))
);

-- A generation can be empty. Committing its header and rows together
-- publishes a complete cut and reserves its UTC slot across restarts.
CREATE TABLE rating_snapshots (
    slot timestamptz PRIMARY KEY,
    published_at timestamptz NOT NULL CHECK (published_at >= slot),
    CHECK (slot = date_bin('15 minutes',slot,timestamptz '2000-01-01 00:00:00+00'))
);
CREATE TABLE rating_snapshot_markets (
    slot timestamptz NOT NULL REFERENCES rating_snapshots(slot),
    market_id bigint NOT NULL REFERENCES markets(id),
    vote_sum bigint NOT NULL,
    n bigint NOT NULL CHECK (n >= 0),
    achieved_at timestamptz,
    rank bigint CHECK (rank > 0),
    ascending_rank bigint CHECK (ascending_rank > 0),
    price_minor bigint NOT NULL CHECK (price_minor > 0),
    trades bigint NOT NULL CHECK (trades >= 0),
    players bigint NOT NULL CHECK (players >= 0),
    PRIMARY KEY (slot,market_id),
    UNIQUE (slot,rank),
    UNIQUE (slot,ascending_rank),
    CHECK ((n >= 3) = (achieved_at IS NOT NULL)),
    CHECK ((n >= 3) = (rank IS NOT NULL)),
    CHECK ((n >= 3) = (ascending_rank IS NOT NULL))
);
