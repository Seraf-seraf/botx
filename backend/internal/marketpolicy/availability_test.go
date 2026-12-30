package marketpolicy

import (
	"testing"
	"time"
)

func TestTradingEnabled(t *testing.T) {
	for _, tt := range []struct {
		reserve, enabled, limitAllows, want bool
	}{
		{true, true, true, true},
		{false, true, true, false},
		{true, false, true, false},
		{true, true, false, false},
	} {
		if got := TradingEnabled(tt.reserve, tt.enabled, tt.limitAllows); got != tt.want {
			t.Errorf("TradingEnabled(%t, %t, %t) = %t, want %t", tt.reserve, tt.enabled, tt.limitAllows, got, tt.want)
		}
	}
}

func TestAvailability(t *testing.T) {
	const (
		issued = 42
		held   = 3
	)
	at := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	q := &Quote{AsOf: at, SourceStatus: "fresh", ActivityTrusted: true}
	untrusted := &Quote{AsOf: at, SourceStatus: "fresh"}
	closed := Availability{Status: "open", DataStatus: "fresh"}
	for _, tt := range []struct {
		name    string
		status  string
		enabled bool
		reserve int64
		quote   *Quote
		want    Availability
	}{
		{"unpublished", "awaiting_open", true, issued, nil, Availability{Status: "awaiting_open"}},
		{"untrusted", "listed", true, issued - held, untrusted, Availability{Status: "open", DataStatus: "untrusted"}},
		{"disabled", "listed", false, issued - held, q, closed},
		{"suspended", "suspended", true, issued - held, q, closed},
		{"delisted", "delisted", true, issued - held, q, closed},
		{"exhausted", "listed", true, 0, q, Availability{Status: "open", DataStatus: "fresh", SellEnabled: true}},
		{"listed", "listed", true, issued - held, q, Availability{Status: "open", DataStatus: "fresh", BuyEnabled: true, SellEnabled: true, AvailableToBuy: 39}},
	} {
		t.Run(tt.name, func(t *testing.T) {
			m := Market{TradingStatus: tt.status, TradingEnabled: tt.enabled, ReserveQuantity: tt.reserve, Quote: tt.quote}
			got := m.Availability(at, 30*time.Second, 30*time.Second)
			if got != tt.want || got.TradingEnabled() != (tt.want.BuyEnabled || tt.want.SellEnabled) {
				t.Errorf("availability = %+v, want %+v", got, tt.want)
			}
		})
	}
}

func TestAvailabilityAccountsForActiveQuotes(t *testing.T) {
	at := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	m := Market{TradingStatus: "listed", TradingEnabled: true, ReserveQuantity: 39,
		HeldForBuy: 4, AvailableToSell: 7,
		Quote: &Quote{AsOf: at, SourceStatus: "fresh", ActivityTrusted: true}}
	got := m.Availability(at, 30*time.Second, 30*time.Second)
	want := Availability{Status: "open", DataStatus: "fresh", BuyEnabled: true, SellEnabled: true,
		HeldForBuy: 4, AvailableToBuy: 35, AvailableToSell: 7}
	if got != want {
		t.Fatalf("availability with active quotes = %+v, want %+v", got, want)
	}
	m.HeldForBuy = 40
	got = m.Availability(at, 30*time.Second, 30*time.Second)
	if got.AvailableToBuy != 0 || got.BuyEnabled {
		t.Fatalf("active quote holds exceeded reserve: %+v", got)
	}
}

func TestSellOnlyDeadline(t *testing.T) {
	deadline := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	m := Market{TradingStatus: "sell_only", TradingEnabled: true, ReserveQuantity: 39,
		Quote: &Quote{AsOf: deadline.Add(-time.Second), SourceStatus: "fresh", ActivityTrusted: true}}
	for _, tt := range []struct {
		deadline          *time.Time
		at                time.Time
		buyCode, sellCode string
	}{
		{&deadline, deadline.Add(-time.Microsecond), "sell_only", ""},
		{&deadline, deadline, "market_closed", "market_closed"},
		{&deadline, deadline.Add(time.Microsecond), "market_closed", "market_closed"},
		{nil, deadline.Add(-time.Second), "market_closed", "market_closed"},
	} {
		m.Deadline = tt.deadline
		got := m.Availability(tt.at, 30*time.Second, 30*time.Second)
		if got.BuyEnabled || got.AvailableToBuy != 0 || got.SellEnabled != (tt.sellCode == "") {
			t.Errorf("availability at %s with deadline %v = %+v", tt.at, tt.deadline, got)
		}
		for side, want := range map[string]string{"buy": tt.buyCode, "sell": tt.sellCode} {
			if code := TradeCode(m.TradingStatus, side, tt.deadline, tt.at); code != want {
				t.Errorf("%s at %s with deadline %v = %q, want %q", side, tt.at, tt.deadline, code, want)
			}
		}
	}
	if code := TradeCode("suspended", "sell", nil, deadline); code != "market_suspended" {
		t.Errorf("suspended sale = %q", code)
	}
}

func TestQuoteFreshness(t *testing.T) {
	const (
		freshFor = 10 * time.Second
		slot     = 30 * time.Second
	)
	start := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	for _, tt := range []struct {
		source   string
		asOf, at time.Time
		want     string
	}{
		{"fresh", start, start.Add(freshFor - time.Nanosecond), "fresh"},
		{"fresh", start, start.Add(freshFor), "stale"},
		{"fresh", start.Add(slot - time.Second), start.Add(slot), "stale"},
		{"stale", start, start, "stale"},
		{"unavailable", start, start.Add(slot), "unavailable"},
	} {
		m := Market{TradingStatus: "listed", TradingEnabled: true, ReserveQuantity: 1,
			Quote: &Quote{AsOf: tt.asOf, SourceStatus: tt.source, ActivityTrusted: true}}
		got := m.Availability(tt.at, freshFor, slot)
		if got.DataStatus != tt.want || !got.BuyEnabled || !got.SellEnabled {
			t.Errorf("%s from %s at %s: got %+v, want %s and both sides", tt.source, tt.asOf, tt.at, got, tt.want)
		}
	}
}
