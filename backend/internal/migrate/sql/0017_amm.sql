-- Older receipts carry an executable unit price. AMM orders carry the
-- rounded average of the whole fill, including any allocated buyout share.
ALTER TABLE trade_receipts
    DROP CONSTRAINT trade_receipts_check,
    ADD COLUMN price_basis text NOT NULL DEFAULT 'unit',
    ADD CONSTRAINT trade_receipts_price_check CHECK (
        gross_minor > 0 AND (
            (price_basis = 'unit' AND gross_minor = price_minor::numeric * quantity)
            OR (price_basis = 'average'
                AND (2 * price_minor::numeric - 1) * quantity <= 2 * gross_minor::numeric
                AND 2 * gross_minor::numeric < (2 * price_minor::numeric + 1) * quantity)
        )
    );

DROP INDEX market_demand_history;

-- The exchange previously had no system-wallet locks. Reclassify existing
-- cash only after reconciling the position ledger with the executed fills.
LOCK TABLE trading_markets, positions, market_fills, market_price_state, wallets, operations
    IN SHARE ROW EXCLUSIVE MODE;
DO $$
DECLARE
    required_minor numeric;
BEGIN
    IF (SELECT sum(available_minor::numeric + locked_minor) FROM wallets)
        IS DISTINCT FROM (SELECT coalesce(sum(amount_minor), 0) FROM operations
            WHERE kind IN ('reserve','issuance') AND status = 'confirmed') THEN
        RAISE EXCEPTION 'inconsistent BC supply';
    END IF;

    IF EXISTS (
        SELECT 1 FROM positions p FULL JOIN (
            SELECT market_id, player_id, sum(quantity_delta) AS held
            FROM market_fills GROUP BY market_id, player_id
        ) f USING (market_id, player_id)
        WHERE coalesce(p.quantity, 0) <> coalesce(f.held, 0)
    ) OR EXISTS (
        SELECT 1 FROM trading_markets t JOIN markets m ON m.id = t.market_id
        LEFT JOIN market_price_state s USING (market_id)
        WHERE t.reserve_quantity + (SELECT coalesce(sum(quantity), 0) FROM positions
            WHERE market_id = t.market_id) <> m.issued_quantity
            OR (t.reserve_quantity <> m.issued_quantity
                AND (s.market_id IS NULL OR t.status NOT IN ('listed','suspended','sell_only')))
    ) THEN
        RAISE EXCEPTION 'inconsistent AMM holdings';
    END IF;

    -- ceil(B * 2I * Q / (2I - Q)) for each market. div on integers keeps
    -- the rounding exact even when the quotient almost equals an integer.
    SELECT coalesce(sum(div(base_price_minor * depth * held + depth - held - 1, depth - held)), 0)
    INTO required_minor
    FROM (
        SELECT m.base_price_minor, 2 * m.issued_quantity::numeric AS depth,
            m.issued_quantity - t.reserve_quantity AS held
        FROM markets m JOIN trading_markets t ON m.id = t.market_id
        WHERE t.reserve_quantity < m.issued_quantity
    ) AS outstanding;

    UPDATE wallets SET available_minor = available_minor - required_minor,
        locked_minor = required_minor, revision = revision + (required_minor > 0)::int
    WHERE kind = 'system' AND locked_minor = 0 AND available_minor >= required_minor;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'system reserve unavailable for AMM';
    END IF;
END $$;

-- Change the original pair of default rates once. Keep custom tariffs and
-- other settings. A new database starts at policy revision one.
ALTER TABLE economy_settings ALTER COLUMN values_json
    SET DEFAULT '{"startMinor":"5000000","buyRate":"5","sellRate":"5"}';
UPDATE economy_settings
SET values_json = values_json || '{"buyRate":"5","sellRate":"5"}'::jsonb,
    revision = revision + CASE WHEN revision = 1 AND NOT EXISTS (SELECT FROM operations) THEN 0 ELSE 1 END
WHERE values_json @> '{"buyRate":"10","sellRate":"10"}'::jsonb;
