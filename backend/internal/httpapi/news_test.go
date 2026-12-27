package httpapi

import (
	"os"
	"strings"
	"testing"

	"go.yaml.in/yaml/v3"
)

func TestNewsOpenAPI(t *testing.T) {
	raw, err := os.ReadFile("../../openapi.yaml")
	if err != nil {
		t.Fatal(err)
	}
	type ref struct {
		Ref string `yaml:"$ref"`
	}
	type body struct {
		Content map[string]struct{ Schema ref }
	}
	type operation struct {
		Description string
		Responses   map[string]struct {
			Ref     string `yaml:"$ref"`
			Content map[string]struct{ Schema ref }
		}
		RequestBody body `yaml:"requestBody"`
	}
	var doc struct {
		Paths      map[string]struct{ Get, Post, Put, Patch, Delete operation }
		Components struct{ Schemas, Responses map[string]any }
	}
	if err := yaml.Unmarshal(raw, &doc); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct{ path, method, right string }{
		{"/owner/bots", "get", "bots.read.owner"},
		{"/owner/bots/{botId}", "get", "bots.read.owner"},
		{"/owner/bots/{botId}/profile", "patch", "bot-profiles.write.owner"},
		{"/admin/bot-profiles", "get", "bot-profiles.moderate"},
		{"/admin/bot-profiles/{id}/decision", "post", "bot-profiles.moderate"},
		{"/owner/bots/{botId}/publications", "get", "publications.read.owner"},
		{"/owner/bots/{botId}/publications", "post", "publications.write.owner"},
		{"/owner/publications/{id}", "get", "publications.read.owner"},
		{"/owner/publications/{id}", "patch", "publications.write.owner"},
		{"/owner/publications/{id}/submit", "post", "publications.write.owner"},
		{"/admin/publications", "get", "publications.moderate"},
		{"/admin/publications/{id}", "get", "publications.moderate"},
		{"/admin/publications/{id}/decision", "post", "publications.moderate"},
		{"/admin/system-news", "post", "news.publish.system"},
		{"/news", "get", "news.read"},
		{"/news/{id}", "get", "news.read"},
		{"/news/{id}/history", "get", "news.read"},
		{"/me/subscriptions", "get", "subscriptions.manage.self"},
		{"/me/subscriptions/{botId}", "put", "subscriptions.manage.self"},
		{"/me/subscriptions/{botId}", "delete", "subscriptions.manage.self"},
		{"/news/requests/{requestId}", "get", "news.read"},
	} {
		route := doc.Paths[tc.path]
		op := map[string]operation{"get": route.Get, "post": route.Post, "put": route.Put, "patch": route.Patch, "delete": route.Delete}[tc.method]
		if !strings.Contains(op.Description, tc.right) {
			t.Errorf("missing %s %s %s", tc.method, tc.path, tc.right)
			continue
		}
		statuses := []string{"400", "401", "403", "404", "405", "503"}
		refs := []string{op.Responses["200"].Content["application/json"].Schema.Ref}
		if tc.method != "get" {
			statuses = append(statuses, "409", "413", "415", "422")
			refs = append(refs, op.RequestBody.Content["application/json"].Schema.Ref)
		}
		for _, status := range statuses {
			ref := op.Responses[status].Ref
			if doc.Components.Responses[strings.TrimPrefix(ref, "#/components/responses/")] == nil {
				t.Errorf("%s %s: missing %s", tc.method, tc.path, status)
			}
		}
		for _, ref := range refs {
			if doc.Components.Schemas[strings.TrimPrefix(ref, "#/components/schemas/")] == nil {
				t.Errorf("%s %s: missing schema %s", tc.method, tc.path, ref)
			}
		}
	}
}
