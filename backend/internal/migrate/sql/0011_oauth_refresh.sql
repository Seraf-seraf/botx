-- Unbound pre-upgrade grants cannot acquire a Telegram session retroactively.
ALTER TABLE oauth_grants
    DROP CONSTRAINT oauth_grants_kind_check,
    ADD CONSTRAINT oauth_grants_kind_check CHECK (kind IN ('request','code','pkce','access','refresh')),
    ADD COLUMN auth_session_hash bytea REFERENCES auth_sessions(token_hash) ON DELETE CASCADE,
    ADD CONSTRAINT refresh_requires_session CHECK (
        kind <> 'refresh' OR (auth_session_hash IS NOT NULL AND audience IN ('client','admin'))
    );

CREATE INDEX grant_session ON oauth_grants(auth_session_hash) WHERE auth_session_hash IS NOT NULL;
