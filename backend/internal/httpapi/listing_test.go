package httpapi

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

const sampleKey = "01234567-89ab-4cde-8f01-23456789abcd"

func TestListingJSON(t *testing.T) {
	const create = `{"requestId":"` + sampleKey + `","draft":`
	const update = `{"requestId":"` + sampleKey + `","expectedRevision":"1"`
	if _, err := decodeListing(ownerListings, []byte(create+`{}}`)); err != nil {
		t.Fatal(err)
	}
	for _, suffix := range []string{
		`null}`, `[]}`, `{"contact":null}}`, `{"name":"a","name":"b"}}`, `{"Name":"a"}}`, `{"name":1}}`,
		`{},"ownerId":"7"}`, `{"telegramBotId":"77"}}`, `{"status":"verified"}}`, `{},"roles":["admin"]}`,
		`{},"requestId":"` + sampleKey + `"}`, `{},"expectedRevision":"0"}`, `{}}{}`, `{"name":"\uD800"}}`,
		"{\"name\":\"\xff\"}}",
	} {
		if _, err := decodeListing(ownerListings, []byte(create+suffix)); err == nil {
			t.Errorf("accepted draft suffix %q", suffix)
		}
	}
	for _, s := range []string{`{}`, `null`, `{"requestId":"` + sampleKey + `"}`, update + `,"draft":{}}`, update + `,"Moderator":"5"}`} {
		if _, err := decodeListing(ownerSubmit, []byte(s)); err == nil {
			t.Errorf("accepted submission %s", s)
		}
	}
	for _, revision := range []string{`1`, `"+1"`, `"01"`, `"1.0"`, `"10e1"`, `"9223372036854775808"`, `null`, `"0"`, `"-1"`} {
		raw := strings.Replace(update+"}", `"1"`, revision, 1)
		if _, err := decodeListing(ownerSubmit, []byte(raw)); err == nil {
			t.Errorf("accepted revision %s", revision)
		}
	}
	for _, suffix := range []string{
		`,"decision":"failed","reason":"x","telegramBotId":"1"}`,
		`,"decision":"verified","reason":"x","username":"bot"}`,
		`,"decision":"verified","reason":"x","username":"bot","telegramBotId":111}`,
		`,"decision":"verified","reason":"x","username":"bot","telegramBotId":"1.0"}`,
	} {
		if _, err := decodeListing(adminVerification, []byte(update+suffix)); err == nil {
			t.Errorf("accepted verification %s", suffix)
		}
	}
	for _, suffix := range []string{
		`,"decision":"reject","reason":"x","ticker":""}`,
		`,"decision":"approve","reason":"x"}`,
		`,"decision":"approve","ticker":"ABC","basePriceMinor":100,"issuedQuantity":"1"}`,
		`,"decision":"approve","ticker":"ABC","basePriceMinor":"100","issuedQuantity":"9223372036854775808"}`,
	} {
		if _, err := decodeListing(adminDecision, []byte(update+suffix)); err == nil {
			t.Errorf("accepted decision %s", suffix)
		}
	}
	for route, suffix := range map[string]string{
		adminVerification: `,"decision":"failed","reason":"x"}`,
		adminDecision:     `,"decision":"return","reason":"x"}`,
		ownerSubmit:       "}",
	} {
		if _, err := decodeListing(route, []byte(update+suffix)); err != nil {
			t.Errorf("%s: %v", route, err)
		}
	}
}

func TestListingTransport(t *testing.T) {
	mux := http.NewServeMux()
	RegisterListing(mux, nil, nil)
	for _, test := range []struct {
		method, path string
		want         int
	}{
		{"DELETE", ownerListings, 405}, {"PUT", adminListings + "/1", 405},
		{"GET", ownerListings, 401}, {"POST", adminListings + "/1/decision", 401},
		{"GET", "/api/v1/listing/requests/" + sampleKey, 401},
	} {
		r := httptest.NewRequest(test.method, test.path, nil)
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, r)
		if w.Code != test.want || w.Header().Get("Cache-Control") != "no-store" || (w.Code == 405 && w.Header().Get("Allow") == "") {
			t.Errorf("%s %s: %d %+v", test.method, test.path, w.Code, w.Header())
		}
	}
}
