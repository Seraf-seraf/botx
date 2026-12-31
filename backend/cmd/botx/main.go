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
	"github.com/Seraf-seraf/botx/backend/internal/dividends"
	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"github.com/Seraf-seraf/botx/backend/internal/httpapi"
	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/Seraf-seraf/botx/backend/internal/integrations"
	"github.com/Seraf-seraf/botx/backend/internal/listing"
	"github.com/Seraf-seraf/botx/backend/internal/marketquery"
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
	return migrate.ApplyWithMarkets(ctx, pool, pricing.NewService(pool, time.Now).UpgradeOpenMarketsTx)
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
	services := newServices(pool, time.Now)
	ratings := rating.NewService(pool, time.Now)
	connections := integrationService(pool, time.Now, services)
	running.Go(func() { services.Source.Run(workers) })
	running.Go(func() { services.Markets.Run(workers) })
	running.Go(func() { services.Trades.Run(workers) })
	running.Go(func() { services.Dividends.Run(workers) })
	running.Go(func() { ratings.Run(workers) })
	running.Go(func() { services.Money.Run(workers) })
	running.Go(func() { connections.RunWebhooks(workers) })
	err = serveHTTP(ctx, ln, cfg, appRoutes(cfg, pool, token, time.Now, services, connections, ratings))
	cancelWorkers()
	running.Wait()
	return err
}

func appHandler(cfg config.Config, pool *pgxpool.Pool, token string) http.Handler {
	return appHandlerWithClock(cfg, pool, token, time.Now)
}

func appHandlerWithClock(cfg config.Config, pool *pgxpool.Pool, token string, now func() time.Time) http.Handler {
	services := newServices(pool, now)
	connections := integrationService(pool, now, services)
	return appRoutes(cfg, pool, token, now, services, connections, rating.NewService(pool, now))
}

func newServices(pool *pgxpool.Pool, now func() time.Time) integrations.Services {
	trades := trading.NewService(pool, now)
	return integrations.Services{
		Dividends: dividends.NewService(pool, now, trades.ReleaseExpiredTx),
		Wallet:    economy.NewService(pool, now).WithCoverRelease(trades.ReleaseExpiredTx),
		Money:     payments.NewService(pool, now).WithCoverRelease(trades.ReleaseExpiredTx),
		Trades:    trades,
		Markets:   pricing.NewService(pool, now),
		Source:    pricing.NewSource(pool, now),
		Listings:  listing.NewService(pool),
		News:      news.NewService(pool, now),
	}
}

func integrationService(pool *pgxpool.Pool, now func() time.Time, services integrations.Services) *integrations.Service {
	s := integrations.NewService(pool, now, services)
	if key := os.Getenv("BOTX_WEBHOOK_KEY"); key != "" {
		if err := s.EnableWebhooks(key); err != nil {
			slog.Warn("webhooks disabled: invalid wrapping key")
		}
	}
	return s
}

func appRoutes(cfg config.Config, pool *pgxpool.Pool, token string, now func() time.Time, services integrations.Services, keys *integrations.Service, ratings *rating.Service) http.Handler {
	policy := identity.NewPolicy(cfg.Auth.AdminTelegramIDs)
	svc := identity.NewService(pool, identity.Options{
		BotToken: token, MaxAge: cfg.Auth.InitDataMaxAge, TTL: cfg.Auth.SessionTTL, RefreshTTL: cfg.Auth.RefreshTTL,
		Policy: policy, Now: now,
	})
	mux := http.NewServeMux()
	markets := marketquery.NewService(services.Markets, ratings, now)
	httpapi.RegisterConnections(mux, svc, keys)
	httpapi.RegisterBotAPI(mux, keys, services.Money, markets)
	httpapi.RegisterBotPublicationsAPI(mux, keys, services.News)
	httpapi.RegisterEconomy(mux, svc, services.Wallet, services.Money, services.Trades)
	httpapi.RegisterPayments(mux, svc, services.Money)
	httpapi.RegisterTrading(mux, svc, services.Trades)
	httpapi.RegisterDividends(mux, svc, services.Dividends)
	httpapi.RegisterListing(mux, svc, services.Listings)
	httpapi.RegisterNews(mux, svc, services.News)
	httpapi.RegisterRating(mux, svc, ratings)
	httpapi.RegisterMCP(mux, svc, keys, cfg.Integrations, policy, ratings, markets)
	httpapi.RegisterPricing(mux, svc, markets, services.Source)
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
