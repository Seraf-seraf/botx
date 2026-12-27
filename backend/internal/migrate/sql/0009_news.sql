CREATE TABLE bot_profile_revisions (
    bot_id bigint NOT NULL REFERENCES bots(id),
    revision bigint NOT NULL CHECK (revision > 1),
    profile jsonb NOT NULL CHECK (jsonb_typeof(profile) = 'object'),
    status text NOT NULL CHECK (status IN ('in_review','approved','changes_requested','rejected')),
    reason text NOT NULL,
    created_at timestamptz NOT NULL,
    PRIMARY KEY (bot_id,revision),
    CHECK ((status = 'in_review') = (reason = ''))
);
CREATE INDEX approved_profiles ON bot_profile_revisions(bot_id,revision DESC) WHERE status = 'approved';
CREATE INDEX owner_bots ON bots(owner_user_id,id DESC);
CREATE INDEX checked_bot_metadata ON listing_events((parameters->>'botId'),id DESC)
    WHERE kind IN ('verified','approved');

-- An editable listing draft can change after verification. Read only the
-- immutable snapshot that actually passed a check, never the live draft.
CREATE VIEW news_bots AS
SELECT b.id,b.owner_user_id,b.username,b.telegram_id,
       COALESCE(NULLIF(base.draft->>'name',''),b.username) AS name,
       COALESCE(approved.profile,jsonb_build_object(
           'description',base.draft->>'description',
           'category',base.draft->>'category',
           'links',base.draft->>'links')) AS profile
FROM bots b
LEFT JOIN LATERAL (
    SELECT r.result #> '{application,draft}' AS draft
    FROM listing_events e JOIN listing_requests r USING (actor_id,request_id)
    WHERE e.kind IN ('verified','approved') AND e.parameters->>'botId' = b.id::text
    ORDER BY e.id DESC LIMIT 1
) base ON true
LEFT JOIN LATERAL (
    SELECT p.profile FROM bot_profile_revisions p
    WHERE p.bot_id=b.id AND p.status='approved'
    ORDER BY p.revision DESC LIMIT 1
) approved ON true;

CREATE TABLE publications (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    source text NOT NULL CHECK (source IN ('bot','system')),
    bot_id bigint REFERENCES bots(id),
    author_id bigint NOT NULL REFERENCES users(id),
    revision bigint NOT NULL CHECK (revision > 0),
    latest_revision bigint NOT NULL CHECK (latest_revision BETWEEN 1 AND revision),
    active_revision bigint CHECK (active_revision BETWEEN 1 AND latest_revision),
    status text NOT NULL CHECK (status IN ('draft','in_review','published','changes_requested','rejected')),
    updated_at timestamptz NOT NULL,
    published_at timestamptz,
    CHECK ((source='bot') = (bot_id IS NOT NULL)),
    CHECK ((active_revision IS NULL) = (published_at IS NULL)),
    CHECK ((status='published') = (active_revision IS NOT DISTINCT FROM latest_revision)),
    CHECK (source='bot' OR status='published')
);
CREATE INDEX bot_publications ON publications(bot_id,id DESC);
CREATE INDEX publication_queue ON publications(id DESC) WHERE status='in_review';
CREATE INDEX published_news ON publications(published_at DESC,id DESC) WHERE active_revision IS NOT NULL;

CREATE TABLE publication_revisions (
    publication_id bigint NOT NULL REFERENCES publications(id),
    revision bigint NOT NULL CHECK (revision > 0),
    author_id bigint NOT NULL REFERENCES users(id),
    content jsonb NOT NULL CHECK (jsonb_typeof(content) = 'object'),
    created_at timestamptz NOT NULL,
    PRIMARY KEY (publication_id,revision)
);
ALTER TABLE publications
    ADD FOREIGN KEY (id,latest_revision) REFERENCES publication_revisions(publication_id,revision)
        DEFERRABLE INITIALLY DEFERRED,
    ADD FOREIGN KEY (id,active_revision) REFERENCES publication_revisions(publication_id,revision)
        DEFERRABLE INITIALLY DEFERRED;

CREATE TABLE news_requests (
    actor_id bigint NOT NULL REFERENCES users(id),
    request_id text NOT NULL,
    permission text NOT NULL,
    owner_bot_id bigint REFERENCES bots(id),
    fingerprint bytea NOT NULL CHECK (octet_length(fingerprint)=32),
    result jsonb NOT NULL CHECK (jsonb_typeof(result)='object'),
    PRIMARY KEY (actor_id,request_id)
);

CREATE TABLE news_events (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    actor_id bigint NOT NULL,
    actor_name text NOT NULL,
    roles text[] NOT NULL CHECK (cardinality(roles)>0),
    request_id text NOT NULL,
    kind text NOT NULL,
    bot_id bigint REFERENCES bots(id),
    publication_id bigint REFERENCES publications(id),
    content_revision bigint,
    reason text NOT NULL,
    parameters jsonb NOT NULL,
    previous jsonb NOT NULL,
    result jsonb NOT NULL,
    created_at timestamptz NOT NULL,
    UNIQUE (actor_id,request_id),
    FOREIGN KEY (actor_id,request_id) REFERENCES news_requests(actor_id,request_id),
    FOREIGN KEY (publication_id,content_revision) REFERENCES publication_revisions(publication_id,revision),
    CHECK (bot_id IS NOT NULL OR publication_id IS NOT NULL),
    CHECK ((publication_id IS NULL) = (content_revision IS NULL))
);
CREATE INDEX publication_history ON news_events(publication_id,id DESC) WHERE publication_id IS NOT NULL;

CREATE TABLE bot_subscriptions (
    user_id bigint NOT NULL REFERENCES users(id),
    bot_id bigint NOT NULL REFERENCES bots(id),
    created_at timestamptz NOT NULL,
    PRIMARY KEY (user_id,bot_id)
);

CREATE TRIGGER immutable_bot_profile_revisions BEFORE UPDATE OR DELETE OR TRUNCATE ON bot_profile_revisions
FOR EACH STATEMENT EXECUTE FUNCTION reject_ledger_edit();
CREATE TRIGGER immutable_publication_revisions BEFORE UPDATE OR DELETE OR TRUNCATE ON publication_revisions
FOR EACH STATEMENT EXECUTE FUNCTION reject_ledger_edit();
CREATE TRIGGER immutable_news_requests BEFORE UPDATE OR DELETE OR TRUNCATE ON news_requests
FOR EACH STATEMENT EXECUTE FUNCTION reject_ledger_edit();
CREATE TRIGGER immutable_news_events BEFORE UPDATE OR DELETE OR TRUNCATE ON news_events
FOR EACH STATEMENT EXECUTE FUNCTION reject_ledger_edit();
