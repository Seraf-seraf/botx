-- token_hash remains the stable parent of MCP grants. Legacy sessions have no
-- renewable credentials and retain their original expiry.
ALTER TABLE auth_sessions
    ADD COLUMN access_hash bytea CHECK (octet_length(access_hash) = 32),
    ADD COLUMN access_expires_at timestamptz,
    ADD COLUMN refresh_hash bytea CHECK (octet_length(refresh_hash) = 32),
    ADD CONSTRAINT auth_session_credentials CHECK (
        (access_hash IS NULL AND access_expires_at IS NULL AND refresh_hash IS NULL)
        OR (access_hash IS NOT NULL AND access_expires_at IS NOT NULL AND refresh_hash IS NOT NULL
            AND access_expires_at <= expires_at)
    );

CREATE UNIQUE INDEX auth_session_access ON auth_sessions (COALESCE(access_hash, token_hash));
CREATE UNIQUE INDEX auth_session_refresh ON auth_sessions (refresh_hash) WHERE refresh_hash IS NOT NULL;
