// Package marketpolicy evaluates trading availability at a supplied instant.
package marketpolicy

import "time"

// TradingEnabled checks global prerequisites without authorizing a specific order.
func TradingEnabled(reserveConfigured, enabled, limitAllowsTrading bool) bool {
	return reserveConfigured && enabled && limitAllowsTrading
}

// TradeCode checks the market state before any order-specific limits.
func TradeCode(status, side string, deadline *time.Time, at time.Time) string {
	switch status {
	case "listed":
		return ""
	case "suspended":
		return "market_suspended"
	case "sell_only":
		if deadline != nil && at.Before(*deadline) {
			if side != "sell" {
				return "sell_only"
			}
			return ""
		}
	}
	return "market_closed"
}

type Quote struct {
	AsOf            time.Time
	SourceStatus    string
	ActivityTrusted bool
}

func (q Quote) dataStatus(at time.Time, freshFor, slot time.Duration) string {
	if !q.ActivityTrusted {
		return "untrusted"
	}
	if q.SourceStatus == "fresh" && (at.Sub(q.AsOf) >= freshFor || q.AsOf.Before(at.Truncate(slot))) {
		return "stale"
	}
	return q.SourceStatus
}

type Market struct {
	TradingStatus   string
	Deadline        *time.Time
	TradingEnabled  bool
	ReserveQuantity int64
	HeldForBuy      int64
	AvailableToSell int64
	Quote           *Quote
}

type Availability struct {
	Status, DataStatus                          string
	BuyEnabled, SellEnabled                     bool
	HeldForBuy, AvailableToBuy, AvailableToSell int64
}

func (a Availability) TradingEnabled() bool {
	return a.BuyEnabled || a.SellEnabled
}

// Availability keeps publication freshness separate from permission to trade.
func (m Market) Availability(at time.Time, freshFor, slot time.Duration) Availability {
	if m.Quote == nil {
		return Availability{Status: "awaiting_open"}
	}
	a := Availability{Status: "open", DataStatus: m.Quote.dataStatus(at, freshFor, slot),
		HeldForBuy: m.HeldForBuy, AvailableToSell: m.AvailableToSell}
	if !m.TradingEnabled || !m.Quote.ActivityTrusted {
		return a
	}
	a.SellEnabled = TradeCode(m.TradingStatus, "sell", m.Deadline, at) == ""
	if TradeCode(m.TradingStatus, "buy", m.Deadline, at) == "" {
		a.AvailableToBuy = m.ReserveQuantity - m.HeldForBuy
		if a.AvailableToBuy < 0 {
			a.AvailableToBuy = 0
		}
		a.BuyEnabled = a.AvailableToBuy > 0
	}
	return a
}
