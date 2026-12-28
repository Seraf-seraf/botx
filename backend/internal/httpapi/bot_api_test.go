package httpapi

import (
	"os"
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
		"requests/{key}": "get", "payment-requests/{id}": "get", "payment-requests": "post", "rewards": "post", "transfers": "post",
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
}
