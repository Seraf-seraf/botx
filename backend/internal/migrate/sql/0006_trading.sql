-- The original issuance in markets is immutable. Trading has its own
-- revision, separate from the listing application and price ticks.
CREATE TABLE trading_markets (
    market_id bigint PRIMARY KEY REFERENCES markets(id),
    revision bigint NOT NULL DEFAULT 1 CHECK (revision > 0),
    status text NOT NULL DEFAULT 'awaiting_open'
        CHECK (status IN ('awaiting_open','listed','suspended','sell_only','settled','delisted')),
    reserve_quantity bigint NOT NULL CHECK (reserve_quantity >= 0),
    max_order_gross_minor bigint CHECK (max_order_gross_minor > 0),
    opening_revision bigint CHECK (opening_revision = 1),
    run_id bigint,
    FOREIGN KEY (market_id, opening_revision) REFERENCES quote_history(market_id, revision),
    CHECK ((status = 'awaiting_open') = (opening_revision IS NULL)),
    CHECK ((status IN ('sell_only','settled','delisted')) = (run_id IS NOT NULL))
);
INSERT INTO trading_markets(market_id,reserve_quantity)
    SELECT id,reserve_quantity FROM markets;

CREATE TABLE market_events (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    market_id bigint NOT NULL REFERENCES trading_markets(market_id),
    actor_id bigint NOT NULL REFERENCES users(id),
    request_id text NOT NULL,
    kind text NOT NULL,
    reason text NOT NULL CHECK (reason <> ''),
    parameters jsonb NOT NULL,
    previous jsonb NOT NULL,
    result jsonb NOT NULL,
    created_at timestamptz NOT NULL,
    UNIQUE (actor_id,request_id)
);
CREATE INDEX market_event_history ON market_events(market_id,id DESC);

CREATE TABLE positions (
    market_id bigint NOT NULL REFERENCES trading_markets(market_id),
    player_id bigint NOT NULL REFERENCES users(id),
    quantity bigint NOT NULL CHECK (quantity >= 0),
    cost_minor bigint NOT NULL CHECK (cost_minor >= 0),
    PRIMARY KEY (market_id, player_id),
    CHECK (quantity > 0 OR cost_minor = 0)
);
CREATE INDEX player_positions ON positions(player_id,market_id) WHERE quantity > 0;

-- The snapshot contains the versioned before/after inputs, agreed terms
-- and applicable limits. An attempt can consume a quote only once.
CREATE TABLE trade_quotes (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    player_id bigint NOT NULL REFERENCES users(id),
    market_id bigint NOT NULL REFERENCES trading_markets(market_id),
    issued_at timestamptz NOT NULL,
    expires_at timestamptz NOT NULL CHECK (expires_at > issued_at),
    snapshot jsonb NOT NULL CHECK (jsonb_typeof(snapshot) = 'object'),
    consumed_by text,
    FOREIGN KEY (player_id,consumed_by) REFERENCES economy_requests(actor_id,request_id)
        DEFERRABLE INITIALLY DEFERRED
);

CREATE TABLE trade_receipts (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    operation_id bigint NOT NULL REFERENCES operations(id),
    quote_id uuid UNIQUE REFERENCES trade_quotes(id),
    market_id bigint NOT NULL REFERENCES trading_markets(market_id),
    player_id bigint NOT NULL REFERENCES users(id),
    side text NOT NULL CHECK (side IN ('buy','sell')),
    quantity bigint NOT NULL CHECK (quantity > 0),
    price_minor bigint NOT NULL CHECK (price_minor > 0),
    gross_minor bigint NOT NULL CHECK (gross_minor = price_minor::numeric * quantity),
    rate text NOT NULL,
    fee_minor bigint NOT NULL CHECK (fee_minor >= 0),
    net_minor bigint NOT NULL CHECK (net_minor >= 0),
    balance_minor bigint NOT NULL CHECK (balance_minor >= 0),
    position_quantity bigint NOT NULL CHECK (position_quantity >= 0),
    reserve_quantity bigint NOT NULL CHECK (reserve_quantity >= 0),
    cost_minor bigint NOT NULL DEFAULT 0 CHECK (cost_minor >= 0),
    realized_minor bigint NOT NULL DEFAULT 0,
    executed_at timestamptz NOT NULL,
    UNIQUE (operation_id, player_id),
    CHECK (net_minor = gross_minor + CASE WHEN side='buy' THEN fee_minor ELSE -fee_minor END)
);
CREATE INDEX player_trade_history ON trade_receipts(player_id,id DESC);
CREATE INDEX market_trade_history ON trade_receipts(market_id,id DESC);

CREATE TABLE delisting_runs (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    market_id bigint NOT NULL REFERENCES trading_markets(market_id),
    actor_id bigint NOT NULL REFERENCES users(id),
    reason text NOT NULL CHECK (reason <> ''),
    started_at timestamptz NOT NULL,
    deadline timestamptz NOT NULL CHECK (deadline > started_at),
    status text NOT NULL CHECK (status IN ('scheduled','pending_reserve','settled','cancelled')),
    calculation jsonb,
    deficit_minor bigint NOT NULL DEFAULT 0 CHECK (deficit_minor >= 0),
    operation_id bigint UNIQUE REFERENCES operations(id),
    settled_at timestamptz,
    UNIQUE (market_id,id),
    CHECK ((status='settled') = (settled_at IS NOT NULL))
);
CREATE UNIQUE INDEX one_active_run ON delisting_runs(market_id) WHERE status <> 'cancelled';
CREATE INDEX due_runs ON delisting_runs(deadline,id) WHERE status IN ('scheduled','pending_reserve');
ALTER TABLE trading_markets ADD FOREIGN KEY (market_id,run_id) REFERENCES delisting_runs(market_id,id);

-- A buyout has one price publication and one operation. Keep a holding
-- delta and an individual receipt for each participating player.
ALTER TABLE market_fills ADD COLUMN run_id bigint;
ALTER TABLE market_fills ADD FOREIGN KEY (market_id,run_id) REFERENCES delisting_runs(market_id,id);
CREATE UNIQUE INDEX one_buyout_fill ON market_fills(run_id,player_id) WHERE run_id IS NOT NULL;
CREATE TABLE delisting_payouts (
    run_id bigint NOT NULL REFERENCES delisting_runs(id),
    player_id bigint NOT NULL REFERENCES users(id),
    receipt_id bigint UNIQUE NOT NULL REFERENCES trade_receipts(id),
    PRIMARY KEY (run_id,player_id)
);

CREATE TRIGGER immutable_market_events BEFORE UPDATE OR DELETE OR TRUNCATE ON market_events
FOR EACH STATEMENT EXECUTE FUNCTION reject_ledger_edit();
CREATE TRIGGER immutable_trade_receipts BEFORE UPDATE OR DELETE OR TRUNCATE ON trade_receipts
FOR EACH STATEMENT EXECUTE FUNCTION reject_ledger_edit();
CREATE TRIGGER immutable_delisting_payouts BEFORE UPDATE OR DELETE OR TRUNCATE ON delisting_payouts
FOR EACH STATEMENT EXECUTE FUNCTION reject_ledger_edit();
