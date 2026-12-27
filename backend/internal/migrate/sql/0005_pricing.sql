CREATE TABLE crypto_snapshots (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    slot timestamptz NOT NULL UNIQUE,
    published_at timestamptz NOT NULL,
    btc_at timestamptz NOT NULL,
    gram_at timestamptz NOT NULL,
    btc_pct numeric NOT NULL CHECK (btc_pct > '-Infinity' AND btc_pct < 'Infinity'),
    gram_pct numeric NOT NULL CHECK (gram_pct > '-Infinity' AND gram_pct < 'Infinity'),
    k numeric NOT NULL CHECK (k BETWEEN 0.95 AND 1.05),
    CHECK (slot = date_bin('15 minutes',slot,timestamptz '2000-01-01 00:00:00+00')),
    CHECK (published_at >= slot AND published_at < slot + interval '15 minutes'),
    CHECK (btc_at >= slot AND btc_at < slot + interval '15 minutes'),
    CHECK (gram_at >= slot AND gram_at < slot + interval '15 minutes')
);

-- Claiming an attempt and publishing a complete pair are separate atomic
-- operations. A stalled request never holds a database lock.
CREATE TABLE crypto_source_state (
    singleton boolean PRIMARY KEY CHECK (singleton),
    attempt_slot timestamptz,
    attempted_at timestamptz,
    attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    last_error text NOT NULL DEFAULT '',
    snapshot_id bigint REFERENCES crypto_snapshots(id),
    CHECK ((attempt_slot IS NULL) = (attempts = 0)),
    CHECK ((attempted_at IS NULL) = (attempts = 0))
);
INSERT INTO crypto_source_state(singleton) VALUES (true);

-- Only confirmed transfers between a player and the reserve appear here.
CREATE TABLE market_fills (
    event_id text PRIMARY KEY CHECK (event_id <> ''),
    market_id bigint NOT NULL REFERENCES markets(id),
    player_id bigint NOT NULL REFERENCES users(id),
    executed_at timestamptz NOT NULL,
    quantity_delta bigint NOT NULL CHECK (quantity_delta <> 0),
    gross_minor bigint NOT NULL CHECK (gross_minor > 0)
);
CREATE INDEX market_fill_activity ON market_fills(market_id, executed_at, player_id);
CREATE INDEX market_player_fills ON market_fills(market_id, player_id);

-- quote contains the complete versioned projection, including its inputs,
-- window, optional decay anchor, and the activity used at publication.
CREATE TABLE quote_history (
    market_id bigint NOT NULL REFERENCES markets(id),
    revision bigint NOT NULL CHECK (revision > 0),
    event_kind text NOT NULL CHECK (event_kind IN ('open','tick','fill')),
    event_id text NOT NULL CHECK (event_id <> ''),
    as_of timestamptz NOT NULL,
    price_minor bigint NOT NULL CHECK (price_minor > 0),
    snapshot_id bigint REFERENCES crypto_snapshots(id),
    before_input jsonb CHECK (jsonb_typeof(before_input) = 'object'),
    quote jsonb NOT NULL CHECK (jsonb_typeof(quote) = 'object'),
    PRIMARY KEY (market_id, revision),
    UNIQUE (market_id, event_kind, event_id)
);
CREATE INDEX market_quote_series ON quote_history(market_id, as_of, revision);

-- BE04's immutable markets row retains the original full reserve. Only
-- OpenTx creates a current pointer, atomically with the first publication.
CREATE TABLE market_price_state (
    market_id bigint PRIMARY KEY REFERENCES markets(id),
    revision bigint NOT NULL,
    opened_at timestamptz NOT NULL,
    last_growth_at timestamptz,
    FOREIGN KEY (market_id, revision) REFERENCES quote_history(market_id, revision),
    CHECK (last_growth_at >= opened_at)
);

CREATE TRIGGER immutable_crypto_snapshots BEFORE UPDATE OR DELETE OR TRUNCATE ON crypto_snapshots
FOR EACH STATEMENT EXECUTE FUNCTION reject_ledger_edit();
CREATE TRIGGER immutable_market_fills BEFORE UPDATE OR DELETE OR TRUNCATE ON market_fills
FOR EACH STATEMENT EXECUTE FUNCTION reject_ledger_edit();
CREATE TRIGGER immutable_quote_history BEFORE UPDATE OR DELETE OR TRUNCATE ON quote_history
FOR EACH STATEMENT EXECUTE FUNCTION reject_ledger_edit();
