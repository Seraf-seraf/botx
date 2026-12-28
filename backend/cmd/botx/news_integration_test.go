//go:build integration

package main

import (
	"encoding/json"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"
)

func TestNewsAPIAuth(t *testing.T) {
	f := paymentFixture(t)
	for _, tc := range []struct{ method, path string }{
		{"GET", "owner/bots"}, {"GET", "owner/bots/1"}, {"PATCH", "owner/bots/1/profile"},
		{"GET", "admin/bot-profiles"}, {"POST", "admin/bot-profiles/1/decision"},
		{"GET", "owner/bots/1/publications"}, {"POST", "owner/bots/1/publications"},
		{"GET", "owner/publications/1"}, {"PATCH", "owner/publications/1"}, {"POST", "owner/publications/1/submit"},
		{"GET", "admin/publications"}, {"GET", "admin/publications/1"}, {"POST", "admin/publications/1/decision"},
		{"POST", "admin/system-news"}, {"GET", "news"}, {"GET", "news/1"}, {"GET", "news/1/history"},
		{"GET", "news/bots"}, {"GET", "news/bots/1"},
		{"GET", "me/subscriptions"}, {"PUT", "me/subscriptions/1"}, {"DELETE", "me/subscriptions/1"}, {"GET", "news/requests/history"},
	} {
		f.call("", tc.method, tc.path, "", 401)
		f.call(f.player, "OPTIONS", tc.path, "", 405)
		if strings.HasPrefix(tc.path, "admin/") {
			f.call(f.player, tc.method, tc.path, "", 403)
		}
	}
	for _, path := range []string{"owner/bots/01", "owner/bots/1?userId=1", "news?botId=0", "news?feed=admin", "news?feed=all&feed=system", "news?category=bad", "news?cursor=abc", "news/requests/bad.key", "news/1/history?role=admin", "me/subscriptions?userId=2"} {
		f.get(f.player, path, 400)
	}
	for _, raw := range []string{
		`{"requestId":"x","content":{"category":"update","title":"A","body":"B","botId":"2"}}`,
		`{"requestId":"x","content":{"category":"update","title":"A","body":"B"},"source":"system"}`,
		`{"requestId":"x","content":{"category":"update","title":"A","body":"B"},"authorId":"2"}`,
		`{"requestId":"x","content":{"category":"update","title":"A","body":"B"},"roles":["admin"]}`,
		`{"requestId":"x","content":{"category":"update","title":"A","body":"B"},"botId":"2"}`,
		`{"requestId":"x","content":null}`,
		`{"requestId":"x","content":{"category":"update","title":"A","title":"B","body":"B"}}`,
		`{"RequestId":"x","content":{"category":"update","title":"A","body":"B"}}`,
	} {
		f.call(f.player, "POST", "owner/bots/1/publications", raw, 400)
	}
	f.call(f.player, "POST", "owner/bots/1/publications", strings.Repeat("x", 65537), 413)
	f.call(f.player, "PATCH", "owner/bots/1/profile", `{"requestId":"x","expectedRevision":1,"profile":{"category":"Игры","description":"А","links":""}}`, 400)
	for _, field := range []string{"telegramBotId", "ownerId", "basePriceMinor", "issuedQuantity", "username"} {
		f.call(f.player, "PATCH", "owner/bots/1/profile", `{"requestId":"x","expectedRevision":"1","profile":{"category":"Игры","description":"А","links":"","`+field+`":"2"}}`, 400)
	}
	f.get(f.player, "news/requests/x", 404)
}

func TestNewsAPIRequiredFields(t *testing.T) {
	f := paymentFixture(t)
	const create = "owner/bots/1/publications"
	const post = "owner/publications/1"
	const profile = "owner/bots/1/profile"
	f.call(f.player, "POST", create, `{"requestId":"first","content":{"category":"update","title":"До","body":"Текст"}}`, 200)
	before := f.get(f.player, post, 200)
	for _, content := range []string{
		`{"title":"После","body":"Новость"}`,
		`{"category":"update","body":"Новость"}`,
		`{"category":"update","title":"После"}`,
	} {
		f.call(f.player, "PATCH", post, `{"requestId":"edit","expectedRevision":"1","content":`+content+`}`, 400)
		f.call(f.player, "POST", create, `{"requestId":"create","content":`+content+`}`, 400)
		f.call(f.admin, "POST", "admin/system-news", `{"requestId":"team","reason":"Анонс","content":`+content+`}`, 400)
	}
	for _, value := range []string{
		`{"description":"После","category":"Игры"}`,
		`{"description":"После","links":""}`,
		`{"category":"Игры","links":""}`,
	} {
		f.call(f.player, "PATCH", profile, `{"requestId":"profile","expectedRevision":"1","profile":`+value+`}`, 400)
	}
	if !reflect.DeepEqual(before, f.get(f.player, post, 200)) {
		t.Fatal("incomplete command changed the draft or its history")
	}
	for _, key := range []string{"edit", "create", "profile"} {
		f.get(f.player, "news/requests/"+key, 404)
	}
	f.get(f.admin, "news/requests/team", 404)
	f.call(f.player, "PATCH", post, `{"requestId":"edit","expectedRevision":"1","content":{"category":"update","title":"После","body":""}}`, 200)
	f.call(f.player, "PATCH", profile, `{"requestId":"profile","expectedRevision":"1","profile":{"description":"После","category":"Игры","links":""}}`, 200)
}

func TestNewsAPIProfileAndWallet(t *testing.T) {
	f := paymentFixture(t)
	for _, path := range []string{"owner/bots", "owner/bots/1", "owner/bots/1/wallet", "owner/bots/1/rewards"} {
		f.get(f.player, path, 200)
	}
	if items := f.get(f.other, "owner/bots", 200)["items"].([]any); len(items) != 0 {
		t.Fatal(items)
	}
	f.get(f.other, "owner/bots/1", 404)
	const path = "owner/bots/1/profile"
	const cmd = `{"requestId":"profile","expectedRevision":"1","profile":{"category":"Сервисы","description":"Новые сведения","links":"https://example.org"}}`
	f.call(f.other, "PATCH", path, cmd, 404)
	r := f.call(f.player, "PATCH", path, cmd, 200)
	if !reflect.DeepEqual(r, f.get(f.player, "news/requests/profile", 200)) {
		t.Fatal(r)
	}
	q := f.get(f.admin, "admin/bot-profiles", 200)["items"].([]any)
	if len(q) != 1 || q[0].(map[string]any)["revision"] != "2" {
		t.Fatal(q)
	}
	const decision = `{"requestId":"return","expectedRevision":"2","decision":"return","reason":"Уточнить ссылку"}`
	f.call(f.admin, "POST", "admin/bot-profiles/1/decision", decision, 200)
	detail := f.get(f.player, "owner/bots/1", 200)
	if detail["profile"].(map[string]any)["description"] != "" || detail["review"].(map[string]any)["reason"] != "Уточнить ссылку" {
		t.Fatal(detail)
	}
	if !reflect.DeepEqual(r, f.call(f.player, "PATCH", path, cmd, 200)) {
		t.Fatal("lost original version")
	}
	f.call(f.player, "PATCH", path, strings.Replace(cmd, "сведения", "данные", 1), 409)
	f.call(f.player, "PATCH", path, strings.Replace(cmd, `"profile"`, `"different"`, 1), 409)
}

func TestNewsDirectory(t *testing.T) {
	f := paymentFixture(t)
	want := map[string]any{"botId": "1", "name": "service_bot", "username": "service_bot", "subscribed": false}
	if items := f.get(f.other, "news/bots?search=%40SERVICE", 200)["items"]; !reflect.DeepEqual(items, []any{want}) {
		t.Fatal("bot without posts or a listing", items)
	}
	f.call(f.other, "PUT", "me/subscriptions/1", `{"requestId":"before-posts"}`, 200)
	if row := f.get(f.player, "news/bots/1", 200); !reflect.DeepEqual(row, want) {
		t.Fatal("subscription leaked", row)
	}
	want["subscribed"] = true
	if row := f.get(f.other, "news/bots/1", 200); !reflect.DeepEqual(row, want) {
		t.Fatal(row)
	}
	f.get(f.other, "news/bots/2", 404)
	f.get(f.other, "news/bots/1?userId=1", 400)
	f.get(f.other, "news/bots?search=bad%00", 400)
	f.get(f.other, "news/bots?cursor=zero", 400)

	listed := newRatingFixture(t, 21)
	page := listed.get(listed.player, "news/bots", 200)
	if len(page["items"].([]any)) != 20 || page["nextCursor"] != "2" {
		t.Fatal(page)
	}
	items := listed.get(listed.player, "news/bots?cursor=2", 200)["items"].([]any)
	if len(items) != 1 || items[0].(map[string]any)["marketId"] != "1" {
		t.Fatal("market on second page", items)
	}
	byTicker := listed.get(listed.player, "news/bots?search=TEST21", 200)["items"].([]any)
	if len(byTicker) != 1 || byTicker[0].(map[string]any)["marketId"] != "21" {
		t.Fatal(byTicker)
	}
}

func TestNewsAPIPublication(t *testing.T) {
	f := paymentFixture(t)
	const create = "owner/bots/1/publications"
	const draft = `{"requestId":"history","content":{"category":"patchnote","version":"2.1","title":"Новость","body":"Текст"}}`
	f.call(f.other, "POST", create, draft, 404)
	f.get(f.other, create, 404)
	f.call(f.player, "POST", create, `{"requestId":"empty","content":{"category":"update","title":"","body":""}}`, 422)
	first := f.call(f.player, "POST", create, draft, 200)
	if !reflect.DeepEqual(first, f.get(f.player, "news/requests/history", 200)) {
		t.Fatal("receipt route conflicts with history")
	}
	f.get(f.other, "news/requests/history", 404)
	const path = "owner/publications/1"
	f.get(f.other, path, 404)
	f.get(f.admin, "admin/publications/1", 404)
	f.get(f.other, "news/1", 404)
	f.get(f.other, "news/1/history", 404)
	f.get(f.player, create, 200)
	const submit = `{"requestId":"submit","expectedRevision":"1"}`
	f.call(f.player, "POST", path+"/submit", submit, 200)
	f.call(f.other, "POST", path+"/submit", submit, 404)
	f.get(f.admin, "admin/publications", 200)
	pending := f.get(f.admin, "admin/publications/1", 200)
	if pending["latestRevision"] != "1" || pending["revision"] != "2" {
		t.Fatal(pending)
	}
	const approve = `{"requestId":"approve","expectedRevision":"2","reviewedRevision":"1","decision":"approve","reason":"Частное решение"}`
	f.call(f.admin, "POST", "admin/publications/1/decision", strings.Replace(approve, `"reviewedRevision":"1"`, `"reviewedRevision":"2"`, 1), 409)
	f.call(f.admin, "POST", "admin/publications/1/decision", approve, 409)
	good := strings.Replace(approve, `"requestId":"approve"`, `"requestId":"ok"`, 1)
	f.call(f.admin, "POST", "admin/publications/1/decision", good, 200)
	const edit = `{"requestId":"edit","expectedRevision":"3","content":{"category":"update","title":"Секрет","body":"Приватная версия"}}`
	f.call(f.other, "PATCH", path, edit, 404)
	f.call(f.player, "PATCH", path, edit, 200)
	if !reflect.DeepEqual(first, f.call(f.player, "POST", create, draft, 200)) {
		t.Fatal("creation replay changed")
	}
	f.call(f.player, "POST", create, strings.Replace(draft, "Текст", "Другое", 1), 409)
	f.get(f.admin, "admin/publications/1", 404)
	detail := f.get(f.player, path, 200)
	if len(detail["history"].(map[string]any)["items"].([]any)) != 4 {
		t.Fatal(detail)
	}
	for _, path := range []string{"news?feed=all&botId=1&category=patchnote", "news/1", "news/1/history"} {
		raw, err := json.Marshal(f.get(f.other, path, 200))
		if err != nil || !strings.Contains(string(raw), "Новость") {
			t.Fatal(path, string(raw), err)
		}
		for _, private := range []string{"Частное решение", "Приватная версия", "Секрет", "draft", "actorId", "reason"} {
			if strings.Contains(string(raw), private) {
				t.Fatal(path, private, string(raw))
			}
		}
	}
	f.config.Auth.AdminTelegramIDs = nil
	f.handler = appHandlerWithClock(f.config, f.db, fakeToken, f.clock)
	f.get(f.admin, "news/requests/ok", 403)
	f.call(f.admin, "POST", "admin/publications/1/decision", good, 403)
}

func TestNewsAPISubscriptionsAndSystem(t *testing.T) {
	f := paymentFixture(t)
	f.call(f.other, "PUT", "me/subscriptions/1", `{"requestId":"add"}`, 200)
	if items := f.get(f.other, "me/subscriptions", 200)["items"].([]any); len(items) != 1 {
		t.Fatal(items)
	}
	f.call(f.other, "DELETE", "me/subscriptions/1", `{"requestId":"remove"}`, 200)
	if items := f.get(f.other, "me/subscriptions", 200)["items"].([]any); len(items) != 0 {
		t.Fatal(items)
	}
	f.call(f.admin, "POST", "admin/system-news", `{"requestId":"spoof","content":{"category":"update","title":"A","body":"B"},"reason":"Тест","botId":"1"}`, 400)
	f.call(f.admin, "POST", "admin/system-news", `{"requestId":"system","content":{"category":"update","title":"A","body":"B"},"reason":"Тест"}`, 200)
	post := f.get(f.other, "news?feed=system", 200)["items"].([]any)[0].(map[string]any)
	if post["authorName"] != "Команда BOTX" || post["source"] != "system" || post["botId"] != nil {
		t.Fatal(post)
	}
}

func TestNewsAPIConcurrentSave(t *testing.T) {
	f := paymentFixture(t)
	f.call(f.player, "POST", "owner/bots/1/publications", `{"requestId":"create","content":{"category":"update","title":"Первая","body":"Текст"}}`, 200)
	start := make(chan struct{})
	done := make(chan *httptest.ResponseRecorder, 2)
	const path = "owner/publications/1"
	for _, title := range []string{"Вторая", "Третья"} {
		body := `{"requestId":"save","expectedRevision":"1","content":{"category":"update","title":"` + title + `","body":"Текст"}}`
		req := httptest.NewRequestWithContext(t.Context(), "PATCH", "/api/v1/"+path, strings.NewReader(body))
		req.Header.Set("Authorization", "Bearer "+f.player)
		req.Header.Set("Content-Type", "application/json")
		go func() {
			<-start
			w := httptest.NewRecorder()
			f.handler.ServeHTTP(w, req)
			done <- w
		}()
	}
	close(start)
	a, b := <-done, <-done
	if a.Code != 200 {
		a, b = b, a
	}
	var saved map[string]any
	if a.Code != 200 || b.Code != 409 || !strings.Contains(b.Body.String(), "idempotency_conflict") || json.Unmarshal(a.Body.Bytes(), &saved) != nil {
		t.Fatal(a.Code, b.Code, a.Body, b.Body)
	}
	receipt := f.get(f.player, "news/requests/save", 200)
	detail := f.get(f.player, path, 200)
	if !reflect.DeepEqual(saved, receipt) || detail["revision"] != "2" || !reflect.DeepEqual(detail["draft"], saved["publication"].(map[string]any)["draft"]) {
		t.Fatal(detail, receipt)
	}
}

func TestNewsAPIMissingContent(t *testing.T) {
	f := paymentFixture(t)
	f.call(f.admin, "POST", "admin/system-news", `{"requestId":"missing","reason":"Нет материала"}`, 400)
	f.get(f.admin, "news/requests/missing", 404)
}
