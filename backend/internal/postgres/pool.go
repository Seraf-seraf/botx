package postgres

import (
	"context"
	"errors"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/config"
	"github.com/jackc/pgx/v5/pgxpool"
)

func Open(ctx context.Context, c config.Config) (*pgxpool.Pool, error) {
	opts, err := pgxpool.ParseConfig(c.DSN)
	if err != nil {
		return nil, errors.New("invalid database DSN")
	}
	// pgxpool may keep dialing in the background after Acquire times out.
	if timeout := opts.ConnConfig.ConnectTimeout; timeout <= 0 || timeout > c.PingTimeout {
		opts.ConnConfig.ConnectTimeout = c.PingTimeout
	}
	opts.MaxConns = c.MaxConns
	opts.MinConns = 0
	opts.MinIdleConns = 0
	p, err := pgxpool.NewWithConfig(ctx, opts)
	if err != nil {
		return nil, errors.New("database pool initialization failed")
	}
	if err := Ping(ctx, p, c.PingTimeout); err != nil {
		p.Close()
		return nil, err
	}
	return p, nil
}

func Ping(ctx context.Context, p *pgxpool.Pool, timeout time.Duration) error {
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	if err := p.Ping(ctx); err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return errors.New("database ping failed")
	}
	return nil
}
