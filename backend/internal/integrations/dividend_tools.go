package integrations

import (
	"context"
	"encoding/json"
	"slices"
	"strconv"
	"strings"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/jackc/pgx/v5"
)

const SetBotDividendSettings = "set_bot_dividend_settings"

// Only the admin input includes a target. A bot always acts as itself.
type DividendSettingsAction struct {
	Command
	ExpectedDefaultRevision int64             `json:"expectedDefaultRevision,string" jsonschema:"defaultRevision from get_bot_dividend_settings"`
	ExpectedDividendDay     string            `json:"expectedDividendDay" jsonschema:"effectiveDay from get_bot_dividend_settings in UTC"`
	Reason                  string            `json:"reason"`
	Values                  map[string]string `json:"values,omitempty" jsonschema:"Overrides for dividendEnabled (true or false) and percentage strings dividendBaseRate, dividendMaxBonusRate and dividendCostShareRate"`
	Clear                   []string          `json:"clear,omitempty" jsonschema:"Override keys to reset to platform defaults"`
}

type AdminDividendSettingsAction struct {
	DividendSettingsAction
	BotID int64 `json:"botId,string"`
}

type dividendTerms struct {
	AdminDividendSettingsAction
	Username    string            `json:"username"`
	Before      map[string]string `json:"before"`
	ResetValues map[string]string `json:"resetValues"`
}

func (in DividendSettingsAction) change() economy.BotDividendChange {
	return economy.BotDividendChange{
		RequestID: in.RequestID, Revision: &in.ExpectedRevision, ExpectedDefaultRevision: &in.ExpectedDefaultRevision,
		ExpectedDividendDay: in.ExpectedDividendDay, Reason: strings.TrimSpace(in.Reason), Values: in.Values, Clear: in.Clear,
	}
}

func (c *AdminTools) DividendSettings(ctx context.Context, a AgentAccess, botID int64) (economy.BotDividendSettings, error) {
	if a.Audience != "admin" || !adminAllowed(a.Principal, SetBotDividendSettings) {
		return economy.BotDividendSettings{}, identity.ErrForbidden
	}
	return c.Wallet.BotDividendSettings(ctx, a.Principal, botID)
}

func (c *AdminTools) RequestDividendSettings(ctx context.Context, a AgentAccess, in AdminDividendSettingsAction) (AgentAction, error) {
	in.Reason = strings.TrimSpace(in.Reason)
	return c.propose(ctx, a, AdminCommand{Command: in.Command, Reason: in.Reason}, IntentInput{
		Kind: SetBotDividendSettings, Target: strconv.FormatInt(in.BotID, 10), Terms: in,
		preview: func(ctx context.Context, tx pgx.Tx) (any, error) {
			v, err := c.Wallet.PreviewBotDividendsTx(ctx, tx, a.Principal, in.BotID, in.change())
			if err != nil {
				return nil, err
			}
			return dividendTerms{AdminDividendSettingsAction: in, Username: v.Username, Before: v.Values, ResetValues: v.ResetValues}, nil
		},
	})
}

func (a AgentAccess) dividendBot() (economy.DividendBot, error) {
	if a.Audience != "bot" || a.BotID <= 0 || !slices.Contains(a.Scopes, "dividends") {
		return economy.DividendBot{}, identity.ErrForbidden
	}
	return economy.DividendBot{ID: a.BotID, CheckTx: func(ctx context.Context, tx pgx.Tx) error {
		return a.CheckTx(ctx, tx, "dividends")
	}}, nil
}

func (c *BotTools) DividendSettings(ctx context.Context, a AgentAccess) (economy.BotDividendSettings, error) {
	bot, err := a.dividendBot()
	if err != nil {
		return economy.BotDividendSettings{}, err
	}
	return c.services.Wallet.OwnBotDividendSettings(ctx, bot)
}

func (c *BotTools) ChangeDividendSettings(ctx context.Context, a AgentAccess, in DividendSettingsAction) (economy.Result, error) {
	bot, err := a.dividendBot()
	if err != nil {
		return economy.Result{}, err
	}
	change := in.change()
	change.Confirmed = true
	return c.services.Wallet.ChangeOwnBotDividends(ctx, bot, change)
}

// Financial commands and settings share a bot's request namespace.
// Keep the settings receipt behind the same permission as the original call.
func (c *BotTools) dividendRequest(ctx context.Context, a AgentAccess, key string) (economy.Result, error) {
	bot, err := a.dividendBot()
	if err != nil {
		return economy.Result{}, err
	}
	tx, err := c.db.Begin(ctx)
	if err != nil {
		return economy.Result{}, err
	}
	defer tx.Rollback(ctx)
	if err := bot.CheckTx(ctx, tx); err != nil {
		return economy.Result{}, err
	}
	raw, _, err := (economy.Actor{BotID: bot.ID}).Request(ctx, tx, key)
	if err != nil {
		return economy.Result{}, err
	}
	var r economy.Result
	if err := json.Unmarshal(raw, &r); err != nil {
		return economy.Result{}, err
	}
	if r.Kind != "settings" || r.BotID != bot.ID {
		return economy.Result{}, economy.ErrMissing
	}
	return r, nil
}
