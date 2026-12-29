package pricing

import (
	"context"
	"errors"
	"fmt"
	"math/big"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func sourceTime() time.Time { return time.Date(2026, 12, 27, 13, 16, 30, 0, time.UTC) }

func response(symbol, value string, at time.Time) string {
	return fmt.Sprintf(`{"retCode":0,"time":%d,"result":{"category":"spot","list":[{"symbol":%q,"price24hPcnt":%q}]}}`, at.UnixMilli(), symbol, value)
}

func TestBybitSpotPair(t *testing.T) {
	now := sourceTime()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		query := r.URL.Query()
		symbol := query.Get("symbol")
		if r.Method != "GET" || r.URL.Path != "/v5/market/tickers" || query.Get("category") != "spot" || len(query) != 2 || r.Header.Get("Authorization") != "" {
			t.Error("unexpected request", r.URL)
		}
		switch symbol {
		case "BTCUSDT":
			fmt.Fprint(w, response(symbol, "0.05", now))
		case "GRAMUSDT":
			fmt.Fprint(w, response(symbol, "-0.02", now.Add(time.Millisecond)))
		default:
			t.Error("unexpected symbol", symbol)
		}
	}))
	defer server.Close()
	p, err := fetchPair(t.Context(), server.URL, now)
	if err != nil || p.btc.at != now || p.gram.at != now.Add(time.Millisecond) || cryptoFactor(p.btc.value, p.gram.value).Cmp(big.NewRat(10005, 10000)) != 0 {
		t.Fatal(p, err)
	}
}

func TestBybitBadSecondResponseDiscardsFirst(t *testing.T) {
	now := sourceTime()
	good := response("GRAMUSDT", "-0.02", now)
	for name, body := range map[string]string{
		"missing":        `{"retCode":0,"result":{"category":"spot","list":[]}}`,
		"missing code":   strings.Replace(good, `"retCode":0,`, "", 1),
		"error code":     strings.Replace(good, `"retCode":0`, `"retCode":99`, 1),
		"wrong category": strings.Replace(good, "spot", "linear", 1),
		"wrong symbol":   strings.Replace(good, "GRAMUSDT", "TONUSDT", 1),
		"nonfinite":      strings.Replace(good, "-0.02", "NaN", 1),
		"not decimal":    strings.Replace(good, "-0.02", "1/2", 1),
		"no value":       strings.Replace(good, "-0.02", "", 1),
		"previous slot":  response("GRAMUSDT", "-0.02", now.Add(-SourceInterval)),
		"future":         response("GRAMUSDT", "-0.02", now.Add(SourceInterval)),
		"trailing JSON":  good + "{}",
		"HTTP":           good,
	} {
		t.Run(name, func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Query().Get("symbol") == "BTCUSDT" {
					fmt.Fprint(w, response("BTCUSDT", "0.05", now))
					return
				}
				if name == "HTTP" {
					w.WriteHeader(http.StatusBadGateway)
				}
				fmt.Fprint(w, body)
			}))
			defer server.Close()
			if p, err := fetchPair(t.Context(), server.URL, now); err == nil || p.btc.value != nil || p.gram.value != nil {
				t.Fatal("published incomplete pair", p, err)
			}
		})
	}
}

func TestBybitDeadlineAndCancellation(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		<-r.Context().Done()
	}))
	defer server.Close()
	ctx, cancel := context.WithTimeout(t.Context(), 50*time.Millisecond)
	defer cancel()
	if _, err := fetchPair(ctx, server.URL, sourceTime()); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatal("deadline lost", err)
	}
	ctx, stop := context.WithCancel(t.Context())
	stop()
	if _, err := fetchPair(ctx, server.URL, sourceTime()); !errors.Is(err, context.Canceled) {
		t.Fatal("cancellation lost", err)
	}
}
