package httpapi

import (
	"os"
	"strings"
	"testing"

	"go.yaml.in/yaml/v3"
)

func TestPaymentOpenAPI(t *testing.T) {
	raw, err := os.ReadFile("../../openapi.yaml")
	if err != nil {
		t.Fatal(err)
	}
	type operation struct {
		Description string
		Responses   map[string]*struct {
			Ref string `yaml:"$ref"`
		}
		Body map[string]any `yaml:"requestBody"`
	}
	var doc struct {
		Paths      map[string]struct{ Get, Post, Put, Delete operation }
		Components struct{ Responses map[string]any }
	}
	if err = yaml.Unmarshal(raw, &doc); err != nil {
		t.Fatal(err)
	}
	spec := readIntegrationSpec(t)
	if len(spec.Components.Schemas["PermissionCommand"].OneOf) != 2 {
		t.Error("permission changes need separate limit and pause commands")
	}
	state := spec.Components.Schemas["PermissionStateCommand"]
	if state.Additional == nil || *state.Additional || len(state.Properties) != 3 || len(state.Required) != 3 ||
		state.Properties["requestId"] == nil || state.Properties["action"] == nil || state.Properties["expectedRevision"] == nil {
		t.Error("pause and resume accept only the key, action and expected revision")
	}
	for _, tc := range []struct{ method, path, right string }{
		{"GET", "/recipients", "recipients.read"},
		{"POST", "/transfers", "transfers.write.self"},
		{"POST", "/transfers/quote", "transfers.write.self"},
		{"GET", "/me/transfer-permissions", "transfer-permissions.manage.self"},
		{"PUT", "/me/transfer-permissions/{botId}", "transfer-permissions.manage.self"},
		{"DELETE", "/me/transfer-permissions/{botId}", "transfer-permissions.manage.self"},
		{"GET", "/admin/transfer-permissions", "transfer-permissions.moderate"},
		{"POST", "/admin/transfer-permissions/{id}/revoke", "transfer-permissions.moderate"},
		{"POST", "/owner/bots/{botId}/payment-requests", "payments.request.owner"},
		{"GET", "/payments/{id}", "payments.read.self"},
		{"POST", "/payments/{id}/pay", "payments.write.self"},
		{"POST", "/payments/{id}/cancel", "payments.write.self"},
		{"GET", "/payments/requests/{key}", "payments.read.self"},
		{"GET", "/owner/bots/{botId}/wallet", "wallet.read.owner"},
		{"GET", "/owner/bots/{botId}/rewards", "wallet.read.owner"},
		{"POST", "/owner/bots/{botId}/rewards", "rewards.write.owner"},
	} {
		route := doc.Paths[tc.path]
		op := map[string]operation{"GET": route.Get, "POST": route.Post, "PUT": route.Put, "DELETE": route.Delete}[tc.method]
		if !strings.Contains(op.Description, tc.right) {
			t.Errorf("%s %s missing %s", tc.method, tc.path, tc.right)
			continue
		}
		for _, status := range []string{"200", "400", "401", "403", "404", "405", "503"} {
			if op.Responses[status] == nil {
				t.Errorf("%s %s missing %s", tc.method, tc.path, status)
			}
		}
		for status, response := range op.Responses {
			if response != nil && response.Ref != "" && doc.Components.Responses[strings.TrimPrefix(response.Ref, "#/components/responses/")] == nil {
				t.Errorf("%s %s unresolved %s response %s", tc.method, tc.path, status, response.Ref)
			}
		}
		if tc.method != "GET" && (op.Body == nil || op.Responses["422"] == nil || (tc.path != "/transfers/quote" && op.Responses["409"] == nil)) {
			t.Errorf("missing command contract for %s", tc.path)
		}
	}
}
