package requeststatus

import (
	"context"
	"encoding/json"
	"errors"
	"reflect"
	"testing"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/Seraf-seraf/botx/backend/internal/payments"
	"github.com/Seraf-seraf/botx/backend/internal/trading"
)

func TestLookup(t *testing.T) {
	user := identity.User{ID: 2, TelegramID: 20}
	player := identity.NewPolicy(nil).Player(user)
	admin := identity.NewPolicy([]int64{user.TelegramID}).Player(user)
	bot := economy.WalletRef{Kind: "bot", ID: 7}
	const reward = `{"kind":"reward","quote":{"sender":{"kind":"bot","id":"7"}}}`
	const dividends = `{"kind":"settings","botId":"7","status":"confirmed"}`
	for _, tc := range []struct {
		name    string
		actor   identity.Principal
		raw     string
		readErr error
		botErr  error
		botIDs  []int64
		want    any
		wantErr error
	}{
		{name: "grant", actor: player, raw: `{"kind":"grant","operationId":"3","amountMinor":"123"}`,
			want: economy.Result{Kind: "grant", OperationID: 3, Amount: 123}},
		{name: "trade", actor: player, raw: `{"kind":"trade","status":"rejected","code":"quote_used"}`,
			want: trading.Result{Kind: "trade", Status: "rejected", Code: "quote_used"}},
		{name: "issued trade quote", actor: player, raw: `{"kind":"trade_quote","quoteId":"00000000-0000-4000-8000-000000000001","state":"active","serverTime":"2026-12-30T12:00:00Z"}`,
			want: trading.Quote{QuoteID: "00000000-0000-4000-8000-000000000001", State: "active", ServerTime: time.Date(2026, 12, 30, 12, 0, 0, 0, time.UTC)}},
		{name: "trade receipt quoted amounts", actor: player, raw: `{"kind":"trade","requestId":"buy","status":"confirmed","receipt":{"executionMode":"market","quotedGrossMinor":"100","quotedFeeMinor":"5","quotedNetMinor":"105"}}`,
			want: trading.Result{Kind: "trade", RequestID: "buy", Status: "confirmed", Receipt: &trading.Receipt{ExecutionMode: "market", QuotedGrossMinor: 100, QuotedFeeMinor: 5, QuotedNetMinor: 105}}},
		{name: "transfer", actor: player, raw: `{"kind":"transfer","operationId":"4"}`,
			want: payments.TransferResult{Kind: "transfer", OperationID: 4}},
		{name: "payment", actor: player, raw: `{"kind":"payment","status":"confirmed"}`,
			want: payments.TransferResult{Kind: "payment", Status: "confirmed"}},
		{name: "reward owner", actor: player, raw: reward, botIDs: []int64{bot.ID},
			want: payments.TransferResult{Kind: "reward", Quote: payments.Quote{Terms: payments.Terms{Sender: bot}}}},
		{name: "former owner", actor: admin, raw: reward, botIDs: []int64{bot.ID}, botErr: economy.ErrMissing,
			wantErr: economy.ErrMissing},
		{name: "owner check failed", actor: admin, raw: reward, botIDs: []int64{bot.ID}, botErr: context.Canceled,
			wantErr: context.Canceled},
		{name: "market admin", actor: admin, raw: `{"kind":"market_open"}`,
			want: trading.MarketResult{Kind: "market_open"}},
		{name: "market role lost", actor: player, raw: `{"kind":"market_open"}`,
			wantErr: identity.ErrForbidden},
		{name: "reserve admin", actor: admin, raw: `{"kind":"reserve"}`,
			want: economy.Result{Kind: "reserve"}},
		{name: "reserve role lost", actor: player, raw: `{"kind":"reserve"}`,
			wantErr: identity.ErrForbidden},
		{name: "bot dividend receipt", actor: player, raw: dividends, botIDs: []int64{bot.ID},
			want: economy.Result{Kind: "settings", BotID: bot.ID, Status: "confirmed"}},
		{name: "bot dividend administrator", actor: admin, raw: dividends,
			want: economy.Result{Kind: "settings", BotID: bot.ID, Status: "confirmed"}},
		{name: "bot dividend receipt after ownership loss", actor: player, raw: dividends, botIDs: []int64{bot.ID}, botErr: economy.ErrMissing,
			wantErr: economy.ErrMissing},
		{name: "bot dividend ownership check failed", actor: player, raw: dividends, botIDs: []int64{bot.ID}, botErr: context.Canceled,
			wantErr: context.Canceled},
		{name: "global settings remain private", actor: player, raw: `{"kind":"settings","before":{"issueUser":"true"}}`,
			wantErr: identity.ErrForbidden},
		{name: "pause", actor: admin, raw: `{"kind":"permission_pause"}`,
			wantErr: economy.ErrMissing},
		{name: "invoice", actor: admin, raw: `{"kind":"payment_create"}`,
			wantErr: economy.ErrMissing},
		{name: "cancellation", actor: admin, raw: `{"kind":"payment_cancel"}`,
			wantErr: economy.ErrMissing},
		{name: "foreign key", actor: player, readErr: economy.ErrMissing,
			wantErr: economy.ErrMissing},
		{name: "read failed", actor: player, readErr: context.Canceled,
			wantErr: context.Canceled},
		{name: "access denied", actor: player, readErr: identity.ErrForbidden,
			wantErr: identity.ErrForbidden},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx := t.Context()
			reads := 0
			var checkedBots []int64
			read := func(gotCtx context.Context, p identity.Principal, key string, decode economy.RequestDecoder[any]) (any, error) {
				reads++
				if gotCtx != ctx || !reflect.DeepEqual(p, tc.actor) || key != "operation" {
					t.Fatalf("unexpected lookup for %+v, key %q", p, key)
				}
				if tc.readErr != nil {
					return nil, tc.readErr
				}
				return decode(json.RawMessage(tc.raw), func(id int64) error {
					checkedBots = append(checkedBots, id)
					return tc.botErr
				})
			}
			result, err := Lookup(ctx, read, tc.actor, "operation")
			if !errors.Is(err, tc.wantErr) || err == nil && !reflect.DeepEqual(result, tc.want) {
				t.Fatalf("got %+v, %v, want %+v, %v", result, err, tc.want, tc.wantErr)
			}
			if reads != 1 || !reflect.DeepEqual(checkedBots, tc.botIDs) {
				t.Fatalf("got %d reads and checks for bots %v, want one read and checks for %v", reads, checkedBots, tc.botIDs)
			}
		})
	}
}
