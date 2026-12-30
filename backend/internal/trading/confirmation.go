package trading

import "github.com/Seraf-seraf/botx/backend/internal/economy"

func sameRules(a, b quoteRecord) bool {
	return a.Order == b.Order && a.Ticker == b.Ticker && a.Rate == b.Rate && a.MarketRevision == b.MarketRevision &&
		a.Version == b.Version && a.PrecisionVersion == b.PrecisionVersion &&
		(a.TradeLimitMinor == nil && b.TradeLimitMinor == nil ||
			a.TradeLimitMinor != nil && b.TradeLimitMinor != nil && *a.TradeLimitMinor == *b.TradeLimitMinor)
}

func (v *preview) confirmationCode(prior quoteRecord, m Market, policy economy.TradePolicy) (code string, checkFills bool) {
	switch {
	case prior.expired(v.IssuedAt):
		return "quote_expired", false
	case v.PriceMinor == 0:
		return v.Code, false
	case !sameRules(prior, v.quoteRecord):
		return "quote_changed", false
	case prior.Terms == v.Terms:
		return v.Code, false
	}

	// Demand decays even between ticks. If only time passed, check the
	// agreed amounts against the current limits and funds.
	if prior.Before.SnapshotID != v.Before.SnapshotID || prior.Before.U24h != v.Before.U24h ||
		prior.After.U24h != v.After.U24h || prior.Before.N != v.Before.N || prior.Before.Q != v.Before.Q ||
		prior.PositionQuantity != v.PositionQuantity || v.fundsCode(prior.NetMinor) != "" ||
		m.tradeCode(policy, prior.Side, prior.GrossMinor, v.IssuedAt) != "" {
		return "quote_changed", false
	}
	// Only uninterrupted time decay qualifies for the original terms.
	return "", true
}
