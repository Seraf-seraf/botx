package main

import (
	"context"
	"errors"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"sync"
	"syscall"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/config"
	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"github.com/Seraf-seraf/botx/backend/internal/httpapi"
	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/Seraf-seraf/botx/backend/internal/integrations"
	"github.com/Seraf-seraf/botx/backend/internal/listing"
	"github.com/Seraf-seraf/botx/backend/internal/migrate"
	"github.com/Seraf-seraf/botx/backend/internal/news"
	"github.com/Seraf-seraf/botx/backend/internal/payments"
	"github.com/Seraf-seraf/botx/backend/internal/postgres"
	"github.com/Seraf-seraf/botx/backend/internal/pricing"
	"github.com/Seraf-seraf/botx/backend/internal/rating"
	"github.com/Seraf-seraf/botx/backend/internal/trading"
	"github.com/jackc/pgx/v5/pgxpool"
)

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	err := run(ctx, os.Args[1:])
	stop()
	if err != nil {
		slog.Error("botx failed", "error", err)
		os.Exit(1)
	}
}

func run(ctx context.Context, args []string) error {
	if len(args) != 3 || (args[0] != "migrate" && args[0] != "serve") || args[1] != "-config" || args[2] == "" {
		return errors.New("usage: botx (migrate|serve) -config PATH")
	}
	cfg, err := config.Load(args[2], os.LookupEnv)
	if err != nil {
		return err
	}
	var token string
	if args[0] == "serve" {
		token, err = config.LoadBotToken(os.LookupEnv)
		if err != nil {
			return err
		}
	}
	pool, err := postgres.Open(ctx, cfg)
	if err != nil {
		return err
	}
	defer pool.Close()
	if args[0] == "serve" {
		return serve(ctx, cfg, pool, token)
	}
	ctx, cancel := context.WithTimeout(ctx, cfg.MigrationTimeout)
	defer cancel()
	return migrate.Apply(ctx, pool)
}

func serve(ctx context.Context, cfg config.Config, pool *pgxpool.Pool, token string) error {
	check, cancel := context.WithTimeout(ctx, cfg.PingTimeout)
	err := migrate.Check(check, pool)
	cancel()
	if err != nil {
		return err
	}
	ln, err := new(net.ListenConfig).Listen(ctx, "tcp", cfg.Addr)
	if err != nil {
		return errors.New("HTTP listen failed")
	}
	workers, cancelWorkers := context.WithCancel(ctx)
	var running sync.WaitGroup
	source := pricing.NewSource(pool, time.Now)
	markets := pricing.NewService(pool, time.Now)
	settlements := trading.NewService(pool, time.Now)
	ratings := rating.NewService(pool, time.Now)
	invoices := payments.NewService(pool, time.Now)
	connections := integrationService(pool, time.Now)
	running.Go(func() { source.Run(workers) })
	running.Go(func() { markets.Run(workers) })
	running.Go(func() { settlements.Run(workers) })
	running.Go(func() { ratings.Run(workers) })
	running.Go(func() { invoices.Run(workers) })
	running.Go(func() { connections.RunWebhooks(workers) })
	err = serveHTTP(ctx, ln, cfg, appRoutes(cfg, pool, token, time.Now, connections, ratings))
	cancelWorkers()
	running.Wait()
	return err
}

func appHandler(cfg config.Config, pool *pgxpool.Pool, token string) http.Handler {
	return appHandlerWithClock(cfg, pool, token, time.Now)
}

func appHandlerWithClock(cfg config.Config, pool *pgxpool.Pool, token string, now func() time.Time) http.Handler {
	return appRoutes(cfg, pool, token, now, integrationService(pool, now), rating.NewService(pool, now))
}

func integrationService(pool *pgxpool.Pool, now func() time.Time) *integrations.Service {
	s := integrations.NewService(pool, now)
	if key := os.Getenv("BOTX_WEBHOOK_KEY"); key != "" {
		if err := s.EnableWebhooks(key); err != nil {
			slog.Warn("webhooks disabled: invalid wrapping key")
		}
	}
	return s
}

func appRoutes(cfg config.Config, pool *pgxpool.Pool, token string, now func() time.Time, keys *integrations.Service, ratings *rating.Service) http.Handler {
	policy := identity.NewPolicy(cfg.Auth.AdminTelegramIDs)
	svc := identity.NewService(pool, identity.Options{
		BotToken: token, MaxAge: cfg.Auth.InitDataMaxAge, TTL: cfg.Auth.SessionTTL, RefreshTTL: cfg.Auth.RefreshTTL,
		Policy: policy, Now: now,
	})
	mux := http.NewServeMux()
	trades := trading.NewService(pool, now)
	money := payments.NewService(pool, now)
	markets := pricing.NewService(pool, now)
	httpapi.RegisterConnections(mux, svc, keys)
	httpapi.RegisterBotAPI(mux, keys, money, markets, now)
	httpapi.RegisterEconomy(mux, svc, economy.NewService(pool), money)
	httpapi.RegisterPayments(mux, svc, money)
	httpapi.RegisterTrading(mux, svc, trades)
	httpapi.RegisterListing(mux, svc, listing.NewService(pool))
	httpapi.RegisterNews(mux, svc, news.NewService(pool, now))
	httpapi.RegisterRating(mux, svc, ratings)
	httpapi.RegisterMCP(mux, svc, keys, cfg.Integrations, policy, ratings, now)
	httpapi.RegisterPricing(mux, svc, markets, pricing.NewSource(pool, now), ratings, now)
	mux.Handle("/api/v1/", httpapi.NewAuthHandler(svc))
	mux.Handle("/", healthHandler(cfg, pool))
	return mux
}

func healthHandler(cfg config.Config, pool *pgxpool.Pool) http.Handler {
	return httpapi.NewHandler(func(ctx context.Context) error {
		ctx, cancel := context.WithTimeout(ctx, cfg.PingTimeout)
		defer cancel()
		if err := postgres.Ping(ctx, pool, cfg.PingTimeout); err != nil {
			return err
		}
		return migrate.Check(ctx, pool)
	})
}

func serveHTTP(ctx context.Context, ln net.Listener, cfg config.Config, h http.Handler) error {
	const requestReadTimeout = 10 * time.Second
	srv := &http.Server{Handler: h, ReadTimeout: requestReadTimeout, ReadHeaderTimeout: cfg.ReadHeaderTimeout}
	done := make(chan error, 1)
	go func() { done <- srv.Serve(ln) }()
	select {
	case <-done:
		srv.Close()
		return errors.New("HTTP serve failed")
	case <-ctx.Done():
	}
	shutdown, cancel := context.WithTimeout(context.Background(), cfg.ShutdownTimeout)
	defer cancel()
	err := srv.Shutdown(shutdown)
	if err != nil {
		srv.Close()
	}
	<-done
	if err != nil {
		return errors.New("HTTP shutdown failed")
	}
	return nil
}
