package config

import (
	"os"
	"strings"
	"testing"
)

func TestIntegrationConfig(t *testing.T) {
	raw, err := os.ReadFile("../../config.example.yaml")
	if err != nil {
		t.Fatal(err)
	}
	path := t.TempDir() + "/config.yaml"
	const settings = `
integrations:
  issuer: https://botx.example
  origins: [https://botx.example]
  clients:
    - {id: example, audience: client, redirect_uri: https://client.example/callback}
    - {id: finance, audience: admin, redirect_uri: http://127.0.0.1:8098/ok}
    - {id: partner, audience: bot, bot_id: 3, secret_env: BOTX_CLIENT_PARTNER}
`
	env := map[string]string{"BOTX_DATABASE_URL": "test", "BOTX_CLIENT_PARTNER": strings.Repeat("x", 32), "BOTX_OAUTH_SECRET": strings.Repeat("A", 43)}
	load := func(settings string) (Config, error) {
		if err := os.WriteFile(path, append(raw, settings...), 0600); err != nil {
			t.Fatal(err)
		}
		return Load(path, func(k string) (string, bool) { v, ok := env[k]; return v, ok })
	}
	cfg, err := load(settings)
	if err != nil || len(cfg.Integrations.Secret) != 32 || len(cfg.Integrations.Clients) != 3 || len(cfg.Integrations.Clients[2].Secret) == 0 {
		t.Fatal("valid integration config", err)
	}
	public, _, _ := strings.Cut(settings, "  clients:")
	if cfg, err := load(public); err != nil || len(cfg.Integrations.Secret) != 32 {
		t.Fatal("expected issuer and origins without a manual client list", err)
	}
	for _, change := range [][2]string{{"https://botx.example", "http://botx.example"}, {"[https://botx.example]", "[*]"}, {"https://client.example/callback", "https://client.example/callback#fragment"}, {"id: finance", "id: example"}, {"audience: client", "audience: bot"}, {"bot_id: 3", "bot_id: 0"}, {"secret_env", "secret"}} {
		if _, err = load(strings.Replace(settings, change[0], change[1], 1)); err == nil {
			t.Errorf("accepted %q", change)
		}
	}
	delete(env, "BOTX_OAUTH_SECRET")
	if cfg, err = load(settings); err != nil || cfg.Integrations.Secret != nil {
		t.Fatal("keep Mini App available without OAuth secret", err)
	}
}
