package httpapi

import (
	"os"
	"testing"

	"go.yaml.in/yaml/v3"
)

func TestRatingOpenAPI(t *testing.T) {
	raw, err := os.ReadFile("../../openapi.yaml")
	if err != nil {
		t.Fatal(err)
	}
	var spec struct {
		Paths      map[string]map[string]any
		Components struct {
			Schemas   map[string]any
			Responses map[string]any
		}
	}
	if err := yaml.Unmarshal(raw, &spec); err != nil {
		t.Fatal(err)
	}
	for path, methods := range map[string][]string{
		"/markets/{id}/vote":                      {"get", "put"},
		"/admin/votes":                            {"get"},
		"/admin/votes/{id}/exclude":               {"post"},
		"/admin/vote-restrictions/{id}/revoke":    {"post"},
		"/admin/users/{id}/exclude-deleted-votes": {"post"},
		"/rating/requests/{requestId}":            {"get"},
	} {
		for _, method := range methods {
			operation, ok := spec.Paths[path][method].(map[string]any)
			if !ok {
				t.Errorf("missing %s %s", method, path)
				continue
			}
			statuses := []string{"200", "400", "401", "403", "405", "503"}
			if method != "get" {
				statuses = append(statuses, "404", "409", "413", "415", "422", "429")
			}
			responses := operation["responses"].(map[string]any)
			for _, code := range statuses {
				if responses[code] == nil {
					t.Errorf("%s %s: missing %s", method, path, code)
				}
			}
		}
	}
	for _, name := range []string{"VoteSummary", "OwnVote", "RatingResult", "VoteCommand", "VoteModerationCommand", "AdminVote", "LeaderboardPage"} {
		if spec.Components.Schemas[name] == nil {
			t.Errorf("missing %s", name)
		}
	}
}
