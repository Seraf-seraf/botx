//go:build integration

package payments

import (
	"testing"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"github.com/Seraf-seraf/botx/backend/internal/identity"
)

func TestDividendHistory(t *testing.T) {
	s := fixture(t)
	ctx := t.Context()
	tradeHoldMarket(t, s)
	// The same market paid player 3 first from the system, then from bot 1.
	_, err := s.db.Exec(ctx, `INSERT INTO wallets(kind,owner_id,available_minor) VALUES ('bot',1,35),('user',3,25);
 INSERT INTO quote_history(market_id,revision,event_kind,event_id,as_of,price_minor,quote)
 VALUES (1,1,'open','opening',now(),100,'{}');
 INSERT INTO dividend_quote_times(market_id,revision,effective_at) VALUES (1,1,now());
 INSERT INTO dividend_policies VALUES ('2026-01-01',1,true,1,1,1);
 INSERT INTO dividend_market_days(market_id,day,policy_revision,price_revision,weight,costs_minor,base_minor,bonus_minor,status,calculated_at,paid_at)
 VALUES (1,'2026-01-02',1,1,1,0,10,0,'paid',now(),now()),(1,'2026-01-03',1,1,1,500,10,5,'paid',now(),now());
 INSERT INTO operations(actor_id,initiator,request_id,kind,amount_minor,total_minor,revision,reason,status,code)
 VALUES (3,'BOTX','dividend:2026-01-02:1:3','dividend',10,10,1,'','confirmed',''),
        (3,'BOTX','dividend:2026-01-03:1:3','dividend',15,15,1,'','confirmed','');
 INSERT INTO dividend_entitlements(market_id,day,player_id,weight,base_minor,bonus_minor,operation_id)
 VALUES (1,'2026-01-02',3,1,10,0,1),(1,'2026-01-03',3,1,10,5,2);
 INSERT INTO postings(operation_id,wallet_id,delta_minor,before_minor,after_minor)
 SELECT v.operation_id,w.id,v.delta,v.before_minor,v.after_minor FROM wallets w
 JOIN (VALUES (1,'system',0,-10,10,0),(1,'user',3,10,0,10),(2,'bot',1,-15,50,35),(2,'user',3,15,10,25))
 AS v(operation_id,kind,owner_id,delta,before_minor,after_minor) USING (kind,owner_id)`)
	must(t, err)

	filter := HistoryFilter{BotID: 1, Kind: "dividend", Direction: "outgoing"}
	page, err := s.History(ctx, player(2), filter)
	must(t, err)
	if len(page.Items) != 1 || page.Items[0].OperationID != 2 || page.Items[0].Amount != -15 || page.Items[0].After != 35 {
		t.Fatal(page)
	}
	if _, err = s.History(ctx, player(3), filter); err != economy.ErrMissing {
		t.Fatal(err)
	}
	b := BotPrincipal{ID: 1, Scopes: []string{"history"}}
	page, err = s.BotHistory(ctx, b, HistoryFilter{Kind: "dividend"})
	must(t, err)
	if len(page.Items) != 1 || page.Items[0].Transfer != nil || page.Items[0].Dividend == nil ||
		*page.Items[0].Dividend != (DividendReceipt{MarketID: 1, Ticker: "QHOLD", Day: "2026-01-03", Base: 10, Bonus: 5}) {
		t.Fatal(page)
	}
	if _, err = s.BotHistory(ctx, BotPrincipal{ID: 1}, filter); err != identity.ErrForbidden {
		t.Fatal(err)
	}
	page, err = s.BotHistory(ctx, b, HistoryFilter{Kind: "dividend", Direction: "incoming"})
	must(t, err)
	if len(page.Items) != 0 {
		t.Fatal(page)
	}
	if _, err = s.BotReceipt(ctx, b, 1); err != economy.ErrMissing {
		t.Fatal(err)
	}
	legacy, err := s.Receipt(ctx, player(3), 0, 1)
	must(t, err)
	if legacy.Amount != 10 || legacy.Dividend == nil || legacy.Dividend.Base != 10 || legacy.Dividend.Bonus != 0 {
		t.Fatal(legacy)
	}
}
