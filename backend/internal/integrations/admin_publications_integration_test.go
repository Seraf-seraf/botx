//go:build integration

package integrations_test

import (
	"strconv"
	"testing"

	"github.com/Seraf-seraf/botx/backend/internal/news"
)

func (e *clientEnv) submitPublication(t *testing.T, key string) string {
	t.Helper()
	s := e.svc.AdminTools().News
	draft, err := s.CreateDraft(t.Context(), e.owner, 1, key+"_draft", news.Content{
		Category: "update", Title: "Маршруты", Body: "Добавили карту и расписание.",
	})
	check(t, err)
	id := draft.Publication.PublicationID
	sent, err := s.Submit(t.Context(), e.owner, id, news.Command{RequestID: key + "_submit", ExpectedRevision: draft.Revision})
	check(t, err)
	if sent.Status != "confirmed" {
		t.Fatal(sent.Code)
	}
	return strconv.FormatInt(id, 10)
}

func (e *clientEnv) publicationDecision(t *testing.T, id, key string) object {
	t.Helper()
	post := e.call(t, "get_publication", object{"id": id})
	return object{"id": id, "requestId": key, "expectedRevision": post["revision"],
		"reviewedRevision": post["latestRevision"], "reason": "Проверил текст"}
}

func TestAdminMCPPublicationDecisions(t *testing.T) {
	e := newAgentEnv(t, "admin")
	for _, tc := range []struct{ tool, status string }{
		{"approve_publication", "published"},
		{"return_publication", "changes_requested"},
		{"reject_publication", "rejected"},
	} {
		t.Run(tc.tool, func(t *testing.T) {
			id := e.submitPublication(t, tc.tool)
			in := e.publicationDecision(t, id, tc.tool)
			i := e.pending(t, tc.tool, in)
			detail := e.http(t, "GET", "/me/agent-intents/"+i["intentId"].(string), nil, 200)
			terms := detail["terms"].(object)
			p := terms["publication"].(object)
			if terms["reviewedRevision"] != "1" || p["authorName"] != "bob" || p["username"] != "quest_bot" ||
				p["draft"].(object)["body"] != "Добавили карту и расписание." {
				t.Fatal("missing text or author in the decision")
			}
			if e.call(t, "get_publication", object{"id": id})["status"] != "in_review" {
				t.Fatal("changed a publication before confirmation")
			}
			e.http(t, "GET", "/news/"+id, nil, 404)
			r := e.decide(t, i, "confirm", 200)
			receipt := r["result"].(object)
			if r["status"] != "confirmed" || receipt["publicationId"] != id || receipt["publicationStatus"] != tc.status {
				t.Fatal("unexpected publication decision", receipt)
			}
			e.decide(t, i, "confirm", 200)
			if replay := e.call(t, tc.tool, in); replay["intentId"] != i["intentId"] || replay["status"] != "confirmed" {
				t.Fatal("did not recover the original command")
			}
			got := e.call(t, "get_operation", object{"requestId": in["requestId"]})
			if got["result"].(object)["publicationStatus"] != tc.status {
				t.Fatal("lost publication decision")
			}
			after := e.call(t, "get_publication", object{"id": id})
			history := after["history"].(object)["items"].([]any)
			if after["status"] != tc.status || len(history) != 2 || history[0].(object)["reason"] != in["reason"] ||
				history[0].(object)["actorId"] != "1" {
				t.Fatal("wrong publication status or moderation history")
			}
			if tc.status == "published" {
				e.http(t, "GET", "/news/"+id, nil, 200)
			} else {
				e.http(t, "GET", "/news/"+id, nil, 404)
			}
		})
	}
}

func TestAdminMCPPublicationState(t *testing.T) {
	e := newAgentEnv(t, "admin")
	id := e.submitPublication(t, "review")
	in := e.publicationDecision(t, id, "approve")
	in["reviewedRevision"] = in["expectedRevision"]
	e.rejected(t, "approve_publication", in)
	in = e.publicationDecision(t, id, "approve")
	first := e.pending(t, "approve_publication", in)
	e.rejected(t, "return_publication", in)
	in["requestId"] = "cancel"
	canceled := e.pending(t, "reject_publication", in)
	e.decide(t, canceled, "decline", 200)
	in["requestId"] = "revise"
	e.confirm(t, "return_publication", in)
	result := e.decide(t, first, "confirm", 422)
	if result["result"].(object)["code"] != "stale" || e.call(t, "get_publication", object{"id": id})["status"] != "changes_requested" {
		t.Fatal("an obsolete approval overrode a newer decision")
	}
	e.http(t, "GET", "/news/"+id, nil, 404)
}

func TestAdminMCPPublicationRollback(t *testing.T) {
	e := newAgentEnv(t, "admin")
	id := e.submitPublication(t, "rollback")
	in := e.publicationDecision(t, id, "approve")
	i := e.pending(t, "approve_publication", in)
	// Simulate failure while saving the confirmation after applying the decision.
	_, err := e.db.Exec(t.Context(), "ALTER TABLE integration_events ADD CONSTRAINT fail_decision CHECK(kind<>'intent_confirm')")
	check(t, err)
	e.decide(t, i, "confirm", 503)
	if e.call(t, "get_publication", object{"id": id})["status"] != "in_review" ||
		e.call(t, "get_operation", object{"requestId": in["requestId"]})["status"] != "pending_confirmation" {
		t.Fatal("publication and confirmation did not roll back together")
	}
}
