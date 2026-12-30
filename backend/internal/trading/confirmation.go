package trading

func sameRules(a, b quoteRecord) bool {
	return a.Order == b.Order && a.Ticker == b.Ticker && a.Rate == b.Rate && a.MarketRevision == b.MarketRevision &&
		a.Version == b.Version && a.PrecisionVersion == b.PrecisionVersion && a.SpreadPercent == b.SpreadPercent &&
		(a.TradeLimitMinor == nil && b.TradeLimitMinor == nil ||
			a.TradeLimitMinor != nil && b.TradeLimitMinor != nil && *a.TradeLimitMinor == *b.TradeLimitMinor)
}

func (v *preview) confirmationCode(prior quoteRecord) string {
	switch {
	case prior.expired(v.IssuedAt):
		return "quote_expired"
	case v.PriceMinor == 0:
		return v.Code
	case !sameRules(prior, v.quoteRecord):
		return "quote_changed"
	case v.Code != "":
		return v.Code
	case prior.Terms != v.Terms || prior.BeforePriceMinor != v.BeforePriceMinor || prior.AfterPriceMinor != v.AfterPriceMinor:
		return "quote_changed"
	default:
		return ""
	}
}
