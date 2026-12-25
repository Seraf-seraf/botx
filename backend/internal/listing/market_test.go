package listing

import (
	"math"
	"strings"
	"testing"
)

func TestIssueAmountBoundaries(t *testing.T) {
	for _, tc := range []struct {
		price, quantity string
		wantCap         int64
	}{
		{"1", "1", 1},
		{"10000", "10000", 100000000},
		{"9223372036854775807", "1", math.MaxInt64},
		{"1", "9223372036854775807", math.MaxInt64},
		{"3037000499", "3037000499", 9223372030926249001},
		{"3037000500", "3037000500", 0},
		{"9223372036854775808", "1", 0},
		{"1", "9223372036854775808", 0},
		{"9223372036854775807", "2", 0},
		{"0", "10000", 0},
		{"10000", "0", 0},
		{"", "1", 0},
	} {
		p, q, ok := issueAmounts(tc.price, tc.quantity)
		if ok != (tc.wantCap != 0) {
			t.Fatalf("%s × %s: valid=%t", tc.price, tc.quantity, ok)
		}
		if ok {
			cap, err := p.Mul(q)
			if err != nil || int64(cap) != tc.wantCap {
				t.Errorf("%s × %s = %d, %v", tc.price, tc.quantity, cap, err)
			}
		}
	}
}

func TestNormalizeModerationFields(t *testing.T) {
	in := ModerationDecision{Decision: " approve ", Reason: " проверено ", Ticker: " exP7 ", BasePriceMinor: " 00045 ", IssuedQuantity: "030"}
	want := ModerationDecision{Decision: "approve", Reason: "проверено", Ticker: "EXP7", BasePriceMinor: "45", IssuedQuantity: "30"}
	got, err := normalizedModeration(in)
	if err != nil || got != want {
		t.Fatal(got, err)
	}
	for _, raw := range []string{"-1", "+1", "10.0", "1e6", "５", "1 2"} {
		in.BasePriceMinor, in.IssuedQuantity = raw, "1"
		if _, err := normalizedModeration(in); err != ErrInvalid {
			t.Errorf("price %q: %v", raw, err)
		}
		in.BasePriceMinor, in.IssuedQuantity = "1", raw
		if _, err := normalizedModeration(in); err != ErrInvalid {
			t.Errorf("quantity %q: %v", raw, err)
		}
	}
	for _, ticker := range []string{"Q", "abC7", strings.Repeat("z", 16), "", "7ABC", "a_b", strings.Repeat("z", 17), "ıd", "ſold", "БОТ"} {
		got, err := normalizedModeration(ModerationDecision{Ticker: ticker})
		if err != nil {
			t.Fatal(err)
		}
		switch ticker {
		case "Q", "abC7", strings.Repeat("z", 16):
			if !tickerPattern.MatchString(got.Ticker) || got.Ticker != strings.ToUpper(ticker) {
				t.Errorf("valid ticker %q normalized to %q", ticker, got.Ticker)
			}
		default:
			if tickerPattern.MatchString(got.Ticker) {
				t.Errorf("invalid ticker %q became %q", ticker, got.Ticker)
			}
		}
	}
	for _, bad := range []ModerationDecision{{Reason: "\x00"}, {Ticker: "\xff"}, {IssuedQuantity: "1\x00"}} {
		if _, err := normalizedModeration(bad); err != ErrInvalid {
			t.Errorf("bad encoding accepted: %#v", bad)
		}
	}
}
