ALTER TABLE transfer_permissions
    ADD COLUMN paused boolean NOT NULL DEFAULT false;
