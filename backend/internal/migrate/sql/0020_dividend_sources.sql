-- An anchor carries the current price, never the historic fill that produced it.
CREATE TABLE dividend_quote_times (
    market_id bigint NOT NULL,
    revision bigint NOT NULL,
    effective_at timestamptz NOT NULL,
    is_anchor boolean NOT NULL DEFAULT false,
    PRIMARY KEY (market_id,revision),
    FOREIGN KEY (market_id,revision) REFERENCES quote_history(market_id,revision)
);
CREATE INDEX dividend_quote_period ON dividend_quote_times(market_id,effective_at,revision);
INSERT INTO dividend_quote_times(market_id,revision,effective_at,is_anchor)
SELECT market_id,revision,statement_timestamp(),true FROM market_price_state;

CREATE TABLE dividend_boundaries (
    market_id bigint PRIMARY KEY REFERENCES markets(id),
    closed_until timestamptz NOT NULL
);

CREATE TABLE dividend_fills (
    event_id text PRIMARY KEY REFERENCES market_fills(event_id),
    market_id bigint NOT NULL,
    revision bigint NOT NULL,
    FOREIGN KEY (market_id,revision) REFERENCES dividend_quote_times(market_id,revision)
);
CREATE INDEX dividend_fill_revision ON dividend_fills(market_id,revision);

CREATE TABLE dividend_costs (
    operation_id bigint PRIMARY KEY,
    player_id bigint NOT NULL,
    market_id bigint NOT NULL,
    revision bigint NOT NULL,
    fee_minor bigint NOT NULL CHECK (fee_minor >= 0),
    spread_minor bigint NOT NULL CHECK (spread_minor >= 0),
    UNIQUE (market_id,revision),
    FOREIGN KEY (operation_id,player_id) REFERENCES trade_receipts(operation_id,player_id),
    FOREIGN KEY (market_id,revision) REFERENCES dividend_quote_times(market_id,revision)
);

CREATE TRIGGER immutable_dividend_quotes BEFORE UPDATE OR DELETE OR TRUNCATE ON dividend_quote_times
FOR EACH STATEMENT EXECUTE FUNCTION reject_ledger_edit();
CREATE TRIGGER immutable_dividend_fills BEFORE UPDATE OR DELETE OR TRUNCATE ON dividend_fills
FOR EACH STATEMENT EXECUTE FUNCTION reject_ledger_edit();
CREATE TRIGGER immutable_dividend_costs BEFORE UPDATE OR DELETE OR TRUNCATE ON dividend_costs
FOR EACH STATEMENT EXECUTE FUNCTION reject_ledger_edit();
