-- Keep a bot's settings changes separate from actions taken by its owner.
ALTER TABLE admin_audit
    ALTER COLUMN actor_id DROP NOT NULL,
    ADD COLUMN actor_bot_id bigint REFERENCES bots(id),
    ADD UNIQUE (actor_bot_id, request_id),
    ADD CHECK (num_nonnulls(actor_id, actor_bot_id) = 1),
    ADD CHECK (actor_bot_id IS NULL OR (
        kind = 'settings'
        AND parameters->>'botId' IS NOT DISTINCT FROM actor_bot_id::text
        AND result->>'botId' IS NOT DISTINCT FROM actor_bot_id::text
    ));
