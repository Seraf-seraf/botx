package listing

import (
	"context"
	"regexp"
	"strconv"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"github.com/jackc/pgx/v5"
)

// Market describes the initial share issue and its base valuation while the market awaits opening.
type Market struct {
	ID                      int64          `json:"id,string"`
	BotID                   int64          `json:"botId,string"`
	Ticker                  string         `json:"ticker"`
	Status                  string         `json:"status"`
	BasePriceMinor          economy.Amount `json:"basePriceMinor,string"`
	IssuedQuantity          int64          `json:"issuedQuantity,string"`
	ReserveQuantity         int64          `json:"reserveQuantity,string"`
	BaseCapitalizationMinor economy.Amount `json:"baseCapitalizationMinor,string"`
}

var tickerPattern = regexp.MustCompile(`^[A-Za-z][A-Za-z0-9]{0,15}$`)

// Read minor units directly: ParseAmount expects major BC units.
func issueAmounts(priceText, quantityText string) (economy.Amount, int64, bool) {
	price, err := strconv.ParseInt(priceText, 10, 64)
	if err != nil || price <= 0 {
		return 0, 0, false
	}
	quantity, err := strconv.ParseInt(quantityText, 10, 64)
	if err != nil || quantity <= 0 {
		return 0, 0, false
	}
	_, err = economy.Amount(price).Mul(quantity)
	return economy.Amount(price), quantity, err == nil
}

func issueReserve(ctx context.Context, tx pgx.Tx, a *Application, decision ModerationDecision) (string, error) {
	price, quantity, ok := issueAmounts(decision.BasePriceMinor, decision.IssuedQuantity)
	if !ok || !tickerPattern.MatchString(decision.Ticker) {
		return "invalid_market", nil
	}
	// Unique keys on application, canonical bot and ticker arbitrate competing approvals.
	// A conflict leaves the transaction usable to record the durable refusal.
	tag, err := tx.Exec(ctx, `INSERT INTO markets(application_id,bot_id,ticker,base_price_minor,issued_quantity,reserve_quantity)
		VALUES ($1,$2,$3,$4,$5,$5) ON CONFLICT DO NOTHING`, a.ID, a.BotID, decision.Ticker, price, quantity)
	if err != nil {
		return "", err
	}
	if tag.RowsAffected() == 0 {
		return "duplicate", nil
	}
	return "", nil
}
