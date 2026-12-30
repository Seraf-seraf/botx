//go:build integration

package trading

import (
	"fmt"
	"testing"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"github.com/Seraf-seraf/botx/backend/internal/pricing"
)

// Compare two live markets at the same instant, including decay since the
// last publication. Projection uses the same locked path as a fresh order.
func demandAt(t *testing.T, s *Service, market int64) pricing.Projection {
	t.Helper()
	tx, err := s.db.Begin(t.Context())
	must(t, err)
	pair, err := s.prices.Project(t.Context(), tx, pricing.Order{MarketID: market, PlayerID: 2, QuantityDelta: 1})
	must(t, tx.Rollback(t.Context()))
	must(t, err)
	return pair.Before
}

func TestClosedVolumeAgainstIdleMarket(t *testing.T) {
	ctx := t.Context()
	s, set := fixture(t)
	_, err := s.db.Exec(ctx, "INSERT INTO users(telegram_id,created_at) VALUES (40,now())")
	must(t, err)
	settings(t, s, map[string]string{"tradeEnabled": "true", "startMinor": "300000"})
	fund(t, s, 1000000)
	ledger := economy.NewService(s.db)
	for id := int64(2); id <= 4; id++ {
		g, err := ledger.EnsureInitialGrant(ctx, player(id), "start")
		must(t, err)
		if g.Status != "confirmed" {
			t.Fatal(g)
		}
	}
	const shares = 50
	control := approve(t, s, 1, "QST", 1000, 5000)
	market := approve(t, s, 2, "BOT", 1000, 5000)
	start := s.now()
	for _, id := range []int64{control, market} {
		key := fmt.Sprintf("open-%d", id)
		open(t, s, id, key)
		for _, user := range []int64{2, 3} {
			trade(t, s, player(user), key, Order{id, "buy", shares})
		}
	}
	fills := 4
	var costs [5]economy.Amount
	execute := func(at time.Duration, user, quantity int64) {
		t.Helper()
		set(start.Add(at))
		side := "buy"
		if quantity < 0 {
			side, quantity = "sell", -quantity
		}
		r := trade(t, s, player(user), fmt.Sprintf("trade-%d", fills), Order{market, side, quantity})
		if side == "buy" {
			costs[user] += r.NetMinor
		} else {
			costs[user] -= r.NetMinor
		}
		fills++
	}
	compare := func(stage string, sameHolders bool) {
		t.Helper()
		s = NewService(s.db, s.now)
		a, b := demandAt(t, s, control), demandAt(t, s, market)
		if a.Q != b.Q || a.K.Cmp(b.K) != 0 || a.S.Cmp(b.S) != 0 || a.D.Cmp(b.D) != 0 || a.L.Cmp(b.L) != 0 ||
			(a.N == b.N) != sameHolders || a.H.Cmp(b.H) != 0 || a.ComparePrice(b) != 0 || a.PriceMinor != b.PriceMinor {
			t.Errorf("%s: control and traded D %s/%s L %s/%s price %d/%d", stage,
				a.D.FloatString(10), b.D.FloatString(10), a.L, b.L, a.PriceMinor, b.PriceMinor)
		}
		t.Logf("%s: Q=%d N=%d U24h=%d D=%s L=%s price=%d", stage, b.Q, b.N, b.U24h, b.D.FloatString(10), b.L, b.PriceMinor)
	}
	before := demandAt(t, s, control)
	execute(time.Minute, 2, 10)
	if p := demandAt(t, s, market); p.D.Cmp(before.D) <= 0 || p.L.Cmp(before.L) <= 0 {
		t.Error("additional outstanding shares must affect demand and liquidity")
	}
	execute(2*time.Minute, 2, -10)
	compare("adjacent minutes", true)
	execute(3*time.Minute, 4, 10)
	execute(3*time.Minute+time.Second, 4, -10)
	compare("new participant exits", true)
	execute(4*time.Minute, 2, -10)
	execute(5*time.Minute, 2, 10)
	compare("sale then repurchase across decay", true)
	execute(6*time.Minute, 3, 5)
	execute(7*time.Minute, 4, 5)
	execute(8*time.Minute, 2, -10)
	compare("redistribution", false)
	execute(9*time.Minute, 3, -5)
	execute(10*time.Minute, 4, -5)
	execute(11*time.Minute, 2, 10)
	compare("interleaved reversal", true)
	execute(12*time.Minute, 2, -shares)
	execute(13*time.Minute, 3, -shares)
	if p := demandAt(t, s, market); p.Q != 0 || p.S.Sign() != 0 || p.L.RatString() != "1" {
		t.Error("closed market retained demand or liquidity", p.Q, p.S, p.L)
	}
	execute(24*time.Hour, 3, shares)
	execute(24*time.Hour+time.Minute, 2, shares)
	compare("return after activity expiry", true)
	m, err := s.prices.Current(ctx, market)
	must(t, err)
	// Both pairs of opening purchases and the fill exactly 24h ago are outside the cut.
	if m.Quote.U24h != 3 || !m.Quote.ActivityTrusted || m.Quote.T24h != int64(fills-5) {
		t.Fatal("lost activity", m.Quote)
	}
	summary, err := ledger.GetEconomy(ctx, admin())
	must(t, err)
	total := summary.Reserve
	for user := int64(2); user <= 4; user++ {
		pf, err := s.Portfolio(ctx, player(user), 0)
		must(t, err)
		if costs[user] <= 0 || user == 4 && len(pf.Items) != 0 || user != 4 && len(pf.Items) != 2 {
			t.Fatal(user, costs, pf)
		}
		for _, item := range pf.Items {
			if item.Quantity != shares {
				t.Fatal(user, item)
			}
		}
		total += pf.AvailableMinor
	}
	if total != summary.Supply {
		t.Fatal(total, summary)
	}
	checkTrades(t, s, fills)
}
