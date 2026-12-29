-- A refund is a new, immutable operation. Its source is always a transfer
-- receipt, never a request ID supplied by another participant.
ALTER TABLE operations
    DROP CONSTRAINT operations_check,
    ADD COLUMN original_operation_id bigint REFERENCES transfer_receipts(operation_id),
    ADD CONSTRAINT operations_actor_check CHECK (
        (actor_id IS NOT NULL AND actor_bot_id IS NULL AND initiator <> 'bot') OR
        (actor_id IS NULL AND actor_bot_id IS NOT NULL AND initiator = 'bot'
            AND kind IN ('transfer','payment','reward','refund'))
    ),
    ADD CONSTRAINT operations_refund_check CHECK (
        (kind <> 'refund' AND original_operation_id IS NULL) OR
        (kind = 'refund' AND original_operation_id IS NOT NULL
            AND actor_bot_id IS NOT NULL AND status = 'confirmed')
    );

CREATE UNIQUE INDEX one_refund_per_receipt ON operations(original_operation_id)
    WHERE original_operation_id IS NOT NULL;
