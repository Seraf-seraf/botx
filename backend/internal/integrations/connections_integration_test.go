//go:build integration

package integrations

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/Seraf-seraf/botx/backend/internal/listing"
	"github.com/Seraf-seraf/botx/backend/internal/migrate"
	"github.com/Seraf-seraf/botx/backend/internal/news"
	"github.com/Seraf-seraf/botx/backend/internal/payments"
	"github.com/Seraf-seraf/botx/backend/internal/pricing"
	"github.com/Seraf-seraf/botx/backend/internal/trading"
	"github.com/jackc/pgx/v5/pgxpool"
)

func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func player(id int64) identity.Principal {
	return identity.Principal{Kind: "player", Roles: []string{"player"}, User: identity.User{ID: id, TelegramID: id * 10}}
}

func admin(id int64) identity.Principal {
	p := player(id)
	p.Roles = append(p.Roles, "admin")
	return p
}

func NewTestServices(db *pgxpool.Pool, now func() time.Time) Services {
	return Services{
		Wallet:   economy.NewService(db),
		Money:    payments.NewService(db, now),
		Trades:   trading.NewService(db, now),
		Markets:  pricing.NewService(db, now),
		Source:   pricing.NewSource(db, now),
		Listings: listing.NewService(db),
		News:     news.NewService(db, now),
	}
}

func fixture(t *testing.T) *Service {
	t.Helper()
	ctx := t.Context()
	dsn := os.Getenv("BOTX_TEST_DATABASE_URL")
	if dsn == "" {
		t.Fatal("missing BOTX_TEST_DATABASE_URL")
	}
	cfg, err := pgxpool.ParseConfig(dsn)
	must(t, err)
	schema := fmt.Sprintf("integrations_%d", time.Now().UnixNano())
	cfg.ConnConfig.RuntimeParams["search_path"] = schema
	db, err := pgxpool.NewWithConfig(ctx, cfg)
	must(t, err)
	t.Cleanup(db.Close)
	_, err = db.Exec(ctx, "CREATE SCHEMA "+schema)
	must(t, err)
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if _, err := db.Exec(ctx, "DROP SCHEMA "+schema+" CASCADE"); err != nil {
			t.Error(err)
		}
	})
	must(t, migrate.Apply(ctx, db))
	// The first two bots deliberately have the other owner's numeric ID.
	_, err = db.Exec(ctx, `INSERT INTO users(telegram_id,username,created_at)
 SELECT n*10,'user_'||n,now() FROM generate_series(1,4) n;
 INSERT INTO bots(telegram_id,owner_user_id,username) VALUES(101,2,'first_bot'),(102,1,'second_bot'),(103,2,'third_bot');
 INSERT INTO listing_applications(owner_user_id,draft) SELECT 2,'{}' FROM generate_series(1,4)`)
	must(t, err)
	now := func() time.Time { return time.Date(2026, 12, 27, 10, 15, 0, 0, time.UTC) }
	return NewService(db, now, NewTestServices(db, now))
}

func issue(t *testing.T, s *Service, p identity.Principal, botID int64, cmd KeyCommand) (Connection, string) {
	t.Helper()
	r, key, err := s.IssueKey(t.Context(), p, botID, cmd)
	must(t, err)
	if key == "" || r.Status != "confirmed" || r.Connection.ID <= 0 || r.Connection.BotID != botID || r.Connection.OwnerID != p.ID || r.Connection.Mask == "" || r.Connection.RevokedAt != nil {
		t.Fatal("expected a new credential for the verified bot")
	}
	return r.Connection, key
}

func TestKeyOwnership(t *testing.T) {
	s, ctx, owner := fixture(t), t.Context(), player(2)
	cmd := KeyCommand{Command: Command{RequestID: "new"}, Scopes: []string{"history", "payments"}}
	for _, id := range []int64{2, 4, 101} {
		if _, _, err := s.IssueKey(ctx, owner, id, cmd); !errors.Is(err, economy.ErrMissing) {
			t.Errorf("issued key by unrelated ID %d: %v", id, err)
		}
	}
	c, key := issue(t, s, owner, 1, cmd)
	other, otherKey := issue(t, s, player(1), 2, cmd)
	if c.ID == other.ID || key == otherKey {
		t.Fatal("owners shared credentials")
	}
	if _, err := s.OwnerConnections(ctx, player(1), 1, 0); !errors.Is(err, economy.ErrMissing) {
		t.Fatal(err)
	}
	if _, err := s.AdminConnection(ctx, owner, c.ID); !errors.Is(err, identity.ErrForbidden) {
		t.Fatal(err)
	}
	view, err := s.AdminConnection(ctx, admin(3), c.ID)
	must(t, err)
	if !reflect.DeepEqual(view, c) {
		t.Fatal("admin should see the connection and mask")
	}
	if _, err := s.RevokeConnection(ctx, owner, 3, c.ID, Command{"wrong", c.Revision}); !errors.Is(err, economy.ErrMissing) {
		t.Fatal("wrong botId accepted", err)
	}
	if _, err := s.SetScopes(ctx, player(1), 2, c.ID, Command{"wrong", c.Revision}, []string{"transfers"}); !errors.Is(err, economy.ErrMissing) {
		t.Fatal("wrong connection", err)
	}
	if _, err := s.ConnectionRequest(ctx, owner, 3, cmd.RequestID); !errors.Is(err, economy.ErrMissing) {
		t.Fatal("unrelated receipt disclosed", err)
	}
	if _, _, err := s.IssueKey(ctx, owner, 3, cmd); !errors.Is(err, economy.ErrConflict) {
		t.Fatal("same key, different object", err)
	}
	cmd.RequestID = "invalid"
	cmd.Scopes = []string{"admin"}
	if _, _, err := s.IssueKey(ctx, owner, 1, cmd); !errors.Is(err, economy.ErrInvalid) {
		t.Fatal("unknown scope", err)
	}
}

func TestKeyLifecycle(t *testing.T) {
	s, ctx, owner := fixture(t), t.Context(), player(2)
	cmd := KeyCommand{Command: Command{RequestID: "new"}, Scopes: []string{"payments", "history"}}
	first, key := issue(t, s, owner, 1, cmd)
	cmd.Scopes = []string{"history", "payments", "history"}
	replay, secret, err := s.IssueKey(ctx, owner, 1, cmd)
	must(t, err)
	if secret != "" || !reflect.DeepEqual(first, replay.Connection) {
		t.Fatal("repeat changed the outcome or disclosed the key")
	}
	receipt, err := s.ConnectionRequest(ctx, owner, 1, "new")
	must(t, err)
	if !reflect.DeepEqual(receipt, replay) {
		t.Fatal("request recovery changed the result")
	}
	raw, err := json.Marshal(receipt)
	must(t, err)
	if strings.Contains(string(raw), key) {
		t.Fatal("secret in receipt")
	}
	cmd.Scopes = []string{"transfers"}
	if _, _, err := s.IssueKey(ctx, owner, 1, cmd); !errors.Is(err, economy.ErrConflict) {
		t.Fatal(err)
	}
	access, err := s.AuthenticateKey(ctx, key)
	must(t, err)
	if access.BotID != 1 || !slices.Equal(access.Scopes, []string{"history", "payments"}) {
		t.Fatal("unexpected access")
	}
	change := Command{"edit", first.Revision}
	updated, err := s.SetScopes(ctx, owner, 1, first.ID, change, []string{"transfers"})
	must(t, err)
	if updated.Connection.Revision != first.Revision+1 || updated.Connection.Mask != first.Mask {
		t.Fatal("scope edit changed key or missed revision")
	}
	tx, err := s.db.Begin(ctx)
	must(t, err)
	defer tx.Rollback(ctx)
	if err := access.CheckTx(ctx, tx, "payments"); !errors.Is(err, identity.ErrForbidden) {
		t.Fatal("retained old scope", err)
	}
	must(t, tx.Rollback(ctx))
	changed, err := s.AuthenticateKey(ctx, key)
	must(t, err)
	if !slices.Equal(changed.Scopes, []string{"transfers"}) {
		t.Fatal("scope change missing")
	}
	old := Command{"stale", first.Revision}
	stale, err := s.RevokeConnection(ctx, owner, 1, first.ID, old)
	must(t, err)
	if stale.Code != "stale" || stale.Status != "rejected" {
		t.Fatal(stale)
	}
	cmd = KeyCommand{Command: Command{"rotate", updated.Connection.Revision}, ConnectionID: first.ID, Scopes: changed.Scopes}
	rotated, nextKey := issue(t, s, owner, 1, cmd)
	if nextKey == key || rotated.ID != first.ID || rotated.Revision != updated.Connection.Revision+1 {
		t.Fatal("rotation did not replace the credential")
	}
	assertRevoked(t, s, key, changed)
	active, err := s.AuthenticateKey(ctx, nextKey)
	must(t, err)
	revoked, err := s.RevokeConnection(ctx, owner, 1, first.ID, Command{"revoke", rotated.Revision})
	must(t, err)
	if revoked.Connection.RevokedAt == nil || revoked.Status != "confirmed" {
		t.Fatal(revoked)
	}
	reconnected, lastKey := issue(t, s, owner, 1, KeyCommand{Command: Command{RequestID: "again"}, Scopes: []string{"quotes"}})
	if reconnected.ID == first.ID || lastKey == nextKey {
		t.Fatal("old connection reactivated")
	}
	later := NewService(s.db, s.now, NewTestServices(s.db, s.now))
	assertRevoked(t, later, nextKey, active)
	if _, err := later.AuthenticateKey(ctx, lastKey); err != nil {
		t.Fatal(err)
	}
	prior, err := later.RevokeConnection(ctx, owner, 1, first.ID, old)
	must(t, err)
	if !reflect.DeepEqual(stale, prior) {
		t.Fatal("business rejection not retained")
	}
	page, err := later.OwnerConnections(ctx, owner, 1, 0)
	must(t, err)
	if len(page.Items) != 2 || page.Items[0].ID != reconnected.ID || page.Items[1].RevokedAt == nil {
		t.Fatal("unexpected connection history")
	}
	for _, table := range []string{"connections", "credential_digests", "integration_events"} {
		var dump string
		must(t, s.db.QueryRow(ctx, "SELECT jsonb_agg(t)::text FROM "+table+" t").Scan(&dump))
		for _, k := range []string{key, nextKey, lastKey} {
			if strings.Contains(dump, k) {
				t.Fatalf("plaintext key in %s", table)
			}
		}
	}
	var digests, events int
	must(t, s.db.QueryRow(ctx, "SELECT (SELECT count(*) FROM credential_digests),(SELECT count(*) FROM integration_events)").Scan(&digests, &events))
	if digests != 3 || events != 6 {
		t.Fatalf("unexpected credentials %d, events %d", digests, events)
	}
}

func assertRevoked(t *testing.T, s *Service, key string, a BotAccess) {
	t.Helper()
	ctx := t.Context()
	if _, err := s.AuthenticateKey(ctx, key); !errors.Is(err, identity.ErrUnauthorized) {
		t.Fatal("old credential accepted", err)
	}
	tx, err := s.db.Begin(ctx)
	must(t, err)
	defer tx.Rollback(ctx)
	if err := a.CheckTx(ctx, tx, "transfers"); !errors.Is(err, identity.ErrUnauthorized) {
		t.Fatal("stale authorization accepted", err)
	}
}

func TestConcurrentRotationAndRevocation(t *testing.T) {
	s, ctx, owner := fixture(t), t.Context(), player(2)
	c, key := issue(t, s, owner, 1, KeyCommand{Command: Command{RequestID: "new"}, Scopes: []string{"payments"}})
	type outcome struct {
		r   ConnectionResult
		key string
		err error
	}
	rotations := make(chan outcome, 1)
	go func() {
		r, secret, err := s.IssueKey(ctx, owner, 1, KeyCommand{Command: Command{"rotate", c.Revision}, ConnectionID: c.ID, Scopes: c.Scopes})
		rotations <- outcome{r, secret, err}
	}()
	revoke, err := s.RevokeConnection(ctx, owner, 1, c.ID, Command{"revoke", c.Revision})
	rotation := <-rotations
	must(t, err)
	must(t, rotation.err)
	if _, err := s.AuthenticateKey(ctx, key); !errors.Is(err, identity.ErrUnauthorized) {
		t.Fatal("original key remains active")
	}
	switch {
	case revoke.Status == "confirmed" && rotation.r.Code == "stale":
		if rotation.key != "" {
			t.Fatal("issued credential after revocation")
		}
	case rotation.r.Status == "confirmed" && revoke.Code == "stale":
		if _, err := s.AuthenticateKey(ctx, rotation.key); err != nil {
			t.Fatal(err)
		}
	default:
		t.Fatal("expected exactly one change at the requested revision")
	}
}

func TestGrantExpiry(t *testing.T) {
	s, ctx := fixture(t), t.Context()
	for i, offset := range []time.Duration{-time.Microsecond, 0, time.Microsecond} {
		hash := sha256.Sum256([]byte{byte(i)})
		_, err := s.db.Exec(ctx, `INSERT INTO oauth_grants(kind,digest,request_id,client_id,audience,session,created_at,expires_at)
 VALUES('request',$1,'r','public','client','{}',$2,$3)`, hash[:], s.now().Add(-time.Hour), s.now().Add(offset))
		must(t, err)
	}
	issue(t, s, player(2), 1, KeyCommand{Command: Command{RequestID: "permanent"}, Scopes: []string{"quotes"}})
	must(t, s.CleanupExpiredGrants(ctx))
	var grants, creds, events int
	must(t, s.db.QueryRow(ctx, `SELECT (SELECT count(*) FROM oauth_grants),(SELECT count(*) FROM credential_digests),(SELECT count(*) FROM integration_events)`).Scan(&grants, &creds, &events))
	if grants != 1 || creds != 1 || events != 1 {
		t.Fatalf("unexpected cleanup %d %d %d", grants, creds, events)
	}
}
