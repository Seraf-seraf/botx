package httpapi

import (
	"context"
	"errors"
	"math/big"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/Seraf-seraf/botx/backend/internal/marketquery"
	"github.com/Seraf-seraf/botx/backend/internal/pricing"
	"github.com/Seraf-seraf/botx/backend/internal/rating"
)

const (
	marketsPath    = "/api/v1/markets"
	marketPath     = marketsPath + "/{id}"
	marketHistory  = marketPath + "/history"
	marketMetrics  = "/api/v1/admin/markets/{id}/metrics"
	quoteSource    = "/api/v1/admin/quote-source"
	maxSearchRunes = 65 // Telegram username with the optional @ prefix
)

var (
	errMarketQuery = errors.New("invalid market query")
	historyRanges  = map[string]time.Duration{"1h": time.Hour, "1d": 24 * time.Hour, "7d": 7 * 24 * time.Hour, "30d": 30 * 24 * time.Hour}
)

// RegisterPricing checks the current session on every request, including
// pagination and diagnostics for markets which have not opened yet.
func RegisterPricing(mux *http.ServeMux, auth *identity.Service, markets *marketquery.Service, source *pricing.Source) {
	for path, permission := range map[string]identity.Permission{
		marketsPath: identity.ReadMarkets, marketPath: identity.ReadMarkets, marketHistory: identity.ReadMarkets,
		marketMetrics: identity.ReadMarketMetrics, quoteSource: identity.ReadQuoteSource,
	} {
		mux.HandleFunc(path, func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Cache-Control", "no-store")
			if r.Method != http.MethodGet {
				w.Header().Set("Allow", http.MethodGet)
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
			if !identity.Can(p, permission) {
				authError(w, identity.ErrForbidden)
				return
			}
			result, err := readMarket(r, path, p, markets, source)
			switch {
			case errors.Is(err, errMarketQuery), errors.Is(err, rating.ErrInvalid):
				failure(w, 400, "invalid_request")
			case errors.Is(err, identity.ErrForbidden):
				failure(w, 403, "forbidden")
			case errors.Is(err, pricing.ErrClosed):
				failure(w, 404, "not_found")
			case err != nil:
				failure(w, 503, "unavailable")
			default:
				writeJSON(w, 200, result)
			}
		})
	}
}

func marketNumber(s string) (int64, error) {
	n, err := strconv.ParseInt(s, 10, 64)
	if err != nil || n < 1 || strconv.FormatInt(n, 10) != s {
		return 0, errMarketQuery
	}
	return n, nil
}

type marketListInput struct {
	Top       string `json:"top,omitempty" jsonschema:"price, trades or votes"`
	Direction string `json:"direction,omitempty" jsonschema:"asc or desc"`
	Search    string `json:"search,omitempty"`
	Cursor    string `json:"cursor,omitempty"`
}

func (in marketListInput) filter() (marketquery.Filter, error) {
	var f marketquery.Filter
	if !utf8.ValidString(in.Search) || utf8.RuneCountInString(in.Search) > maxSearchRunes || strings.ContainsRune(in.Search, 0) {
		return f, errMarketQuery
	}
	if in.Top != "" && in.Top != "price" && in.Top != "trades" && in.Top != "votes" {
		return f, errMarketQuery
	}
	if in.Direction != "" && in.Direction != "asc" && in.Direction != "desc" {
		return f, errMarketQuery
	}
	f.Search, f.Top, f.Direction = in.Search, in.Top, in.Direction
	if f.Ranked() {
		f.RankingCursor = in.Cursor
		return f, nil
	}
	if in.Cursor != "" {
		price, id, ok := strings.Cut(in.Cursor, ":")
		minor, err := marketNumber(price)
		if !ok || err != nil {
			return f, errMarketQuery
		}
		f.Cursor.PriceMinor = economy.Amount(minor)
		f.Cursor.MarketID, err = marketNumber(id)
		if err != nil {
			return f, err
		}
	}
	return f, nil
}

type marketQuery struct {
	id   int64
	span string
	list marketquery.Filter
}

func parseMarketQuery(r *http.Request, path string) (marketQuery, error) {
	var q marketQuery
	values, err := url.ParseQuery(r.URL.RawQuery)
	if err != nil {
		return q, errMarketQuery
	}
	if raw := r.PathValue("id"); raw != "" {
		q.id, err = marketNumber(raw)
		if err != nil {
			return q, err
		}
	}
	var list marketListInput
	for name, fields := range values {
		if len(fields) != 1 || fields[0] == "" {
			return q, errMarketQuery
		}
		switch {
		case path == marketsPath && name == "search":
			list.Search = fields[0]
		case path == marketsPath && name == "top":
			list.Top = fields[0]
		case path == marketsPath && name == "direction":
			list.Direction = fields[0]
		case path == marketsPath && name == "cursor":
			list.Cursor = fields[0]
		case path == marketHistory && name == "range":
			q.span = fields[0]
		default:
			return q, errMarketQuery
		}
	}
	if path == marketHistory && historyRanges[q.span] == 0 {
		return q, errMarketQuery
	}
	if path == marketsPath {
		q.list, err = list.filter()
	}
	return q, err
}

func readMarket(r *http.Request, path string, p identity.Principal, markets *marketquery.Service, source *pricing.Source) (any, error) {
	q, err := parseMarketQuery(r, path)
	if err != nil {
		return nil, err
	}
	ctx := r.Context()
	switch path {
	case marketsPath:
		page, err := markets.List(ctx, p, q.list)
		if err != nil {
			return nil, err
		}
		return marketPageView(page), nil
	case marketPath:
		card, err := markets.ForPlayer(ctx, p, q.id)
		if err != nil {
			return nil, err
		}
		return playerMarketView(card), nil
	case marketHistory:
		series, err := markets.History(ctx, q.id, historyRanges[q.span])
		if err != nil {
			return nil, err
		}
		return historyView(q.id, q.span, series), nil
	case marketMetrics:
		metrics, err := markets.Inspect(ctx, p, q.id)
		if err != nil {
			return nil, err
		}
		return metricsView(metrics), nil
	case quoteSource:
		return readSource(ctx, source)
	}
	return nil, pricing.ErrClosed
}

func readSource(ctx context.Context, source *pricing.Source) (sourceDTO, error) {
	snapshot, err := source.Snapshot(ctx)
	if err != nil {
		return sourceDTO{}, err
	}
	return sourceView(snapshot), nil
}

func marketPageView(page marketquery.Page) any {
	if page.Ranking != nil {
		return *page.Ranking
	}
	result := marketPage{Items: make([]marketDTO, 0, len(page.Markets))}
	for _, m := range page.Markets {
		view := marketView(m, page.At)
		view.Votes = page.Votes[m.ID]
		result.Items = append(result.Items, view)
	}
	if c := page.Next; c != nil {
		result.NextCursor = strconv.FormatInt(int64(c.PriceMinor), 10) + ":" + strconv.FormatInt(c.MarketID, 10)
	}
	return result
}

func playerMarketView(card marketquery.Card) marketDTO {
	m := card.Market
	view := marketView(m, card.At)
	view.OwnQuantity = m.OwnQuantity
	availableToSell := m.AvailableToSell
	view.AvailableToSell = &availableToSell
	hasActiveQuote := m.HasActiveQuote
	view.HasActiveQuote = &hasActiveQuote
	view.BuyoutReceiptID = m.BuyoutReceiptID
	view.BuyoutPending = m.BuyoutPending
	view.SellRate = m.SellRate
	view.Votes = card.Votes
	return view
}

func historyView(id int64, span string, series pricing.Series) historyDTO {
	h := historyDTO{MarketID: id, Range: span, AsOf: series.AsOf, Points: make([]pointDTO, 0, len(series.Points))}
	for _, point := range series.Points {
		h.Points = append(h.Points, pointDTO(point))
	}
	return h
}

type marketPage struct {
	Items      []marketDTO `json:"items"`
	NextCursor string      `json:"nextCursor,omitempty"`
}

type marketDTO struct {
	Votes           *rating.VoteSummary `json:"voteSummary,omitempty"`
	MarketID        int64               `json:"marketId,string"`
	BotID           int64               `json:"botId,string"`
	Username        string              `json:"username"`
	Ticker          string              `json:"ticker"`
	Status          string              `json:"status"`
	IssuedQuantity  int64               `json:"issuedQuantity,string"`
	TradingStatus   string              `json:"tradingStatus,omitempty"`
	MarketRevision  int64               `json:"marketRevision,string,omitempty"`
	Deadline        *time.Time          `json:"deadline,omitempty"`
	OwnQuantity     *int64              `json:"ownQuantity,string,omitempty"`
	AvailableToSell *int64              `json:"availableToSell,string,omitempty"`
	HasActiveQuote  *bool               `json:"hasActiveQuote,omitempty"`
	BuyoutReceiptID int64               `json:"buyoutReceiptId,string,omitempty"`
	BuyoutPending   bool                `json:"buyoutPending,omitempty"`
	SellRate        string              `json:"sellRate,omitempty"`
	ServerTime      time.Time           `json:"serverTime,omitzero"`
	*publishedQuote
}

type publishedQuote struct {
	PricingModel        string         `json:"pricingModel,omitempty"`
	VirtualSharesAtOpen string         `json:"virtualSharesAtOpen,omitempty"`
	SpreadPercent       string         `json:"spreadPercent,omitempty"`
	WeekPricesMinor     []string       `json:"weekPricesMinor,omitempty"`
	Revision            int64          `json:"revision,string"`
	AsOf                time.Time      `json:"asOf"`
	PriceMinor          economy.Amount `json:"priceMinor,string"`
	CapitalizationMinor economy.Amount `json:"capitalizationMinor,string"`
	TurnoverMinor       economy.Amount `json:"turnoverMinor,string"`
	N                   int64          `json:"N,string"`
	Q                   int64          `json:"Q,string"`
	T24h                int64          `json:"T24h,string"`
	U24h                int64          `json:"U24h,string"`
	SourceStatus        string         `json:"sourceStatus"`
	DataStatus          string         `json:"dataStatus"`
	ActivityTrusted     bool           `json:"activityTrusted"`
	TradingEnabled      bool           `json:"tradingEnabled"`
	BuyEnabled          bool           `json:"buyEnabled"`
	SellEnabled         bool           `json:"sellEnabled"`
	HeldForBuy          int64          `json:"heldForBuy,string"`
	AvailableToBuy      int64          `json:"availableToBuy,string"`
}

type pointDTO struct {
	Revision   int64          `json:"revision,string"`
	AsOf       time.Time      `json:"asOf"`
	PriceMinor economy.Amount `json:"priceMinor,string"`
}

type historyDTO struct {
	MarketID int64      `json:"marketId,string"`
	Range    string     `json:"range"`
	AsOf     time.Time  `json:"asOf"`
	Points   []pointDTO `json:"points"`
}

func finiteDecimal(x *big.Rat) string {
	n, _ := x.FloatPrec()
	return x.FloatString(n)
}

func marketView(m pricing.Market, at time.Time) marketDTO {
	if !m.ReadAt.IsZero() {
		at = m.ReadAt
	}
	availability := m.Availability(at)
	result := marketDTO{MarketID: m.ID, BotID: m.BotID, Username: m.Username, Ticker: m.Ticker,
		Status: availability.Status, IssuedQuantity: m.IssuedQuantity,
		TradingStatus: m.TradingStatus, MarketRevision: m.MarketRevision, Deadline: m.Deadline}
	if m.TradingStatus != "" {
		result.ServerTime = at.UTC()
	}
	q := m.Quote
	if q == nil {
		return result
	}
	result.publishedQuote = &publishedQuote{Revision: q.Revision, AsOf: q.AsOf, PriceMinor: q.PriceMinor,
		WeekPricesMinor:     m.WeekPricesMinor,
		CapitalizationMinor: q.CapitalizationMinor, TurnoverMinor: q.TurnoverMinor,
		N: q.N, Q: q.Q, T24h: q.T24h, U24h: q.U24h, DataStatus: availability.DataStatus,
		SourceStatus: q.SourceStatus, ActivityTrusted: q.ActivityTrusted,
		TradingEnabled: availability.TradingEnabled(), AvailableToBuy: availability.AvailableToBuy,
		HeldForBuy: availability.HeldForBuy,
		BuyEnabled: availability.BuyEnabled, SellEnabled: availability.SellEnabled}
	if q.Version == pricing.AMMVersion && q.PrecisionVersion == pricing.AMMPrecision {
		result.PricingModel = "amm"
		result.VirtualSharesAtOpen = pricing.AMMVirtualSharesAtOpen(q.IssuedQuantity)
		result.SpreadPercent = pricing.AMMSpreadPercent
	}
	return result
}

type diagnostics struct {
	PricingModel        string     `json:"pricingModel,omitempty"`
	VirtualSharesAtOpen string     `json:"virtualSharesAtOpen,omitempty"`
	SpreadPercent       string     `json:"spreadPercent,omitempty"`
	Version             string     `json:"version"`
	PrecisionVersion    string     `json:"precisionVersion"`
	SnapshotID          int64      `json:"snapshotId,string,omitempty"`
	K                   string     `json:"K"`
	LastGrowthAt        *time.Time `json:"lastGrowthAt,omitempty"`
}

type metricsDTO struct {
	marketDTO
	BasePriceMinor          economy.Amount `json:"basePriceMinor,string"`
	BaseCapitalizationMinor economy.Amount `json:"baseCapitalizationMinor,string"`
	ReserveQuantity         int64          `json:"reserveQuantity,string"`
	*diagnostics
}

func metricsView(metrics marketquery.Metrics) metricsDTO {
	m := metrics.Market
	result := metricsDTO{marketDTO: marketView(m, metrics.At), BasePriceMinor: m.BasePriceMinor,
		BaseCapitalizationMinor: metrics.BaseCapitalizationMinor, ReserveQuantity: m.ReserveQuantity()}
	result.Votes = metrics.Votes
	if q := m.Quote; q != nil {
		result.diagnostics = &diagnostics{
			Version: q.Version, PrecisionVersion: q.PrecisionVersion, SnapshotID: q.SnapshotID,
			K: finiteDecimal(q.K), LastGrowthAt: q.LastGrowthAt,
		}
		if q.Version == pricing.AMMVersion && q.PrecisionVersion == pricing.AMMPrecision {
			result.PricingModel = "amm"
			result.VirtualSharesAtOpen = pricing.AMMVirtualSharesAtOpen(q.IssuedQuantity)
			result.SpreadPercent = pricing.AMMSpreadPercent
		}
	}
	return result
}

type sourceDTO struct {
	Provider          string    `json:"provider"`
	Status            string    `json:"status"`
	K                 string    `json:"K"`
	SnapshotID        int64     `json:"snapshotId,string,omitempty"`
	Slot              time.Time `json:"slot,omitzero"`
	BTCChangePercent  string    `json:"btcChangePercent,omitempty"`
	GRAMChangePercent string    `json:"gramChangePercent,omitempty"`
	BTCAt             time.Time `json:"btcAt,omitzero"`
	GRAMAt            time.Time `json:"gramAt,omitzero"`
	LastSuccessAt     time.Time `json:"lastSuccessAt,omitzero"`
	LastAttemptAt     time.Time `json:"lastAttemptAt,omitzero"`
	Attempts          int       `json:"attempts,string"`
	LastError         string    `json:"lastError,omitempty"`
}

func sourceView(s pricing.Snapshot) sourceDTO {
	v := sourceDTO{Provider: "Bybit", Status: s.Status, K: finiteDecimal(s.K), SnapshotID: s.ID, Slot: s.Slot,
		BTCAt: s.BTCAt, GRAMAt: s.GRAMAt, LastSuccessAt: s.LastSuccess, LastAttemptAt: s.LastAttempt,
		Attempts: s.Attempts, LastError: s.LastError}
	if s.ID != 0 {
		hundred := big.NewRat(100, 1)
		v.BTCChangePercent = finiteDecimal(new(big.Rat).Mul(s.BTC, hundred))
		v.GRAMChangePercent = finiteDecimal(new(big.Rat).Mul(s.GRAM, hundred))
	}
	return v
}
