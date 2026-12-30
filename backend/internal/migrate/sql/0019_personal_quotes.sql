ALTER TABLE trade_quotes
    ADD COLUMN state text NOT NULL DEFAULT 'active',
    ADD CONSTRAINT trade_quotes_state_check
        CHECK (state IN ('active','released','executed','canceled','rejected')),
    ADD COLUMN connection_id bigint,
    ADD CONSTRAINT trade_quotes_connection_owner_fk
        FOREIGN KEY (connection_id,player_id) REFERENCES connections(id,owner_user_id);

-- Old quotes never held funds or shares. Only a quote with a receipt has
-- already executed; all other old quote handles must be terminal.
UPDATE trade_quotes q
SET state = CASE WHEN EXISTS (
    SELECT 1 FROM trade_receipts r WHERE r.quote_id = q.id
) THEN 'executed' ELSE 'rejected' END;

UPDATE agent_intents
SET status = 'expired', revision = revision + 1, decided_at = clock_timestamp()
WHERE status = 'pending' AND kind IN ('buy_shares','sell_shares');

ALTER TABLE trade_quotes
    ADD CONSTRAINT trade_quotes_active_snapshot_check CHECK (
        state <> 'active' OR COALESCE(
            jsonb_typeof(snapshot -> 'side') = 'string'
            AND snapshot ->> 'side' IN ('buy','sell')
            AND jsonb_typeof(snapshot -> 'quantity') = 'string'
            AND (snapshot ->> 'quantity') ~ '^[1-9][0-9]*$'
            AND jsonb_typeof(snapshot -> 'netMinor') = 'string'
            AND (snapshot ->> 'netMinor') ~ '^[0-9]+$'
            AND (
                (snapshot ->> 'side') <> 'buy'
                OR (snapshot ->> 'netMinor') ~ '^[1-9][0-9]*$'
            ),
            false
        )
    );

ALTER TABLE trade_receipts
    ADD COLUMN execution_mode text,
    ADD CONSTRAINT trade_receipts_execution_mode_check
        CHECK (execution_mode IS NULL OR execution_mode IN ('fixed','market'));

CREATE UNIQUE INDEX trade_quotes_one_active_player_market
    ON trade_quotes(player_id,market_id) WHERE state = 'active';
CREATE INDEX trade_quotes_active_market
    ON trade_quotes(market_id) WHERE state = 'active';
CREATE INDEX trade_quotes_active_connection
    ON trade_quotes(connection_id) WHERE state = 'active';
CREATE INDEX trade_quotes_active_expiry
    ON trade_quotes(expires_at) WHERE state = 'active';

CREATE FUNCTION trade_buy_hold(p_player bigint, p_at timestamptz)
RETURNS bigint
LANGUAGE sql
STABLE
STRICT
AS $$
    SELECT COALESCE(SUM((q.snapshot ->> 'netMinor')::numeric), 0)::bigint
    FROM trade_quotes q
    WHERE q.player_id = p_player
      AND q.state = 'active'
      AND q.expires_at > p_at
      AND q.snapshot ->> 'side' = 'buy'
$$;
