package telegram

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"net/url"
	"strings"
	"testing"
	"time"
)

// Fixed vector calculated independently with Python hmac.digest.
const fields = "auth_date=1700000000&query_id=a%2Bb&signature=extra&user=%7B%22id%22%3A4294967297%2C%22username%22%3A%22%D0%AE%D0%B7%D0%B5%D1%80%22%7D"
const digest = "8da97178832c1f2abbeb69927a0641f4dde0a54ee0f277d242833de08b54e31e"

func TestVerify(t *testing.T) {
	now := time.Unix(1700000000, 0)
	raw := fields + "&hash=" + digest
	const age = 5 * time.Minute
	for _, s := range []string{raw, "hash=" + digest + "&" + fields} {
		v, err := Verify(s, "test-token", now.Add(age-time.Nanosecond), age)
		if err != nil || v.ID != 4294967297 || v.Username == nil || *v.Username != "Юзер" || !v.AuthDate.Equal(now) || hex.EncodeToString(v.Hash[:]) != digest {
			t.Fatal("bad vector", err)
		}
	}
	for _, delta := range []time.Duration{-1, age, age + 1} {
		if _, err := Verify(raw, "test-token", now.Add(delta), age); err != ErrInvalid {
			t.Fatal(delta)
		}
	}
	if _, err := Verify(raw, "other", now, age); err != ErrInvalid {
		t.Fatal("token")
	}
	for _, s := range []string{fields, raw + "0", raw + "&user=x", raw + "&hash=" + digest, raw + "&x=%xx", raw + "&=test", strings.Replace(raw, "4294967297", "2", 1), strings.Replace(raw, "a%2Bb", "a+b", 1)} {
		if _, err := Verify(s, "test-token", now, age); err != ErrInvalid {
			t.Fatal("accepted invalid data")
		}
	}
}
func TestUser(t *testing.T) {
	for _, u := range []string{`{"id":1}`, `{"id":1,"is_bot":true}`, `{"id":1.2}`, `{"id":-1}`, `{"id":0}`, `{"id":"1"}`, `{}`, ""} {
		key := hmac.New(sha256.New, []byte("WebAppData"))
		key.Write([]byte("token"))
		mac := hmac.New(sha256.New, key.Sum(nil))
		mac.Write([]byte("auth_date=100\nuser=" + u))
		s := "auth_date=100&user=" + url.QueryEscape(u) + "&hash=" + hex.EncodeToString(mac.Sum(nil))
		v, err := Verify(s, "token", time.Unix(100, 0), time.Minute)
		if (err == nil) != (u == `{"id":1}`) || v.Username != nil {
			t.Fatal(u)
		}
	}
}
