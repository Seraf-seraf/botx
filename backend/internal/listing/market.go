package listing

import (
	"context"
	"errors"
	"regexp"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"github.com/jackc/pgx/v5"
)

const maxTickerBytes = 16

var tickerPattern = regexp.MustCompile(`^[a-zA-Z][a-zA-Z0-9]*$`)

// TradingState belongs to the current read model, never to an issue event.
type TradingState struct {
	Status            string         `json:"status"`
	ReserveQuantity   int64          `json:"reserveQuantity,string"`
	OpeningPriceMinor economy.Amount `json:"openingPriceMinor,string,omitempty"`
}

// Market describes the initial share reserve before trading opens.
// The base capitalization is calculated from P_base and the issue size.
type Market struct {
	ID                      int64          `json:"id,string"`
	Status                  string         `json:"status"`
	Ticker                  string         `json:"ticker"`
	BasePriceMinor          economy.Amount `json:"basePriceMinor,string"`
	IssuedQuantity          int64          `json:"issuedQuantity,string"`
	ReserveQuantity         int64          `json:"reserveQuantity,string"`
	BaseCapitalizationMinor economy.Amount `json:"baseCapitalizationMinor,string"`
}

// PreviewMarket validates the proposed issue before asking for approval.
// Ownership, application state and uniqueness are checked by Decide.
func (d ModerationDecision) PreviewMarket() (Market, string) {
	return d.normalized().market()
}

func (d ModerationDecision) market() (Market, string) {
	if len(d.Ticker) > maxTickerBytes || !tickerPattern.MatchString(d.Ticker) {
		return Market{}, "invalid_ticker"
	}
	if d.BasePriceMinor <= 0 || d.IssuedQuantity <= 0 {
		return Market{}, "invalid_market"
	}
	capitalization, err := d.BasePriceMinor.Mul(d.IssuedQuantity)
	if err != nil {
		return Market{}, "overflow"
	}
	return Market{
		Ticker: d.Ticker, BasePriceMinor: d.BasePriceMinor, IssuedQuantity: d.IssuedQuantity,
		ReserveQuantity: d.IssuedQuantity, BaseCapitalizationMinor: capitalization,
	}, ""
}

func approve(ctx context.Context, tx pgx.Tx, a *Application, d ModerationDecision) (change, error) {
	m, code := d.market()
	if code != "" {
		return reject(code), nil
	}
	if code, err := checkBotIdentity(ctx, tx, a.TelegramBotID); err != nil || code != "" {
		return reject(code), err
	}
	err := tx.QueryRow(ctx, `INSERT INTO markets(application_id,bot_id,ticker,base_price_minor,issued_quantity,reserve_quantity)
 VALUES ($1,$2,$3,$4,$5,$5) ON CONFLICT DO NOTHING RETURNING id,status`,
		a.ID, a.BotID, m.Ticker, m.BasePriceMinor, m.IssuedQuantity).Scan(&m.ID, &m.Status)
	if errors.Is(err, pgx.ErrNoRows) {
		return reject("duplicate"), nil
	}
	if err != nil {
		return change{}, err
	}
	// Keep the initial issue immutable. Trading updates only its live reserve.
	_, err = tx.Exec(ctx, "INSERT INTO trading_markets(market_id,reserve_quantity) VALUES ($1,$2)", m.ID, m.ReserveQuantity)
	if err != nil {
		return change{}, err
	}
	a.Status = "approved"
	a.Market = &m
	params := EventParameters{BotID: a.BotID, TelegramBotID: a.TelegramBotID, Market: &m}
	return change{kind: "approved", parameters: params}, nil
}
