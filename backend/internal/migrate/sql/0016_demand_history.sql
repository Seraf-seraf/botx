-- Historical demand ranges are immutable. Lookup of an earlier holding
-- needs only the nearest upper bound, never a replay of every fill.
CREATE UNIQUE INDEX market_demand_history ON quote_history (
    market_id, ((before_input->'Peak'->>'To')::bigint)
) WHERE event_kind = 'fill'
    AND (quote->>'Q')::bigint > (before_input->'Peak'->>'To')::bigint;
