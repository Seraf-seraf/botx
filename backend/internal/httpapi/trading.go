package httpapi

import (
	"encoding/json/jsontext"
	"encoding/json/v2"
	"errors"
	"io"
	"mime"
	"net/http"
	"net/url"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/Seraf-seraf/botx/backend/internal/trading"
)

const (
	tradeQuotes         = "/api/v1/trade/quotes"
	tradesPath          = "/api/v1/trades"
	tradeReceipt        = tradesPath + "/{id}"
	portfolioPath       = "/api/v1/portfolio"
	adminMarket         = "/api/v1/admin/markets/{id}"
	marketTrades        = adminMarket + "/trades"
	marketEvents        = adminMarket + "/events"
	delistingPath       = adminMarket + "/delisting"
	openMarket          = adminMarket + "/open"
	suspendMarket       = adminMarket + "/suspend"
	resumeMarket        = adminMarket + "/resume"
	marketLimits        = adminMarket + "/limits"
	startDelisting      = delistingPath + "/start"
	finishDelisting     = delistingPath + "/finish"
	maxTradingBodyBytes = 64 << 10
)

type tradingRoute struct {
	get, post identity.Permission
}

func (route tradingRoute) allow() string {
	if route.get == "" {
		return http.MethodPost
	}
	if route.post == "" {
		return http.MethodGet
	}
	return "GET, POST"
}

// RegisterTrading derives the actor and permissions from the current session,
// including for a replay of a previously accepted market command.
func RegisterTrading(mux *http.ServeMux, auth *identity.Service, svc *trading.Service) {
	for path, route := range map[string]tradingRoute{
		tradeQuotes:     {post: identity.Trade},
		tradesPath:      {get: identity.ReadTrades, post: identity.Trade},
		tradeReceipt:    {get: identity.ReadTrades},
		portfolioPath:   {get: identity.ReadTrades},
		marketTrades:    {get: identity.ReadMarketTrades},
		marketEvents:    {get: identity.ReadMarketTrades},
		delistingPath:   {get: identity.ReadMarketTrades},
		openMarket:      {post: identity.ManageMarkets},
		suspendMarket:   {post: identity.ManageMarkets},
		resumeMarket:    {post: identity.ManageMarkets},
		marketLimits:    {post: identity.ManageMarkets},
		startDelisting:  {post: identity.ManageMarkets},
		finishDelisting: {post: identity.ManageMarkets},
	} {
		mux.HandleFunc(path, func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Cache-Control", "no-store")
			var right identity.Permission
			switch r.Method {
			case http.MethodGet:
				right = route.get
			case http.MethodPost:
				right = route.post
			}
			if right == "" {
				w.Header().Set("Allow", route.allow())
				failure(w, 405, "method_not_allowed")
				return
			}
			token, ok := bearer(r)
			if !ok {
				authError(w, identity.ErrUnauthorized)
				return
			}
			p, err := auth.Current(r.Context(), token)
			if err != nil {
				authError(w, err)
				return
			}
			if !identity.Can(p, right) {
				authError(w, identity.ErrForbidden)
				return
			}
			var id int64
			if raw := r.PathValue("id"); raw != "" {
				id, err = marketNumber(raw)
				if err != nil {
					failure(w, 400, "invalid_request")
					return
				}
			}
			if r.Method == http.MethodGet {
				result, err := readTrading(r, svc, p, path, id)
				economyResponse(w, r.Method, result, err)
				return
			}
			media, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
			if err != nil || media != "application/json" || len(r.Header.Values("Content-Type")) != 1 {
				failure(w, 415, "unsupported_media_type")
				return
			}
			raw, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxTradingBodyBytes))
			var large *http.MaxBytesError
			if errors.As(err, &large) {
				failure(w, 413, "payload_too_large")
				return
			}
			if err != nil || r.URL.RawQuery != "" {
				failure(w, 400, "invalid_request")
				return
			}
			result, err := writeTrading(r, svc, p, path, id, raw)
			economyResponse(w, r.Method, result, err)
		})
	}
}

func readTrading(r *http.Request, s *trading.Service, p identity.Principal, path string, id int64) (any, error) {
	query, err := url.ParseQuery(r.URL.RawQuery)
	if err != nil {
		return nil, economy.ErrInvalid
	}
	var cursor, marketID int64
	for name, fields := range query {
		if len(fields) != 1 {
			return nil, economy.ErrInvalid
		}
		n, err := marketNumber(fields[0])
		if err != nil {
			return nil, economy.ErrInvalid
		}
		switch {
		case name == "cursor" && path != tradeReceipt:
			cursor = n
		case name == "marketId" && path == tradesPath:
			marketID = n
		default:
			return nil, economy.ErrInvalid
		}
	}
	ctx := r.Context()
	switch path {
	case portfolioPath:
		return s.Portfolio(ctx, p, cursor)
	case tradesPath:
		return s.Trades(ctx, p, marketID, cursor)
	case tradeReceipt:
		return s.Trade(ctx, p, id)
	case marketTrades:
		return s.AdminTrades(ctx, p, id, cursor)
	case marketEvents:
		return s.MarketEvents(ctx, p, id, cursor)
	case delistingPath:
		return s.Delisting(ctx, p, id, cursor)
	}
	return nil, economy.ErrMissing
}

var rejectTradeNulls = json.WithUnmarshalers(json.UnmarshalFromFunc(func(d *jsontext.Decoder, _ any) error {
	if d.PeekKind() == 'n' {
		return economy.ErrInvalid
	}
	return errors.ErrUnsupported
}))

func writeTrading(r *http.Request, s *trading.Service, p identity.Principal, path string, id int64, raw []byte) (any, error) {
	ctx := r.Context()
	decode := func(dst any) error {
		return json.Unmarshal(raw, dst, json.RejectUnknownMembers(true), rejectTradeNulls)
	}
	switch path {
	case tradeQuotes:
		var order trading.Order
		if decode(&order) != nil {
			return nil, economy.ErrInvalid
		}
		return s.Quote(ctx, p, order)
	case tradesPath:
		var cmd trading.TradeCommand
		if decode(&cmd) != nil || cmd.QuoteID == "" {
			return nil, economy.ErrInvalid
		}
		return s.Execute(ctx, p, cmd)
	case marketLimits:
		var cmd struct {
			trading.MarketCommand
			Limit *economy.Amount `json:"maxOrderGrossMinor,string"`
			Clear *bool           `json:"clear"`
		}
		if decode(&cmd) != nil || (cmd.Limit == nil) == (cmd.Clear == nil) || cmd.Clear != nil && !*cmd.Clear {
			return nil, economy.ErrInvalid
		}
		return s.SetLimits(ctx, p, id, cmd.MarketCommand, cmd.Limit)
	}
	var cmd trading.MarketCommand
	if decode(&cmd) != nil {
		return nil, economy.ErrInvalid
	}
	switch path {
	case openMarket:
		return s.OpenMarket(ctx, p, id, cmd)
	case suspendMarket:
		return s.Suspend(ctx, p, id, cmd)
	case resumeMarket:
		return s.Resume(ctx, p, id, cmd)
	case startDelisting:
		return s.StartDelisting(ctx, p, id, cmd)
	case finishDelisting:
		return s.FinishDelisting(ctx, p, id, cmd)
	}
	return nil, economy.ErrMissing
}
