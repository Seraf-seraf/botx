ALTER TABLE publication_revisions
    ADD COLUMN bot_connection_id bigint REFERENCES connections(id);
