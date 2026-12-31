//go:build integration

package integrations_test

import (
	"errors"
	"fmt"
	"maps"
	"reflect"
	"testing"

	"github.com/Seraf-seraf/botx/backend/internal/config"
	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/Seraf-seraf/botx/backend/internal/integrations"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

const (
	getDividendSettings = "get_bot_dividend_settings"
	setDividendSettings = "set_bot_dividend_settings"
)

func dividendInput(settings object, key string) object {
	return object{
		"requestId": key, "reason": "new dividend policy",
		"expectedRevision": settings["revision"], "expectedDefaultRevision": settings["defaultRevision"],
		"expectedDividendDay": settings["effectiveDay"],
		"values":              object{"dividendEnabled": "true", "dividendBaseRate": "1.25"},
	}
}

func TestAdminMCPBotDividends(t *testing.T) {
	e := newAgentEnv(t, "admin")
	other := object{"botId": "1"}
	target := object{"botId": "2"}
	initial := e.call(t, getDividendSettings, target)
	if initial["revision"] != "0" || initial["defaultRevision"] != "0" || initial["username"] != "other_bot" {
		t.Fatal(initial)
	}
	in := dividendInput(initial, "policy")
	e.rejected(t, setDividendSettings, in)
	e.rejected(t, getDividendSettings, object{"botId": "999"})
	in["botId"] = "2"
	for _, field := range []string{"botId", "expectedRevision", "expectedDefaultRevision", "expectedDividendDay"} {
		missing := maps.Clone(in)
		delete(missing, field)
		e.rejected(t, setDividendSettings, missing)
	}
	for field, bad := range (object{
		"botId": "999", "expectedRevision": "1", "expectedDefaultRevision": "1", "expectedDividendDay": "2000-01-01",
		"values": object{"sellRate": "0"}, "clear": []string{"dividendBaseRate"}, "reason": "   ", "confirmed": true,
	}) {
		invalid := maps.Clone(in)
		invalid[field] = bad
		e.rejected(t, setDividendSettings, invalid)
	}
	negativeZero := maps.Clone(in)
	negativeZero["values"] = object{"dividendBaseRate": "-0.00"}
	e.rejected(t, setDividendSettings, negativeZero)
	pending := e.pending(t, setDividendSettings, in)
	if !reflect.DeepEqual(initial, e.call(t, getDividendSettings, target)) {
		t.Fatal("applied before confirmation")
	}
	detail := e.http(t, "GET", "/me/agent-intents/"+pending["intentId"].(string), nil, 200)
	terms := detail["terms"].(object)
	if detail["target"] != "2" || terms["botId"] != "2" || terms["username"] != initial["username"] ||
		!reflect.DeepEqual(terms["before"], initial["values"]) || !reflect.DeepEqual(terms["resetValues"], initial["resetValues"]) {
		t.Fatal("wrong bot or policy in preview", terms)
	}
	e.decide(t, pending, "decline", 200)
	if !reflect.DeepEqual(initial, e.call(t, getDividendSettings, target)) {
		t.Fatal("decline changed policy")
	}
	in["requestId"] = "set"
	r := e.confirm(t, setDividendSettings, in)
	updated := e.call(t, getDividendSettings, target)
	if r["botId"] != "2" || r["revision"] != updated["revision"] || updated["revision"] == "0" ||
		!reflect.DeepEqual(updated["values"], in["values"]) || !reflect.DeepEqual(updated["current"], initial["current"]) {
		t.Fatal(r, updated)
	}
	if e.call(t, getDividendSettings, other)["revision"] != "0" {
		t.Fatal("changed the other bot")
	}
	reset := dividendInput(updated, "reset")
	reset["botId"] = "2"
	delete(reset, "values")
	reset["clear"] = []string{"dividendBaseRate", "dividendEnabled"}
	e.confirm(t, setDividendSettings, reset)
	if v := e.call(t, getDividendSettings, target); len(v["values"].(object)) != 0 {
		t.Fatal("reset retained an override", v)
	}
}

func TestAdminMCPBotDividendStale(t *testing.T) {
	e := newAgentEnv(t, "admin")
	target := object{"botId": "1"}
	initial := e.call(t, getDividendSettings, target)
	in := dividendInput(initial, "waiting")
	in["botId"] = "1"
	first := e.pending(t, setDividendSettings, in)
	e.settings(t, map[string]string{"dividendBaseRate": "2"})
	r := e.decide(t, first, "confirm", 422)
	if r["status"] != "rejected" || r["result"].(object)["code"] != "stale" {
		t.Fatal("applied after defaults changed", r)
	}
	v := e.call(t, getDividendSettings, target)
	if v["revision"] != "0" || v["resetValues"].(object)["dividendBaseRate"] != "2" {
		t.Fatal(v)
	}
	in = dividendInput(v, "before-owner")
	in["botId"] = "1"
	second := e.pending(t, setDividendSettings, in)
	manual, err := economy.NewService(e.db).BotDividendSettings(t.Context(), e.owner, 1)
	check(t, err)
	change := economy.BotDividendChange{RequestID: "owner", Revision: &manual.Revision, ExpectedDefaultRevision: &manual.DefaultRevision,
		ExpectedDividendDay: manual.EffectiveDay, Confirmed: true, Reason: "owner", Values: map[string]string{"dividendBaseRate": "3"}}
	_, err = economy.NewService(e.db).ChangeBotDividends(t.Context(), e.owner, 1, change)
	check(t, err)
	r = e.decide(t, second, "confirm", 422)
	if r["status"] != "rejected" || r["result"].(object)["code"] != "stale" ||
		e.call(t, getDividendSettings, target)["values"].(object)["dividendBaseRate"] != "3" {
		t.Fatal("overwrote the owner", r)
	}
}

func setDividendScopes(t *testing.T, e *clientEnv, b *partner, scopes ...string) {
	t.Helper()
	c := b.connection
	updated, err := e.svc.SetScopes(t.Context(), b.owner, c.BotID, c.ID, integrations.Command{
		RequestID: fmt.Sprintf("scope-%d-%d", c.ID, c.Revision), ExpectedRevision: c.Revision}, scopes)
	check(t, err)
	if updated.Status != "confirmed" {
		t.Fatal(updated)
	}
	b.connection = updated.Connection
}

func TestBotMCPOwnDividends(t *testing.T) {
	e, shop, payer, sameOwner := partners(t)
	for _, b := range []*partner{shop, payer, sameOwner} {
		b.rejected(t, getDividendSettings, object{})
		setDividendScopes(t, e, b, "dividends")
	}
	initial := shop.call(t, getDividendSettings, object{})
	if initial["botId"] != "3" || initial["username"] != "shop_bot" {
		t.Fatal(initial)
	}
	shop.rejected(t, "get_bot_balance", object{})
	in := dividendInput(initial, "set")
	for _, id := range []string{"3", "4", "5"} {
		shop.rejected(t, getDividendSettings, object{"botId": id})
		wrong := maps.Clone(in)
		wrong["botId"] = id
		shop.rejected(t, setDividendSettings, wrong)
	}
	for _, values := range []object{
		{"tradeEnabled": "true"}, {"dividendEnabled": "yes"}, {"dividendBaseRate": "100.01"},
		{"dividendCostShareRate": "-1"}, {"dividendMaxBonusRate": "-0"},
	} {
		invalid := maps.Clone(in)
		invalid["values"] = values
		shop.rejected(t, setDividendSettings, invalid)
	}
	set := shop.call(t, setDividendSettings, in)
	if set["status"] != "confirmed" || set["botId"] != "3" || !reflect.DeepEqual(set["after"], in["values"]) {
		t.Fatal(set)
	}
	get := object{"requestId": "set"}
	if !reflect.DeepEqual(shop.call(t, setDividendSettings, in), set) || !reflect.DeepEqual(shop.call(t, "get_operation", get), set) {
		t.Fatal("lost original receipt")
	}
	conflict := maps.Clone(in)
	conflict["reason"] = "other command"
	shop.rejected(t, setDividendSettings, conflict)
	for _, b := range []*partner{payer, sameOwner} {
		if b.call(t, getDividendSettings, object{})["revision"] != "0" {
			t.Fatal("cross-bot change")
		}
		b.rejected(t, "get_operation", get)
	}
	if paid := payer.call(t, setDividendSettings, in); paid["botId"] != "4" || paid["status"] != "confirmed" {
		t.Fatal("OAuth should use a separate request namespace", paid)
	}
	v := shop.call(t, getDividendSettings, object{})
	if !reflect.DeepEqual(v["current"], initial["current"]) || !reflect.DeepEqual(v["values"], in["values"]) {
		t.Fatal(v)
	}
	stale := maps.Clone(in)
	stale["requestId"] = "stale"
	if r := shop.call(t, setDividendSettings, stale); r["code"] != "stale" || r["status"] != "rejected" {
		t.Fatal("accepted obsolete revision", r)
	}
	reset := dividendInput(v, "clear")
	reset["clear"] = []string{"dividendEnabled", "dividendBaseRate"}
	reset["values"] = object{"dividendMaxBonusRate": "0"}
	shop.call(t, setDividendSettings, reset)
	if !reflect.DeepEqual(shop.call(t, getDividendSettings, object{})["values"], reset["values"]) {
		t.Fatal("wrong reset")
	}
	oauth := integrations.NewOAuth(e.svc, config.Integrations{}, identity.Policy{})
	cached, err := oauth.Verify(t.Context(), "bot", shop.key)
	check(t, err)
	for _, b := range []*partner{shop, payer} {
		setDividendScopes(t, e, b, "history")
		b.rejected(t, getDividendSettings, object{})
		b.rejected(t, setDividendSettings, in)
		b.rejected(t, "get_operation", get)
	}
	// Access was resolved before revocation. Both reads and replays must
	// still check the live permission inside their transaction.
	tools := e.svc.BotTools()
	if _, err := tools.DividendSettings(t.Context(), cached); !errors.Is(err, identity.ErrForbidden) {
		t.Fatal("read through a revoked permission", err)
	}
	replay := integrations.DividendSettingsAction{
		Command: integrations.Command{RequestID: "set"}, ExpectedDividendDay: initial["effectiveDay"].(string),
		Reason: "new dividend policy", Values: map[string]string{"dividendEnabled": "true", "dividendBaseRate": "1.25"},
	}
	if _, err := tools.ChangeDividendSettings(t.Context(), cached, replay); !errors.Is(err, identity.ErrForbidden) {
		t.Fatal("replayed through a revoked permission", err)
	}
	events, err := economy.NewService(e.db).Audit(t.Context(), e.admin, 0, 0, 0)
	check(t, err)
	var records int
	for _, event := range events {
		if event.ActorBotID == 3 && event.Result.RequestID == "set" {
			records++
			if event.Actor != 0 || event.Result.BotID != 3 || event.Kind != "settings" {
				t.Fatal("wrong actor or target in audit", event)
			}
		}
	}
	if records != 1 {
		t.Fatalf("audit results: %d", records)
	}
	check(t, e.db.QueryRow(t.Context(), `SELECT count(*) FROM admin_audit
 WHERE kind='settings' AND actor_id IS NULL AND actor_bot_id=3 AND request_id='set'`).Scan(&records))
	if records != 1 {
		t.Fatalf("audit count: %d", records)
	}
}

func TestMCPDividendSettingsSchema(t *testing.T) {
	e, shop, _, _ := partners(t)
	admin := newAgentEnv(t, "admin")
	for _, a := range []*clientEnv{e, shop.clientEnv, admin} {
		list, err := a.mcp.ListTools(t.Context(), nil)
		check(t, err)
		for _, name := range []string{getDividendSettings, setDividendSettings} {
			var found *mcp.Tool
			for _, tool := range list.Tools {
				if tool.Name == name {
					found = tool
				}
			}
			if a == e {
				if found != nil {
					t.Fatal("client received dividend management")
				}
				continue
			}
			if found == nil {
				t.Fatal("missing tool", name)
			}
			fields, _ := found.InputSchema.(object)["properties"].(object)
			if (fields["botId"] != nil) != (a == admin) || fields["confirmed"] != nil {
				t.Fatal(name, fields)
			}
		}
	}
}
