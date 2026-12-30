//go:build integration

package trading

import (
	"fmt"
	"testing"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"github.com/Seraf-seraf/botx/backend/internal/pricing"
)

// Compare both markets with the same clock through the normal order projection.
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
		if a.Q != b.Q || a.K.Cmp(b.K) != 0 || (a.N == b.N) != sameHolders ||
			a.ComparePrice(b) != 0 || a.PriceMinor != b.PriceMinor {
			t.Errorf("%s: control %+v, traded %+v", stage, a, b)
		}
		t.Logf("%s: Q=%d N=%d U24h=%d price=%d", stage, b.Q, b.N, b.U24h, b.PriceMinor)
	}
	before := demandAt(t, s, control)
	execute(time.Minute, 2, 10)
	if p := demandAt(t, s, market); p.ComparePrice(before) <= 0 {
		t.Error("additional outstanding shares must raise the market price")
	}
	execute(2*time.Minute, 2, -10)
	compare("adjacent minutes", true)
	execute(3*time.Minute, 4, 10)
	execute(3*time.Minute+time.Second, 4, -10)
	compare("new participant exits", true)
	execute(4*time.Minute, 2, -10)
	execute(5*time.Minute, 2, 10)
	compare("sale then repurchase across a minute boundary", true)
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
	if p := demandAt(t, s, market); p.Q != 0 || p.PriceMinor != p.BasePriceMinor {
		t.Error("market did not return to its opening price", p.Q, p.PriceMinor)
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
	total := summary.Reserve + summary.Locked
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

// Both buyers can afford the entire issue, but the system starts with no
// uncommitted BC. Even the most favorable pair of rates for a round trip
// must leave every share redeemable without issuing more BC.
func TestFullIssueWithNoFreeReserve(t *testing.T) {
	const (
		issue      = 5000
		grossMinor = 150_000_000
		grantMinor = 157_500_000
	)
	for _, tc := range []struct {
		rate string
		fee  economy.Amount
	}{{"0", 0}, {"5", 7_500_000}} {
		t.Run(tc.rate, func(t *testing.T) {
			ctx := t.Context()
			s, set := fixture(t)
			ledger := economy.NewService(s.db)
			settings(t, s, map[string]string{
				"tradeEnabled": "true", "startMinor": fmt.Sprint(grantMinor),
				"buyRate": tc.rate, "sellRate": tc.rate,
			})
			fund(t, s, 2*grantMinor)
			for _, id := range []int64{2, 3} {
				r, err := ledger.EnsureInitialGrant(ctx, player(id), "start")
				must(t, err)
				if r.Status != "confirmed" {
					t.Fatal(r)
				}
			}
			check := func(free, locked economy.Amount) {
				t.Helper()
				v, err := ledger.GetEconomy(ctx, admin())
				must(t, err)
				if v.Reserve != free || v.Locked != locked || v.Supply != 2*grantMinor {
					t.Fatal(v)
				}
			}
			check(0, 0)
			ammInsertSnapshot(t, s, "down")
			id := approve(t, s, 1, "NEKO", 15000, issue)
			open(t, s, id, "open")
			buy := Order{id, "buy", issue}
			first := trade(t, s, player(2), "entry", buy)
			if first.GrossMinor != grossMinor || first.FeeMinor != tc.fee || first.NetMinor != grossMinor+tc.fee || first.ReserveQuantity != 0 {
				t.Fatal(first)
			}
			check(tc.fee, grossMinor)
			o := economy.Order{Kind: "adjust", Target: "user", Owner: 1, Amount: tc.fee + 1}
			preview, err := ledger.Preview(ctx, admin(), o)
			must(t, err)
			denied, err := ledger.Submit(ctx, admin(), economy.TreasuryCommand{
				Order: o, RequestID: "over-reserve", Confirmation: preview.Confirmation, Confirmed: true, Reason: "exceeds free reserve",
			})
			must(t, err)
			if denied.Status != "rejected" || denied.Code != "insufficient_funds" {
				t.Fatal(denied)
			}
			set(s.now().Add(time.Minute))
			ammInsertSnapshot(t, s, "up")
			check(tc.fee, grossMinor)
			exit := trade(t, s, player(2), "exit", Order{id, "sell", issue})
			if exit.NetMinor != grossMinor-tc.fee || exit.RealizedMinor != -2*tc.fee || exit.ReserveQuantity != issue {
				t.Fatal(exit)
			}
			check(2*tc.fee, 0)
			set(s.now().Add(7 * 24 * time.Hour))
			s = NewService(s.db, s.now)
			ammInsertSnapshot(t, s, "down")
			next := trade(t, s, player(3), "entry", buy)
			if next.Terms != first.Terms {
				t.Fatal(first, next)
			}
			check(3*tc.fee, grossMinor)
			t.Logf("5000 NEKO, rate=%s%%: paid=%d received=%d next buyer paid=%d minor BC", tc.rate, first.NetMinor, exit.NetMinor, next.NetMinor)
		})
	}
}
