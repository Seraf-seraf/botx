-- Earlier snapshots belong to 15-minute slots. Keep their timestamps and IDs.
-- The original checks still enforce the lower bound for each timestamp.
ALTER TABLE crypto_snapshots
    DROP CONSTRAINT crypto_snapshots_slot_check,
    ADD CONSTRAINT crypto_snapshots_slot_check CHECK (
        slot = date_bin('30 seconds', slot, timestamptz '2000-01-01 00:00:00+00')
    ),
    ADD CONSTRAINT crypto_snapshots_half_minute_check CHECK (
        greatest(published_at, btc_at, gram_at) < slot + interval '30 seconds'
    ) NOT VALID;
