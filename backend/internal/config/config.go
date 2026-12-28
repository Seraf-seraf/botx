package config

import (
	"encoding/base64"
	"errors"
	"io"
	"net"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"

	"go.yaml.in/yaml/v3"
	"golang.org/x/crypto/bcrypt"
)

type Config struct {
	Integrations      Integrations
	Auth              Auth
	Addr              string
	DSN               string
	MaxConns          int32
	ReadHeaderTimeout time.Duration
	ShutdownTimeout   time.Duration
	PingTimeout       time.Duration
	MigrationTimeout  time.Duration
}

type Integrations struct {
	Issuer  string        `yaml:"issuer"`
	Origins []string      `yaml:"origins"`
	Clients []OAuthClient `yaml:"clients"`
	Secret  []byte        `yaml:"-" json:"-"`
}

type OAuthClient struct {
	ID          string `yaml:"id"`
	Audience    string `yaml:"audience"`
	RedirectURI string `yaml:"redirect_uri"`
	BotID       int64  `yaml:"bot_id"`
	SecretEnv   string `yaml:"secret_env"`
	Secret      []byte `yaml:"-" json:"-"`
}

func Load(path string, lookupEnv func(string) (string, bool)) (Config, error) {
	var file struct {
		Integrations Integrations `yaml:"integrations"`
		Auth         authFile     `yaml:"auth"`
		HTTP         struct {
			Addr     string `yaml:"addr"`
			Header   string `yaml:"read_header_timeout"`
			Shutdown string `yaml:"shutdown_timeout"`
		} `yaml:"http"`
		DB struct {
			Max       yaml.Node `yaml:"max_conns"`
			Ping      string    `yaml:"ping_timeout"`
			Migration string    `yaml:"migration_timeout"`
		} `yaml:"database"`
	}
	f, err := os.Open(path)
	if err != nil {
		return Config{}, errors.New("cannot open config file")
	}
	defer f.Close()
	file.Auth = authFile{MaxAge: "5m", TTL: "24h"}
	dec := yaml.NewDecoder(f)
	dec.KnownFields(true)
	if dec.Decode(&file) != nil || dec.Decode(new(yaml.Node)) != io.EOF {
		return Config{}, errors.New("invalid YAML configuration")
	}
	auth, err := file.Auth.parse()
	if err != nil {
		return Config{}, err
	}
	c := Config{Addr: file.HTTP.Addr, Auth: auth}
	host, port, err := net.SplitHostPort(c.Addr)
	n, e := strconv.ParseUint(port, 10, 16)
	if err != nil || e != nil || n == 0 || strings.ContainsAny(host, " /\t\n") {
		return Config{}, errors.New("invalid http.addr")
	}
	if file.DB.Max.ShortTag() != "!!int" || file.DB.Max.Decode(&c.MaxConns) != nil || c.MaxConns < 1 {
		return Config{}, errors.New("invalid database.max_conns")
	}
	for _, v := range []struct {
		name, raw string
		dst       *time.Duration
	}{
		{"http.read_header_timeout", file.HTTP.Header, &c.ReadHeaderTimeout},
		{"http.shutdown_timeout", file.HTTP.Shutdown, &c.ShutdownTimeout},
		{"database.ping_timeout", file.DB.Ping, &c.PingTimeout},
		{"database.migration_timeout", file.DB.Migration, &c.MigrationTimeout},
	} {
		d, err := time.ParseDuration(v.raw)
		if err != nil || d <= 0 {
			return Config{}, errors.New("invalid " + v.name)
		}
		*v.dst = d
	}
	dsn, ok := lookupEnv("BOTX_DATABASE_URL")
	if !ok || strings.TrimSpace(dsn) == "" {
		return Config{}, errors.New("missing BOTX_DATABASE_URL")
	}
	c.DSN = dsn
	c.Integrations = file.Integrations
	if err := c.Integrations.configure(lookupEnv); err != nil {
		return Config{}, err
	}
	return c, nil
}

func validEndpoint(raw string, origin bool) bool {
	u, err := url.Parse(raw)
	if err != nil || u.Hostname() == "" || u.User != nil || strings.ContainsAny(raw, "#*") || (origin && raw != u.Scheme+"://"+u.Host) {
		return false
	}
	return u.Scheme == "https" || (u.Scheme == "http" && (u.Hostname() == "localhost" || net.ParseIP(u.Hostname()).IsLoopback()))
}

func (c *Integrations) configure(lookup func(string) (string, bool)) error {
	if c.Issuer == "" && len(c.Origins) == 0 && len(c.Clients) == 0 {
		return nil
	}
	if !validEndpoint(c.Issuer, true) || len(c.Origins) == 0 || len(c.Clients) == 0 {
		return errors.New("invalid integrations configuration")
	}
	for _, origin := range c.Origins {
		if !validEndpoint(origin, true) {
			return errors.New("invalid integrations origin")
		}
	}
	seen := map[string]bool{}
	for i := range c.Clients {
		client := &c.Clients[i]
		if client.ID == "" || strings.TrimSpace(client.ID) != client.ID || seen[client.ID] {
			return errors.New("invalid integrations client ID")
		}
		seen[client.ID] = true
		switch client.Audience {
		case "client", "admin":
			if !validEndpoint(client.RedirectURI, false) || client.BotID != 0 || client.SecretEnv != "" {
				return errors.New("invalid public integrations client")
			}
		case "bot":
			if client.BotID <= 0 || client.RedirectURI != "" || !strings.HasPrefix(client.SecretEnv, "BOTX_CLIENT_") {
				return errors.New("invalid bot integrations client")
			}
			if secret, ok := lookup(client.SecretEnv); ok && secret != "" {
				if len(secret) < 32 || len(secret) > 72 {
					return errors.New("invalid bot client secret length")
				}
				hash, err := bcrypt.GenerateFromPassword([]byte(secret), bcrypt.DefaultCost)
				if err != nil {
					return errors.New("invalid bot client secret")
				}
				client.Secret = hash
			}
		default:
			return errors.New("invalid integrations audience")
		}
	}
	if raw, ok := lookup("BOTX_OAUTH_SECRET"); ok && raw != "" {
		secret, err := base64.RawURLEncoding.Strict().DecodeString(raw)
		if err != nil || len(secret) != 32 {
			return errors.New("invalid BOTX_OAUTH_SECRET")
		}
		c.Secret = secret
	}
	return nil
}
