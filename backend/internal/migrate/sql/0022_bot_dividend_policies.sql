-- Each row is a complete snapshot of the bot's overrides. NULL inherits
-- that day's global setting, including later changes to the global policy.
CREATE TABLE bot_dividend_policies (
    bot_id bigint NOT NULL REFERENCES bots(id),
    effective_day date NOT NULL,
    revision bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
    enabled boolean,
    base_rate numeric CHECK (base_rate BETWEEN 0 AND 100),
    max_bonus_rate numeric CHECK (max_bonus_rate BETWEEN 0 AND 100),
    cost_share_rate numeric CHECK (cost_share_rate BETWEEN 0 AND 100),
    PRIMARY KEY (bot_id,effective_day)
);

-- A bot can enable accrual before the first global policy is scheduled.
-- Save the resolved rates, including built-in defaults, at settlement.
-- Earlier days already reference complete global policies.
ALTER TABLE dividend_market_days
    ALTER COLUMN policy_revision DROP NOT NULL,
    ADD COLUMN bot_policy_revision bigint REFERENCES bot_dividend_policies(revision),
    ADD COLUMN base_rate numeric CHECK (base_rate BETWEEN 0 AND 100),
    ADD COLUMN max_bonus_rate numeric CHECK (max_bonus_rate BETWEEN 0 AND 100),
    ADD COLUMN cost_share_rate numeric CHECK (cost_share_rate BETWEEN 0 AND 100),
    ADD CHECK (policy_revision IS NOT NULL OR bot_policy_revision IS NOT NULL),
    ADD CHECK (num_nonnulls(base_rate,max_bonus_rate,cost_share_rate)=3 OR
        (bot_policy_revision IS NULL AND num_nonnulls(base_rate,max_bonus_rate,cost_share_rate)=0));
