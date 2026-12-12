CREATE TABLE users (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    telegram_id bigint UNIQUE NOT NULL CHECK (telegram_id > 0),
    username text,
    created_at timestamptz NOT NULL
);

CREATE TABLE auth_sessions (
    token_hash bytea PRIMARY KEY CHECK (octet_length(token_hash) = 32),
    init_hash bytea UNIQUE NOT NULL CHECK (octet_length(init_hash) = 32),
    user_id bigint NOT NULL REFERENCES users (id),
    created_at timestamptz NOT NULL,
    expires_at timestamptz NOT NULL CHECK (expires_at > created_at),
    replay_until timestamptz NOT NULL,
    revoked_at timestamptz
);

CREATE INDEX auth_sessions_cleanup ON auth_sessions ((GREATEST(expires_at, replay_until)));
