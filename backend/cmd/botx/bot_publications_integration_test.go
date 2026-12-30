//go:build integration

package main

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"
)

const maxPublicationBodyBytes = 64 << 10

func TestBotPublicationHTTPAndMCP(t *testing.T) {
	f := paymentFixture(t)
	call := botHTTP(f)

	ownerDraft := f.call(f.player, "POST", owner1+"publications", `{"requestId":"owner_draft","content":{"category":"update","title":"Owner title","body":"Owner body"}}`, 200)
	ownerPublication, ok := ownerDraft["publication"].(map[string]any)
	if !ok {
		t.Fatal("owner draft response has no publication")
	}
	publicationID := ownerPublication["publicationId"].(string)

	key := issueTestKey(f, f.player, owner1, ` ["history"] `)
	call(key, "GET", "publications", "", 403)
	f.call(f.player, "PATCH", owner1+"connections/1", `{"requestId":"grant_publications","expectedRevision":"1","scopes":["publications"]}`, 200)
	list := call(key, "GET", "publications", "", 200)
	items, ok := list["items"].([]any)
	if !ok || len(items) != 1 || items[0].(map[string]any)["publicationId"] != publicationID {
		t.Fatal("bot cannot see the owner's draft", list)
	}
	detail := call(key, "GET", "publications/"+publicationID, "", 200)
	if detail["status"] != "draft" || detail["draft"].(map[string]any)["title"] != "Owner title" {
		t.Fatal("bot received an unexpected owner draft", detail)
	}

	updated := call(key, "PATCH", "publications/"+publicationID,
		fmt.Sprintf(`{"requestId":"bot_edit","expectedRevision":%q,"content":{"category":"update","title":"Bot title","body":"Bot body"}}`, detail["revision"]), 200)
	updateReceipt := updated["publication"].(map[string]any)
	f.call(f.player, "PATCH", "owner/publications/"+publicationID,
		fmt.Sprintf(`{"requestId":"owner_edit","expectedRevision":%q,"content":{"category":"update","title":"Owner revised title","body":"Owner revised body"}}`, updateReceipt["revision"]), 200)

	issuer := httptest.NewServer(f.handler)
	t.Cleanup(issuer.Close)
	mcpList := callAgent(t, issuer.URL, "bot", key, "list_publications", map[string]any{}, false)
	if got := mcpList["items"].([]any); len(got) != 1 || got[0].(map[string]any)["publicationId"] != publicationID {
		t.Fatal("MCP did not list the owner's draft", mcpList)
	}
	mcpView := callAgent(t, issuer.URL, "bot", key, "get_publication", map[string]any{"publicationId": publicationID}, false)
	if mcpView["draft"].(map[string]any)["title"] != "Owner revised title" {
		t.Fatal("MCP did not read the owner's latest revision", mcpView)
	}
	mcpUpdateReceipt := callAgent(t, issuer.URL, "bot", key, "get_publication_request", map[string]any{"requestId": "bot_edit"}, false)
	if !reflect.DeepEqual(mcpUpdateReceipt, updated) {
		t.Fatal("HTTP operation receipt changed when recovered through MCP")
	}
	call(key, "POST", "publications/"+publicationID+"/submit",
		fmt.Sprintf(`{"requestId":"stale_submit","expectedRevision":%q}`, updateReceipt["revision"]), 409)

	submitBody := fmt.Sprintf(`{"requestId":"mcp_submit","expectedRevision":%q}`, mcpView["revision"])
	submitted := callAgent(t, issuer.URL, "bot", key, "submit_publication", map[string]any{
		"publicationId": publicationID, "requestId": "mcp_submit", "expectedRevision": mcpView["revision"],
	}, false)
	if submitted["status"] != "confirmed" || submitted["publication"].(map[string]any)["status"] != "in_review" {
		t.Fatal("MCP did not submit the current owner revision", submitted)
	}
	if replay := call(key, "POST", "publications/"+publicationID+"/submit", submitBody, 200); !reflect.DeepEqual(replay, submitted) {
		t.Fatal("MCP submit replayed as a new HTTP operation")
	}

	created := callAgent(t, issuer.URL, "bot", key, "create_publication", map[string]any{
		"requestId": "mcp_create", "content": map[string]any{"category": "update", "title": "MCP title", "body": "MCP body"},
	}, false)
	createdPublication := created["publication"].(map[string]any)
	createdID := createdPublication["publicationId"].(string)
	if created["kind"] != "publication_create" || createdPublication["status"] != "draft" {
		t.Fatal("MCP create returned an unexpected receipt", created)
	}
	createBody := `{"requestId":"mcp_create","content":{"category":"update","title":"MCP title","body":"MCP body"}}`
	if replay := call(key, "POST", "publications", createBody, 200); !reflect.DeepEqual(replay, created) {
		t.Fatal("MCP creation replayed as a new HTTP operation")
	}
	mcpDraft := callAgent(t, issuer.URL, "bot", key, "get_publication", map[string]any{"publicationId": createdID}, false)
	updateBody := fmt.Sprintf(`{"requestId":"mcp_update","expectedRevision":%q,"content":{"category":"update","title":"MCP revised title","body":"MCP revised body"}}`, mcpDraft["revision"])
	mcpUpdated := callAgent(t, issuer.URL, "bot", key, "update_publication", map[string]any{
		"publicationId": createdID, "requestId": "mcp_update", "expectedRevision": mcpDraft["revision"],
		"content": map[string]any{"category": "update", "title": "MCP revised title", "body": "MCP revised body"},
	}, false)
	if mcpUpdated["kind"] != "publication_save" || mcpUpdated["publication"].(map[string]any)["draft"].(map[string]any)["title"] != "MCP revised title" {
		t.Fatal("MCP did not save the requested revision", mcpUpdated)
	}
	if replay := call(key, "PATCH", "publications/"+createdID, updateBody, 200); !reflect.DeepEqual(replay, mcpUpdated) {
		t.Fatal("MCP update replayed as a new HTTP operation")
	}
	request := callAgent(t, issuer.URL, "bot", key, "get_publication_request", map[string]any{"requestId": "mcp_create"}, false)
	if request["kind"] != "publication_create" || request["publication"].(map[string]any)["publicationId"] != createdID {
		t.Fatal("MCP did not return the saved creation receipt", request)
	}
	request = callAgent(t, issuer.URL, "bot", key, "get_publication_request", map[string]any{"requestId": "mcp_update"}, false)
	if request["kind"] != "publication_save" || request["publication"].(map[string]any)["publicationId"] != createdID {
		t.Fatal("MCP did not return the saved update receipt", request)
	}
	list = call(key, "GET", "publications", "", 200)
	if got := list["items"].([]any); len(got) != 2 {
		t.Fatal("HTTP and MCP did not share the publication list", list)
	}
	tooLarge := strings.Repeat("x", maxPublicationBodyBytes+1)
	rejected := callAgent(t, issuer.URL, "bot", key, "create_publication", map[string]any{
		"requestId": "mcp_too_large", "content": map[string]any{"category": "update", "title": "Large", "body": tooLarge},
	}, true)
	if rejected["code"] != "invalid_request" {
		t.Fatal("MCP accepted a publication body beyond the HTTP limit", rejected)
	}
}

func TestBotPublicationHTTPRequestBoundaries(t *testing.T) {
	f := paymentFixture(t)
	key := issueTestKey(f, f.player, owner1, ` ["publications"] `)
	server := httptest.NewServer(f.handler)
	t.Cleanup(server.Close)
	request := func(method, path, contentType, body string, want int, code string) {
		t.Helper()
		r, err := http.NewRequestWithContext(t.Context(), method, server.URL+"/api/bot/v1/"+path, strings.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		r.Header.Set("Authorization", "Bearer "+key)
		r.Header.Set("Content-Type", contentType)
		resp, err := server.Client().Do(r)
		if err != nil {
			t.Fatal("publication request failed")
		}
		defer resp.Body.Close()
		raw, err := io.ReadAll(resp.Body)
		if err != nil {
			t.Fatal("could not read publication response")
		}
		var result map[string]any
		if resp.StatusCode != want || json.Unmarshal(raw, &result) != nil || result["code"] != code {
			t.Fatalf("%s %s returned %d and an invalid error response", method, path, resp.StatusCode)
		}
	}
	request("POST", "publications", "text/plain", `{}`, 415, "unsupported_media_type")
	request("POST", "publications", "application/json", strings.Repeat(" ", maxPublicationBodyBytes+1), 413, "payload_too_large")
	request("POST", "publications", "application/json", `{`, 400, "invalid_request")
	request("GET", "publications?unexpected=1", "application/json", "", 400, "invalid_request")
	request("GET", "publications/0", "application/json", "", 400, "invalid_request")

	r, err := http.NewRequestWithContext(t.Context(), http.MethodDelete, server.URL+"/api/bot/v1/publications", nil)
	if err != nil {
		t.Fatal(err)
	}
	r.Header.Set("Authorization", "Bearer "+key)
	resp, err := server.Client().Do(r)
	if err != nil {
		t.Fatal("publication method check failed")
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusMethodNotAllowed || resp.Header.Get("Allow") != "GET, POST" {
		t.Fatal("publication collection returned an invalid Allow header")
	}
}

func TestBotPublicationIncompleteSubmit(t *testing.T) {
	f := paymentFixture(t)
	key := issueTestKey(f, f.player, owner1, ` ["publications"] `)
	call := botHTTP(f)
	created := call(key, "POST", "publications", `{"requestId":"partial_create","content":{"category":"update","title":"Title only","body":""}}`, 200)
	publication := created["publication"].(map[string]any)
	publicationID := publication["publicationId"].(string)
	rejected := call(key, "POST", "publications/"+publicationID+"/submit",
		fmt.Sprintf(`{"requestId":"partial_submit","expectedRevision":%q}`, publication["revision"]), 422)
	if rejected["status"] != "rejected" || rejected["code"] != "invalid_content" {
		t.Fatal("incomplete content was not rejected by submit", rejected)
	}
	stored := call(key, "GET", "publication-requests/partial_submit", "", 200)
	if stored["status"] != "rejected" || stored["code"] != "invalid_content" {
		t.Fatal("saved content rejection could not be recovered", stored)
	}
}

func TestBotPublicationPaginationAndBotIsolation(t *testing.T) {
	f := paymentFixture(t)
	call := botHTTP(f)
	key := issueTestKey(f, f.player, owner1, ` ["publications"] `)
	for i := 0; i < 21; i++ {
		body := fmt.Sprintf(`{"requestId":"page_%02d","content":{"category":"update","title":"Page %02d","body":"Text"}}`, i, i)
		call(key, "POST", "publications", body, 200)
	}
	if _, err := f.db.Exec(t.Context(), `INSERT INTO bots(telegram_id,owner_user_id,username) VALUES(901,1,'second_bot')`); err != nil {
		t.Fatal("could not create the second bot fixture")
	}
	other := f.call(f.player, "POST", "owner/bots/2/publications", `{"requestId":"other_draft","content":{"category":"update","title":"Other bot","body":"Private"}}`, 200)
	otherID := other["publication"].(map[string]any)["publicationId"].(string)
	call(key, "GET", "publications/"+otherID, "", 404)
	first := call(key, "GET", "publications", "", 200)
	firstItems := first["items"].([]any)
	if len(firstItems) != 20 || first["nextCursor"] == nil || first["nextCursor"] == "" {
		t.Fatal("first publication page is incomplete", first)
	}
	second := call(key, "GET", "publications?cursor="+first["nextCursor"].(string), "", 200)
	secondItems := second["items"].([]any)
	if len(secondItems) != 1 || second["nextCursor"] != nil || secondItems[0].(map[string]any)["publicationId"] == otherID {
		t.Fatal("second publication page overlaps or includes another bot", second)
	}
	if firstItems[19].(map[string]any)["publicationId"] == secondItems[0].(map[string]any)["publicationId"] {
		t.Fatal("publication cursor repeated an ID across pages")
	}
}
