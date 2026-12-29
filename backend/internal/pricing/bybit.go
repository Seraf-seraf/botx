package pricing

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"math/big"
	"net/http"
	"regexp"
	"time"
)

const (
	// SourceInterval is the UTC slot for a complete Bybit ticker pair.
	SourceInterval   = 30 * time.Second
	pairDeadline     = 5 * time.Second
	maxResponseBytes = 64 << 10
	maxPercentBytes  = 128
)

var (
	// The local E2E binary can link against a loopback fixture.
	bybitURL       = "https://api.bybit.com"
	percentPattern = regexp.MustCompile(`^-?[0-9]+(\.[0-9]+)?$`)
	errTicker      = errors.New("invalid Bybit ticker")
	errTimestamp   = errors.New("invalid Bybit timestamp")
)

type ticker struct {
	value *big.Rat
	at    time.Time
}

type tickerPair struct{ btc, gram ticker }

func fetchPair(ctx context.Context, endpoint string, start time.Time) (tickerPair, error) {
	ctx, cancel := context.WithTimeout(ctx, pairDeadline)
	defer cancel()
	client := &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	btc, err := fetchTicker(ctx, client, endpoint, "BTCUSDT", start)
	if err != nil {
		return tickerPair{}, err
	}
	gram, err := fetchTicker(ctx, client, endpoint, "GRAMUSDT", start)
	if err != nil {
		return tickerPair{}, err
	}
	return tickerPair{btc, gram}, nil
}

func fetchTicker(ctx context.Context, client *http.Client, endpoint, symbol string, start time.Time) (ticker, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint+"/v5/market/tickers?category=spot&symbol="+symbol, nil)
	if err != nil {
		return ticker{}, err
	}
	res, err := client.Do(req)
	if err != nil {
		return ticker{}, err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return ticker{}, errTicker
	}
	data, err := io.ReadAll(io.LimitReader(res.Body, maxResponseBytes+1))
	if err != nil {
		return ticker{}, err
	}
	var payload struct {
		Code   *int  `json:"retCode"`
		Time   int64 `json:"time"`
		Result struct {
			Category string `json:"category"`
			List     []struct {
				Symbol  string `json:"symbol"`
				Percent string `json:"price24hPcnt"`
			} `json:"list"`
		} `json:"result"`
	}
	if len(data) > maxResponseBytes || json.Unmarshal(data, &payload) != nil || payload.Code == nil || *payload.Code != 0 ||
		payload.Result.Category != "spot" || len(payload.Result.List) != 1 {
		return ticker{}, errTicker
	}
	entry := payload.Result.List[0]
	if entry.Symbol != symbol || len(entry.Percent) > maxPercentBytes || !percentPattern.MatchString(entry.Percent) {
		return ticker{}, errTicker
	}
	v, ok := new(big.Rat).SetString(entry.Percent)
	if !ok {
		return ticker{}, errTicker
	}
	at := time.UnixMilli(payload.Time).UTC()
	if payload.Time <= 0 || !at.Truncate(SourceInterval).Equal(start.Truncate(SourceInterval)) ||
		at.Before(start.Add(-pairDeadline)) || at.After(start.Add(pairDeadline)) {
		return ticker{}, errTimestamp
	}
	return ticker{v, at}, nil
}
