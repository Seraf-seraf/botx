package httpapi

import (
	"os"
	"slices"
	"testing"

	"go.yaml.in/yaml/v3"
)

type integrationOperation struct {
	Security  []map[string][]string
	Servers   []struct{ URL string }
	Responses map[string]any
	Body      map[string]any `yaml:"requestBody"`
}
type integrationSpec struct {
	Paths      map[string]struct{ Get, Post, Patch integrationOperation }
	Components struct {
		SecuritySchemes map[string]struct{ Scheme string } `yaml:"securitySchemes"`
		Schemas         map[string]struct {
			Required   []string
			Properties map[string]any
			OneOf      []map[string]any `yaml:"oneOf"`
			Additional *bool            `yaml:"additionalProperties"`
		}
	}
}

func TestBotHTTPCommandSchemas(t *testing.T) {
	doc := readIntegrationSpec(t)
	for path, schema := range map[string]string{
		"/api/bot/v1/payment-requests":         "BotCreatePaymentCommand",
		"/owner/bots/{botId}/payment-requests": "CreatePaymentCommand",
		"/api/bot/v1/transfers":                "BotTransferCommand",
		"/api/bot/v1/rewards":                  "BotRewardCommand",
		"/api/bot/v1/refunds":                  "BotRefundCommand",
		"/api/bot/v1/publications":             "NewsCreate",
		"/api/bot/v1/publications/{id}/submit": "NewsCommand",
		"/owner/bots/{botId}/rewards":          "RewardCommand",
	} {
		content := doc.Paths[path].Post.Body["content"].(map[string]any)
		media := content["application/json"].(map[string]any)
		if media["schema"].(map[string]any)["$ref"] != "#/components/schemas/"+schema {
			t.Errorf("%s must use %s", path, schema)
		}
	}
	transfer := doc.Components.Schemas["BotTransferCommand"]
	if transfer.Additional == nil || *transfer.Additional || transfer.Properties["userTelegramId"] == nil ||
		transfer.Properties["userId"] != nil || transfer.Properties["expectedRevision"] != nil ||
		transfer.Properties["recipient"].(map[string]any)["$ref"] != "#/components/schemas/BotWalletTarget" {
		t.Error("bot transfer contract must use Telegram users and no permission revision")
	}
	targets := doc.Components.Schemas["BotWalletTarget"].OneOf
	if len(targets) != 2 {
		t.Fatal("bot wallet must have two exclusive shapes")
	}
	for i, field := range []string{"telegramId", "id"} {
		props := targets[i]["properties"].(map[string]any)
		if targets[i]["additionalProperties"] != false || len(props) != 2 || props[field] == nil || props["kind"] == nil {
			t.Errorf("unexpected wallet shape %v", targets[i])
		}
	}
	reward := doc.Components.Schemas["BotRewardCommand"]
	if reward.Additional == nil || *reward.Additional || !slices.Contains(reward.Required, "recipientTelegramId") ||
		reward.Properties["recipientTelegramId"] == nil || reward.Properties["recipientId"] != nil {
		t.Error("bot rewards must accept only a Telegram user ID")
	}
	if !slices.Contains(doc.Components.Schemas["RewardCommand"].Required, "recipientId") {
		t.Error("owner reward contract changed")
	}
	if got := doc.Paths["/api/bot/v1/publications/{id}"].Patch.Body["content"].(map[string]any)["application/json"].(map[string]any)["schema"].(map[string]any)["$ref"]; got != "#/components/schemas/NewsSave" {
		t.Errorf("unexpected publication patch schema: %v", got)
	}
	if got := doc.Paths["/api/bot/v1/publications/{id}/submit"].Post.Body["content"].(map[string]any)["application/json"].(map[string]any)["schema"].(map[string]any)["$ref"]; got != "#/components/schemas/NewsCommand" {
		t.Errorf("unexpected publication submit schema: %v", got)
	}
	if !slices.ContainsFunc(doc.Components.Schemas["BotRequestResult"].OneOf, func(s map[string]any) bool {
		return s["$ref"] == "#/components/schemas/BotTargetRefusal"
	}) {
		t.Error("bot recovery must describe a rejection before quoting")
	}
}

func readIntegrationSpec(t *testing.T) integrationSpec {
	t.Helper()
	data, err := os.ReadFile("../../openapi.yaml")
	if err != nil {
		t.Fatal(err)
	}
	var doc integrationSpec
	if err = yaml.Unmarshal(data, &doc); err != nil {
		t.Fatal(err)
	}
	return doc
}

func TestBotHTTPOpenAPI(t *testing.T) {
	doc := readIntegrationSpec(t)
	if doc.Components.SecuritySchemes["botKey"].Scheme != "bearer" {
		t.Error("missing independent API key authentication")
	}
	for path, method := range map[string]string{
		"rates":   "get",
		"markets": "get", "markets/{id}": "get", "wallet": "get", "operations": "get", "operations/{id}": "get",
		"requests/{key}": "get", "payment-requests/{id}": "get", "payment-requests": "post", "refunds": "post", "rewards": "post", "transfers": "post",
		"publications": "get", "publications/{id}": "get", "publication-requests/{requestId}": "get",
	} {
		route := doc.Paths["/api/bot/v1/"+path]
		op := map[string]integrationOperation{"get": route.Get, "post": route.Post}[method]
		if len(op.Security) != 1 || op.Security[0]["botKey"] == nil || len(op.Servers) != 1 || op.Servers[0].URL != "/" {
			t.Errorf("%s %s must have its own bearer and base URL", method, path)
			continue
		}
		for _, code := range []string{"200", "400", "401", "403", "405", "503"} {
			if op.Responses[code] == nil {
				t.Errorf("%s %s missing %s", method, path, code)
			}
		}
		if method == "post" && (op.Body == nil || op.Responses["409"] == nil || op.Responses["422"] == nil || op.Responses["429"] == nil) {
			t.Errorf("%s missing command outcomes", path)
		}
	}
	for path, method := range map[string]string{"publications": "post", "publications/{id}": "patch", "publications/{id}/submit": "post"} {
		route := doc.Paths["/api/bot/v1/"+path]
		op := map[string]integrationOperation{"post": route.Post, "patch": route.Patch}[method]
		if len(op.Security) != 1 || op.Security[0]["botKey"] == nil || len(op.Servers) != 1 || op.Servers[0].URL != "/" {
			t.Errorf("%s %s must have its own bearer and base URL", method, path)
		}
		for _, code := range []string{"200", "400", "401", "403", "405", "503"} {
			if op.Responses[code] == nil {
				t.Errorf("%s %s missing %s", method, path, code)
			}
		}
		if op.Body == nil || op.Responses["409"] == nil || op.Responses["422"] == nil {
			t.Errorf("%s %s missing command outcomes", method, path)
		}
	}
}
