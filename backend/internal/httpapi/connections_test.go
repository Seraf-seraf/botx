package httpapi

import "testing"

func TestBotKeyOpenAPI(t *testing.T) {
	doc := readIntegrationSpec(t)
	const owner = "/owner/bots/{botId}/"
	for path, method := range map[string]string{
		owner + "connections": "get", owner + "keys": "post", owner + "connections/{connectionId}": "patch",
		owner + "connections/{connectionId}/revoke": "post", "/admin/connections/{id}": "get",
	} {
		route := doc.Paths[path]
		op := map[string]integrationOperation{"get": route.Get, "post": route.Post, "patch": route.Patch}[method]
		if op.Responses["200"] == nil || op.Responses["403"] == nil || op.Responses["404"] == nil || op.Security != nil {
			t.Errorf("missing session-protected %s %s", method, path)
		}
		if method != "get" && (op.Body == nil || op.Responses["409"] == nil || op.Responses["422"] == nil) {
			t.Errorf("missing mutation contract for %s", path)
		}
	}
}
