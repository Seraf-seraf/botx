//go:build integration

package dividends

import (
	"math/big"
	"testing"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/Seraf-seraf/botx/backend/internal/payments"
)

func TestDividendViews(t *testing.T) {
	f := newFixture(t)
	ctx := t.Context()
	owner, other := actor(2), actor(3)
	if _, err := f.Admin(ctx, owner, ""); err != identity.ErrForbidden {
		t.Fatal(err)
	}
	empty, err := f.Market(ctx, owner, 1)
	check(t, err)
	if empty.Latest != nil || empty.Enabled {
		t.Fatal(empty)
	}
	f.trade(t, 2, "buy", 10)
	f.settings(t, map[string]string{"dividendEnabled": "true"})
	f.at = f.at.Add(dayLength)
	f.trade(t, 2, "sell", 10)
	f.at = f.at.Add(12 * time.Hour)
	// A bot without a wallet has no available funds, even with a full reserve.
	check(t, f.RunDue(ctx))
	mine, err := f.Mine(ctx, owner, "")
	check(t, err)
	if len(mine.Items) != 1 || mine.Paid != "0" || mine.Pending != "1662" || mine.Items[0].OperationID != 0 || mine.Items[0].Status != "pending_reserve" {
		t.Fatal(mine)
	}
	admin, err := f.Admin(ctx, actor(1), "")
	check(t, err)
	if len(admin.Items) != 1 || *admin.Items[0].Deficit != 1662 || !admin.Current.Enabled {
		t.Fatal(admin)
	}
	view, err := f.Market(ctx, owner, 1)
	check(t, err)
	if view.Latest == nil || view.Latest.Rate != "3" || view.Latest.Deficit != nil || view.Latest.Average != "55400" {
		t.Fatal(view)
	}
	f.fundBot(t, 1, 1662, "top-up")
	check(t, f.RunDue(ctx))
	mine, err = f.Mine(ctx, owner, "")
	check(t, err)
	if mine.Pending != "0" || mine.Paid != "1662" || mine.Items[0].OperationID == 0 {
		t.Fatal(mine)
	}
	if _, err = f.Mine(ctx, other, "2026-01-02:1"); err != economy.ErrInvalid {
		t.Fatal(err)
	}
	history := payments.NewService(f.db, f.now)
	page, err := history.History(ctx, owner, payments.HistoryFilter{Kind: "dividend"})
	check(t, err)
	if len(page.Items) != 1 || page.Items[0].OperationID != mine.Items[0].OperationID {
		t.Fatal(page)
	}
	id := mine.Items[0].OperationID
	entry, err := history.Receipt(ctx, owner, 0, id)
	check(t, err)
	if entry.Dividend == nil || entry.Dividend.Day != "2026-01-02" || entry.Dividend.Base != 554 || entry.Dividend.Bonus != 1108 || entry.Amount != 1662 {
		t.Fatal(entry)
	}
	if _, err = history.Receipt(ctx, other, 0, id); err != economy.ErrMissing {
		t.Fatal(err)
	}
	bot := payments.BotPrincipal{ID: 1, Scopes: []string{"history"}}
	debit, err := history.BotReceipt(ctx, bot, id)
	check(t, err)
	if debit.Dividend == nil || *debit.Dividend != *entry.Dividend || debit.Amount != -1662 || debit.Transfer != nil {
		t.Fatal(debit)
	}
	_, err = f.db.Exec(ctx, `INSERT INTO bots(telegram_id,owner_user_id,username) VALUES(51,3,'other_bot');
 INSERT INTO wallets(kind,owner_id) VALUES('bot',2)`)
	check(t, err)
	bot.ID = 2
	if _, err = history.BotReceipt(ctx, bot, id); err != economy.ErrMissing {
		t.Fatal(err)
	}
}

func TestDividendCursor(t *testing.T) {
	f := newFixture(t)
	f.trade(t, 2, "buy", 1)
	f.settings(t, map[string]string{"dividendEnabled": "true"})
	f.at = f.at.Add((pageSize + 2) * dayLength)
	check(t, f.RunDue(t.Context()))
	first, err := f.Mine(t.Context(), actor(2), "")
	check(t, err)
	second, err := f.Mine(t.Context(), actor(2), first.NextCursor)
	check(t, err)
	if len(first.Items) != pageSize || len(second.Items) != 1 || first.Paid != second.Paid || second.Items[0].Date != "2026-01-02" || second.NextCursor != "" {
		t.Fatal(first, second)
	}
}

func TestNominalRates(t *testing.T) {
	f := newFixture(t)
	f.trade(t, 2, "buy", 10)
	f.settings(t, map[string]string{"dividendEnabled": "true", "dividendBaseRate": "0.999999999"})
	f.at = f.at.Add(dayLength)
	f.settings(t, map[string]string{"dividendBaseRate": "0.000000001"})
	f.at = f.at.Add(36 * time.Hour)
	check(t, f.RunDue(t.Context()))
	report, err := f.Admin(t.Context(), actor(1), "")
	check(t, err)
	if len(report.Items) != 2 || report.Items[0].Rate != "0.000000001" || report.Items[1].Rate != "0.999999999" || report.Items[1].Base != 1107 {
		t.Fatal(report)
	}
	if rateString(big.NewRat(1, 3)) != "0.333333333333" || rateString(big.NewRat(1, 30000000000000)) == "0" || rateString(big.NewRat(10, 1)) != "10" {
		t.Fatal("unexpected nominal rate")
	}
}
