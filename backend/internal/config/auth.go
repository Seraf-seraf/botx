package config

import (
	"errors"
	"strings"
	"time"

	"go.yaml.in/yaml/v3"
)

type Auth struct {
	InitDataMaxAge   time.Duration
	SessionTTL       time.Duration
	AdminTelegramIDs []int64
}

type authFile struct {
	MaxAge string      `yaml:"init_data_max_age"`
	TTL    string      `yaml:"session_ttl"`
	IDs    []yaml.Node `yaml:"admin_telegram_ids"`
}

func (f authFile) parse() (Auth, error) {
	age, err := time.ParseDuration(f.MaxAge)
	if err != nil || age <= 0 {
		return Auth{}, errors.New("invalid auth.init_data_max_age")
	}
	ttl, err := time.ParseDuration(f.TTL)
	if err != nil || ttl <= 0 {
		return Auth{}, errors.New("invalid auth.session_ttl")
	}
	a := Auth{InitDataMaxAge: age, SessionTTL: ttl}
	for _, n := range f.IDs {
		var id int64
		if n.ShortTag() != "!!int" || n.Decode(&id) != nil || id <= 0 {
			return Auth{}, errors.New("invalid auth.admin_telegram_ids")
		}
		a.AdminTelegramIDs = append(a.AdminTelegramIDs, id)
	}
	return a, nil
}

func LoadBotToken(lookupEnv func(string) (string, bool)) (string, error) {
	token, ok := lookupEnv("BOTX_TELEGRAM_BOT_TOKEN")
	if !ok || strings.TrimSpace(token) == "" {
		return "", errors.New("missing BOTX_TELEGRAM_BOT_TOKEN")
	}
	return token, nil
}
