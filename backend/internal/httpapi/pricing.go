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
	"github.com/Seraf-seraf/botx/backend/internal/pricing"
	"github.com/Seraf-seraf/botx/backend/internal/rating"
)

const (
	marketsPath     = "/api/v1/markets"
	marketPath      = marketsPath + "/{id}"
	marketHistory   = marketPath + "/history"
	marketMetrics   = "/api/v1/admin/markets/{id}/metrics"
	quoteSource     = "/api/v1/admin/quote-source"
	maxSearchRunes  = 65 // Telegram username with the optional @ prefix
	componentDigits = 24
	quoteFreshFor   = 30 * time.Second
	sourceSlot      = 15 * time.Minute
)

var (
	errMarketQuery = errors.New("invalid market query")
	historyRanges  = map[string]time.Duration{"1h": time.Hour, "1d": 24 * time.Hour, "7d": 7 * 24 * time.Hour, "30d": 30 * 24 * time.Hour}
)

type pricingAPI struct {
	markets *pricing.Service
	source  *pricing.Source
	ratings *rating.Service
	now     func() time.Time
}

// RegisterPricing checks the current session on every request, including
// pagination and diagnostics for markets which have not opened yet.
func RegisterPricing(mux *http.ServeMux, auth *identity.Service, markets *pricing.Service, source *pricing.Source, ratings *rating.Service, now func() time.Time) {
	api := pricingAPI{markets, source, ratings, now}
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
			result, err := api.read(r, path, p)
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

type marketQuery struct {
	id           int64
	search, span string
	cursor       pricing.Cursor
	top          rating.Query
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
	return parseMarketFields(q, path, values)
}

func parseMarketFields(q marketQuery, path string, values url.Values) (marketQuery, error) {
	if path == marketsPath && (values.Has("top") || values.Has("direction")) {
		q.top = rating.Query{Top: "price", Direction: "desc"}
	}
	for name, fields := range values {
		if len(fields) != 1 || fields[0] == "" {
			return q, errMarketQuery
		}
		raw := fields[0]
		switch {
		case path == marketsPath && name == "search":
			if !utf8.ValidString(raw) || utf8.RuneCountInString(raw) > maxSearchRunes || strings.ContainsRune(raw, 0) {
				return q, errMarketQuery
			}
			q.search = raw
		case path == marketsPath && name == "top":
			if raw != "price" && raw != "trades" && raw != "votes" {
				return q, errMarketQuery
			}
			q.top.Top = raw
		case path == marketsPath && name == "direction":
			if raw != "asc" && raw != "desc" {
				return q, errMarketQuery
			}
			q.top.Direction = raw
		case path == marketsPath && name == "cursor":
			if q.top.Top != "" {
				q.top.Cursor = raw
				continue
			}
			price, id, ok := strings.Cut(raw, ":")
			minor, err := marketNumber(price)
			if !ok || err != nil {
				return q, errMarketQuery
			}
			q.cursor.PriceMinor = economy.Amount(minor)
			q.cursor.MarketID, err = marketNumber(id)
			if err != nil {
				return q, err
			}
		case path == marketHistory && name == "range":
			q.span = raw
		default:
			return q, errMarketQuery
		}
	}
	if path == marketHistory && historyRanges[q.span] == 0 {
		return q, errMarketQuery
	}
	return q, nil
}

func (api pricingAPI) read(r *http.Request, path string, p identity.Principal) (any, error) {
	q, err := parseMarketQuery(r, path)
	if err != nil {
		return nil, err
	}
	return api.readQuery(r.Context(), path, p, q)
}

func (api pricingAPI) readQuery(ctx context.Context, path string, p identity.Principal, q marketQuery) (any, error) {
	switch path {
	case marketsPath:
		if q.top.Top != "" {
			q.top.Search = q.search
			return api.ratings.Leaderboard(ctx, p, q.top)
		}
		page, err := api.markets.List(ctx, q.search, q.cursor)
		if err != nil {
			return nil, err
		}
		ids := make([]int64, len(page.Markets))
		for i, m := range page.Markets {
			ids[i] = m.ID
		}
		summaries, err := api.ratings.Summaries(ctx, p, ids)
		if err != nil {
			return nil, err
		}
		result := marketPage{Items: make([]marketDTO, 0, len(page.Markets))}
		at := api.now()
		for _, m := range page.Markets {
			view := marketView(m, at)
			view.Votes = summaries[m.ID]
			result.Items = append(result.Items, view)
		}
		if c := page.Next; c != nil {
			result.NextCursor = strconv.FormatInt(int64(c.PriceMinor), 10) + ":" + strconv.FormatInt(c.MarketID, 10)
		}
		return result, nil
	case marketPath:
		m, err := api.markets.CurrentForPlayer(ctx, p, q.id)
		if err != nil {
			return nil, err
		}
		summaries, err := api.ratings.Summaries(ctx, p, []int64{m.ID})
		if err != nil {
			return nil, err
		}
		view := marketView(m, api.now())
		view.OwnQuantity = m.OwnQuantity
		view.BuyoutReceiptID = m.BuyoutReceiptID
		view.BuyoutPending = m.BuyoutPending
		view.SellRate = m.SellRate
		view.Votes = summaries[m.ID]
		return view, nil
	case marketHistory:
		series, err := api.markets.History(ctx, q.id, historyRanges[q.span])
		if err != nil {
			return nil, err
		}
		h := historyDTO{MarketID: q.id, Range: q.span, AsOf: series.AsOf, Points: make([]pointDTO, 0, len(series.Points))}
		for _, point := range series.Points {
			h.Points = append(h.Points, pointDTO(point))
		}
		return h, nil
	case marketMetrics:
		m, err := api.markets.Inspect(ctx, q.id)
		if err != nil {
			return nil, err
		}
		v, err := metricsView(m, api.now())
		if err != nil || m.Quote == nil {
			return v, err
		}
		summaries, err := api.ratings.Summaries(ctx, p, []int64{m.ID})
		if err != nil {
			return nil, err
		}
		v.Votes = summaries[m.ID]
		return v, nil
	case quoteSource:
		s, err := api.source.Snapshot(ctx)
		if err != nil {
			return nil, err
		}
		return sourceView(s), nil
	}
	return nil, pricing.ErrClosed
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
	BuyoutReceiptID int64               `json:"buyoutReceiptId,string,omitempty"`
	BuyoutPending   bool                `json:"buyoutPending,omitempty"`
	SellRate        string              `json:"sellRate,omitempty"`
	ServerTime      time.Time           `json:"serverTime,omitzero"`
	*publishedQuote
}

type publishedQuote struct {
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
	L                   string         `json:"L"`
	SourceStatus        string         `json:"sourceStatus"`
	DataStatus          string         `json:"dataStatus"`
	ActivityTrusted     bool           `json:"activityTrusted"`
	TradingEnabled      bool           `json:"tradingEnabled"`
	BuyEnabled          bool           `json:"buyEnabled"`
	SellEnabled         bool           `json:"sellEnabled"`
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

// Components are for display. K and the provider percentages have a finite
// decimal expansion, so keep every digit of those values.
func component(x *big.Rat) string {
	return strings.TrimRight(strings.TrimRight(x.FloatString(componentDigits), "0"), ".")
}

func finiteDecimal(x *big.Rat) string {
	n, _ := x.FloatPrec()
	return x.FloatString(n)
}

func marketView(m pricing.Market, at time.Time) marketDTO {
	result := marketDTO{MarketID: m.ID, BotID: m.BotID, Username: m.Username, Ticker: m.Ticker,
		Status: "awaiting_open", IssuedQuantity: m.IssuedQuantity,
		TradingStatus: m.TradingStatus, MarketRevision: m.MarketRevision, Deadline: m.Deadline}
	if m.TradingStatus != "" {
		result.ServerTime = at.UTC()
	}
	q := m.Quote
	if q == nil {
		return result
	}
	status := q.SourceStatus
	if !q.ActivityTrusted {
		status = "untrusted"
	} else if status == "fresh" && (at.Sub(q.AsOf) >= quoteFreshFor || q.AsOf.Before(at.Truncate(sourceSlot))) {
		status = "stale"
	}
	result.Status = "open"
	result.publishedQuote = &publishedQuote{Revision: q.Revision, AsOf: q.AsOf, PriceMinor: q.PriceMinor,
		WeekPricesMinor:     m.WeekPricesMinor,
		CapitalizationMinor: q.CapitalizationMinor, TurnoverMinor: q.TurnoverMinor,
		N: q.N, Q: q.Q, T24h: q.T24h, U24h: q.U24h, L: component(q.L), DataStatus: status,
		SourceStatus: q.SourceStatus, ActivityTrusted: q.ActivityTrusted}
	if m.TradingEnabled && q.ActivityTrusted {
		switch m.TradingStatus {
		case "listed":
			result.SellEnabled = true
			result.AvailableToBuy = m.IssuedQuantity - q.Q
			result.BuyEnabled = result.AvailableToBuy > 0
		case "sell_only":
			result.SellEnabled = m.Deadline != nil && at.Before(*m.Deadline)
		}
		result.TradingEnabled = result.BuyEnabled || result.SellEnabled
	}
	return result
}

type diagnostics struct {
	Version          string     `json:"version"`
	PrecisionVersion string     `json:"precisionVersion"`
	SnapshotID       int64      `json:"snapshotId,string,omitempty"`
	H                string     `json:"H"`
	K                string     `json:"K"`
	D                string     `json:"D"`
	S                string     `json:"S"`
	A                string     `json:"A"`
	LWindow          string     `json:"Lwindow"`
	WindowStart      time.Time  `json:"windowStart"`
	LastGrowthAt     *time.Time `json:"lastGrowthAt,omitempty"`
}

type metricsDTO struct {
	marketDTO
	BasePriceMinor          economy.Amount `json:"basePriceMinor,string"`
	BaseCapitalizationMinor economy.Amount `json:"baseCapitalizationMinor,string"`
	ReserveQuantity         int64          `json:"reserveQuantity,string"`
	*diagnostics
}

func metricsView(m pricing.Market, at time.Time) (metricsDTO, error) {
	cap, err := m.BasePriceMinor.Mul(m.IssuedQuantity)
	if err != nil {
		return metricsDTO{}, err
	}
	result := metricsDTO{marketDTO: marketView(m, at), BasePriceMinor: m.BasePriceMinor, BaseCapitalizationMinor: cap, ReserveQuantity: m.IssuedQuantity}
	if q := m.Quote; q != nil {
		result.ReserveQuantity -= q.Q
		result.diagnostics = &diagnostics{
			Version: q.Version, PrecisionVersion: q.PrecisionVersion, SnapshotID: q.SnapshotID,
			H: component(q.H), K: finiteDecimal(q.K), D: component(q.D), S: component(q.S), A: component(q.A),
			LWindow: component(q.Window.LWindow), WindowStart: q.Window.T0, LastGrowthAt: q.LastGrowthAt,
		}
	}
	return result, nil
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
