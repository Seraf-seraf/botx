package httpapi

import (
	"errors"
	"net/http"
	"slices"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/Seraf-seraf/botx/backend/internal/integrations"
	"github.com/Seraf-seraf/botx/backend/internal/marketquery"
	"github.com/Seraf-seraf/botx/backend/internal/payments"
	"github.com/Seraf-seraf/botx/backend/internal/pricing"
)

const (
	botPrefix     = "/api/bot/v1"
	botMarkets    = botPrefix + "/markets"
	botMarket     = botMarkets + "/{id}"
	botWallet     = botPrefix + "/wallet"
	botRates      = botPrefix + "/rates"
	botOperations = botPrefix + "/operations"
	botOperation  = botOperations + "/{id}"
	botRequest    = botPrefix + "/requests/{key}"
	botRefunds    = botPrefix + "/refunds"
	botRewards    = botPrefix + "/rewards"
	botPayments   = botPrefix + "/payment-requests"
	botPayment    = botPayments + "/{id}"
	botTransfers  = botPrefix + "/transfers"
)

func RegisterBotAPI(mux *http.ServeMux, keys *integrations.Service, money *payments.Service, markets *marketquery.Service) {
	for path, route := range map[string]struct{ method, scope string }{
		botRates:   {"GET", ""},
		botMarkets: {"GET", "quotes"}, botMarket: {"GET", "quotes"}, botWallet: {"GET", "history"},
		botOperations: {"GET", "history"}, botOperation: {"GET", "history"}, botRequest: {"GET", ""},
		botRefunds: {"POST", "refunds"}, botRewards: {"POST", "rewards"}, botPayments: {"POST", "payments"}, botPayment: {"GET", "payments"}, botTransfers: {"POST", "transfers"},
	} {
		mux.HandleFunc(path, func(w http.ResponseWriter, r *http.Request) {
			if !integrationMethod(w, r, route.method) {
				return
			}
			key, ok := bearer(r)
			if !ok {
				authError(w, identity.ErrUnauthorized)
				return
			}
			a, err := keys.AuthenticateKey(r.Context(), key)
			if err != nil {
				botResponse(w, r, nil, err)
				return
			}
			if route.scope != "" && !slices.Contains(a.Scopes, route.scope) {
				authError(w, identity.ErrForbidden)
				return
			}
			var result any
			switch {
			case route.scope == "quotes":
				result, err = botQuote(r, path, markets)
			case route.method == "GET":
				result, err = readBot(r, path, money, a.Principal())
			default:
				raw, ok := integrationBody(w, r)
				if !ok {
					return
				}
				result, err = writeBot(r, path, money, a.Principal(), raw)
			}
			botResponse(w, r, result, err)
		})
	}
}

func botResponse(w http.ResponseWriter, r *http.Request, result any, err error) {
	switch {
	case errors.Is(err, identity.ErrUnauthorized):
		authError(w, err)
	case errors.Is(err, pricing.ErrClosed), errors.Is(err, payments.ErrOtherRequest):
		failure(w, 404, "not_found")
	case errors.Is(err, errMarketQuery):
		failure(w, 400, "invalid_request")
	default:
		economyResponse(w, r.Method, result, err)
	}
}

// Market quotes are public projections. Never borrow the owner's identity
// to populate a personal vote or a portfolio for a bot.
func botQuote(r *http.Request, path string, markets *marketquery.Service) (any, error) {
	ctx := r.Context()
	if path == botMarket {
		q, err := parseMarketQuery(r, marketPath)
		if err != nil {
			return nil, err
		}
		card, err := markets.PublicMarket(ctx, q.id)
		if err != nil {
			return nil, err
		}
		return marketView(card.Market, card.At), nil
	}
	q, err := parseMarketQuery(r, marketsPath)
	if err != nil || q.list.Ranked() {
		return nil, errMarketQuery
	}
	page, err := markets.PublicList(ctx, q.list.Search, q.list.Cursor)
	if err != nil {
		return nil, err
	}
	return marketPageView(page), nil
}

func readBot(r *http.Request, path string, s *payments.Service, p payments.BotPrincipal) (any, error) {
	ctx := r.Context()
	if path == botOperations {
		q, err := paymentQuery(r, "kind", "direction", "cursor")
		if err != nil {
			return nil, err
		}
		cursor, err := optionalID(q.Get("cursor"))
		if err != nil {
			return nil, err
		}
		return s.BotHistory(ctx, p, payments.HistoryFilter{Cursor: cursor, Kind: q.Get("kind"), Direction: q.Get("direction")})
	}
	id, err := optionalID(r.PathValue("id"))
	if err != nil || r.URL.RawQuery != "" {
		return nil, economy.ErrInvalid
	}
	switch path {
	case botRates:
		return s.BotRates(ctx, p)
	case botWallet:
		return s.OwnBotWallet(ctx, p)
	case botOperation:
		return s.BotReceipt(ctx, p, id)
	case botRequest:
		return s.BotRequest(ctx, p, r.PathValue("key"))
	case botPayment:
		return s.BotPayment(ctx, p, id)
	}
	return nil, economy.ErrMissing
}

func writeBot(r *http.Request, path string, s *payments.Service, p payments.BotPrincipal, raw []byte) (any, error) {
	ctx := r.Context()
	switch path {
	case botRefunds:
		var cmd payments.BotRefundCommand
		if decodeIntegration(raw, &cmd) {
			return s.BotRefund(ctx, p, cmd)
		}
	case botRewards:
		var cmd payments.BotRewardCommand
		if decodeIntegration(raw, &cmd, "amountMinor") {
			return s.BotReward(ctx, p, cmd)
		}
	case botPayments:
		var cmd payments.BotCreatePaymentCommand
		if decodeIntegration(raw, &cmd, "amountMinor") {
			return s.BotCreatePaymentRequest(ctx, p, cmd)
		}
	case botTransfers:
		var cmd integrations.TransferCommand
		if decodeIntegration(raw, &cmd, "recipient", "amountMinor", "expectedRate") {
			return cmd.Execute(ctx, s, p)
		}
	}
	return nil, economy.ErrInvalid
}
