package config

import (
	"errors"
	"io"
	"net"
	"os"
	"strconv"
	"strings"
	"time"

	"go.yaml.in/yaml/v3"
)

type Config struct {
	Auth              Auth
	Addr              string
	DSN               string
	MaxConns          int32
	ReadHeaderTimeout time.Duration
	ShutdownTimeout   time.Duration
	PingTimeout       time.Duration
	MigrationTimeout  time.Duration
}

func Load(path string, lookupEnv func(string) (string, bool)) (Config, error) {
	var file struct {
		Auth authFile `yaml:"auth"`
		HTTP struct {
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
	return c, nil
}
