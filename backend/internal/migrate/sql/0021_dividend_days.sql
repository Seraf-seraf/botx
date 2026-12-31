CREATE TABLE dividend_policies (
    effective_day date PRIMARY KEY,
    revision bigint NOT NULL UNIQUE,
    enabled boolean NOT NULL,
    base_rate numeric NOT NULL CHECK (base_rate BETWEEN 0 AND 100),
    max_bonus_rate numeric NOT NULL CHECK (max_bonus_rate BETWEEN 0 AND 100),
    cost_share_rate numeric NOT NULL CHECK (cost_share_rate BETWEEN 0 AND 100)
);

-- Weights are denominated in minor BC * microseconds, with the same exact
-- denominator (one UTC day) for every participant and both pools.
CREATE TABLE dividend_market_days (
    market_id bigint NOT NULL REFERENCES markets(id),
    day date NOT NULL,
    policy_revision bigint NOT NULL REFERENCES dividend_policies(revision),
    price_revision bigint NOT NULL,
    weight numeric NOT NULL CHECK (weight>=0),
    costs_minor numeric NOT NULL CHECK (costs_minor>=0),
    base_minor bigint NOT NULL CHECK (base_minor>=0),
    bonus_minor bigint NOT NULL CHECK (bonus_minor>=0),
    status text NOT NULL CHECK (status IN ('calculated','no_payout','pending_reserve','paid')),
    deficit_minor bigint NOT NULL DEFAULT 0 CHECK (deficit_minor>=0),
    calculated_at timestamptz NOT NULL,
    paid_at timestamptz,
    PRIMARY KEY (market_id,day),
    FOREIGN KEY (market_id,price_revision) REFERENCES dividend_quote_times(market_id,revision),
    CHECK ((status='paid')=(paid_at IS NOT NULL)),
    CHECK ((status='pending_reserve')=(deficit_minor>0)),
    CHECK ((status='no_payout')=(base_minor+bonus_minor=0))
);
CREATE INDEX dividend_days_order ON dividend_market_days(day,market_id);
CREATE INDEX dividend_payment_queue ON dividend_market_days(day,market_id)
    WHERE status IN ('calculated','pending_reserve');

CREATE TABLE dividend_entitlements (
    market_id bigint NOT NULL,
    day date NOT NULL,
    player_id bigint NOT NULL REFERENCES users(id),
    weight numeric NOT NULL CHECK (weight>0),
    base_minor bigint NOT NULL CHECK (base_minor>=0),
    bonus_minor bigint NOT NULL CHECK (bonus_minor>=0),
    operation_id bigint UNIQUE REFERENCES operations(id),
    PRIMARY KEY (market_id,day,player_id),
    FOREIGN KEY (market_id,day) REFERENCES dividend_market_days(market_id,day)
);
CREATE INDEX dividend_player_history ON dividend_entitlements(player_id,day,market_id);
