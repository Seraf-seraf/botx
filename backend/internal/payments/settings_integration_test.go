//go:build integration

package payments

import (
	"context"
	"crypto/sha256"
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/Seraf-seraf/botx/backend/internal/migrate"
	"github.com/jackc/pgx/v5/pgxpool"
)

func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func player(id int64) identity.Principal {
	return identity.Principal{Kind: "player", User: identity.User{ID: id, TelegramID: id * 10}, Roles: []string{"player"}}
}

func admin() identity.Principal {
	p := player(1)
	p.Roles = append(p.Roles, "admin")
	return p
}

func testPool(t *testing.T) *pgxpool.Pool {
	t.Helper()
	ctx := t.Context()
	dsn := os.Getenv("BOTX_TEST_DATABASE_URL")
	if dsn == "" {
		t.Fatal("missing BOTX_TEST_DATABASE_URL")
	}
	cfg, err := pgxpool.ParseConfig(dsn)
	must(t, err)
	schema := fmt.Sprintf("payments_%d", time.Now().UnixNano())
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
	return db
}

// Reproduce the migration history read by migrate.Apply on an existing installation.
func installPriorSchema(t *testing.T, db *pgxpool.Pool, version int) {
	t.Helper()
	files, err := filepath.Glob("../migrate/sql/*.sql")
	must(t, err)
	for i, path := range files[:version] {
		raw, err := os.ReadFile(path)
		must(t, err)
		_, err = db.Exec(t.Context(), string(raw))
		must(t, err)
		_, err = db.Exec(t.Context(), `INSERT INTO schema_migrations(version,name,checksum,applied_at)
 VALUES($1,$2,$3,now())`, i+1, filepath.Base(path), fmt.Sprintf("%x", sha256.Sum256(raw)))
		must(t, err)
	}
}

func TestPaymentSettings(t *testing.T) {
	ctx := t.Context()
	db := testPool(t)
	must(t, migrate.Apply(ctx, db))
	_, err := db.Exec(ctx, "INSERT INTO users(telegram_id,created_at) VALUES (10,now())")
	must(t, err)
	s := economy.NewService(db)
	settings, err := s.GetSettings(ctx, admin())
	must(t, err)
	for k, v := range map[string]string{"transferRate": "0.5", "paymentRate": "0.5", "rewardRate": "0", "adminRate": "0"} {
		if settings.Values[k] != v {
			t.Errorf("default %s: got %q, want %s", k, settings.Values[k], v)
		}
	}
	for k, values := range map[string]map[string]string{
		"limit":                      {"rewardLimitMinor": "1"},
		"period":                     {"rewardBudgetMinor": "2000", "rewardPeriodSeconds": "3600"},
		"incomplete_transfer_budget": {"transferBudgetMinor": "2000"},
	} {
		settings, err = s.GetSettings(ctx, admin())
		must(t, err)
		_, err = s.ChangeSettings(ctx, admin(), economy.Change{RequestID: k, Revision: settings.Revision, Confirmed: true, Reason: "test", Values: values})
		if err != economy.ErrInvalid {
			t.Errorf("%s accepted: %v", k, err)
		}
	}
	changed, err := s.ChangeSettings(ctx, admin(), economy.Change{RequestID: "new-rate", Revision: settings.Revision, Confirmed: true, Reason: "test", Values: map[string]string{"transferRate": "1"}})
	must(t, err)
	settings, err = s.GetSettings(ctx, admin())
	must(t, err)
	if changed.Status != "confirmed" || settings.Values["transferRate"] != "1" || settings.Values["paymentRate"] != "0.5" {
		t.Errorf("independent rates: %+v", settings)
	}
}

func TestPaymentsUpgrade(t *testing.T) {
	for _, version := range []int{6, 7} {
		t.Run(fmt.Sprintf("from_%d", version), func(t *testing.T) {
			ctx := t.Context()
			db := testPool(t)
			installPriorSchema(t, db, version)
			// Seed the reserve and grant recorded by the pre-payments ledger.
			// The current service can only run after all migrations are applied.
			_, err := db.Exec(ctx, `INSERT INTO users(telegram_id,created_at) VALUES (10,now()),(20,now());
 INSERT INTO bots(telegram_id,owner_user_id,username) VALUES (55,2,'verified_bot');
 UPDATE wallets SET available_minor=500,revision=2 WHERE kind='system';
 INSERT INTO wallets(kind,owner_id,available_minor,revision) VALUES ('user',2,500,1);
 INSERT INTO operations(actor_id,initiator,request_id,kind,amount_minor,total_minor,revision,reason,status,code) VALUES
 (1,'admin','legacy','reserve',1000,1000,1,'reserve','confirmed',''),
 (2,'BOTX','hello','grant',500,500,1,'initial grant','confirmed','');
 INSERT INTO postings(operation_id,wallet_id,delta_minor,before_minor,after_minor) VALUES
 (1,1,1000,0,1000),(2,1,-500,1000,500),(2,2,500,0,500);
 INSERT INTO economy_requests(actor_id,request_id,fingerprint,result) VALUES
 (1,'legacy','\xb22ab578cb4c409e9855ba526e4c55cb4b1f1e1b783bbeb7b8ddba2c2a571556',
 '{"requestId":"legacy","operationId":"1","kind":"reserve","status":"confirmed","amountMinor":"1000","totalMinor":"1000","revision":"1"}'),
 (2,'hello','\x1495e5ae9b25c03a34d2ff8ae5cb195c9f6d85a9caa6252a8d31a8d8a8fbf373',
 '{"requestId":"hello","operationId":"2","kind":"grant","status":"confirmed","amountMinor":"500","totalMinor":"500","revision":"1"}');
 UPDATE economy_settings SET values_json=values_json || '{"startMinor":"500","transferRate":"0","rewardRate":"9","paymentEnabled":"false","transferLimitMinor":"30","rewardBudgetMinor":"200","rewardPeriodSeconds":"3600","rewardLimitMinor":"2"}';`)
			must(t, err)
			// Old settings snapshots must remain intact even though their fields are no longer active.
			_, err = db.Exec(ctx, `INSERT INTO admin_audit(actor_id,request_id,kind,reason,parameters,result)
 SELECT 1,'prior-settings','settings','previous policy',values_json,'{}' FROM economy_settings`)
			must(t, err)
			must(t, migrate.Apply(ctx, db))
			must(t, migrate.Check(ctx, db))
			s := economy.NewService(db)
			v2, err := s.GetSettings(ctx, admin())
			must(t, err)
			for k, expected := range map[string]string{"startMinor": "500", "transferRate": "0", "paymentRate": "0.5", "rewardRate": "9", "adminRate": "0", "paymentEnabled": "false", "transferLimitMinor": "30", "rewardBudgetMinor": "", "rewardPeriodSeconds": "", "rewardLimitMinor": ""} {
				if v2.Values[k] != expected {
					t.Errorf("upgrade %s: got %q, want %q", k, v2.Values[k], expected)
				}
			}
			repeated, err := s.Submit(ctx, admin(), economy.TreasuryCommand{
				Order:     economy.Order{Kind: "reserve", Target: "system", Amount: 1000},
				RequestID: "legacy", Reason: "reserve", Confirmed: true,
				Confirmation: "e74a1be552f66fd7c8689cb43ab5cf03f235b47d39aa02346d7943800b878aed",
			})
			must(t, err)
			grant, err := s.EnsureInitialGrant(ctx, player(2), "hello")
			must(t, err)
			if grant.OperationID != 2 || grant.Status != "confirmed" || grant.Amount != 500 {
				t.Fatal(grant)
			}
			receipt, err := s.Receipt(ctx, player(2), grant.OperationID)
			must(t, err)
			w, err := s.Wallet(ctx, player(2))
			must(t, err)
			if repeated.OperationID != 1 || repeated.Status != "confirmed" || receipt.Amount != 500 || w.Available != 500 || !w.Granted {
				t.Fatal(repeated, receipt, w)
			}
			var valid bool
			must(t, db.QueryRow(ctx, `SELECT
 (SELECT count(*) FROM operations)=2 AND (SELECT count(*) FROM wallets)=2
 AND (SELECT available_minor FROM wallets WHERE kind='system')=500
 AND (SELECT parameters->>'rewardLimitMinor' FROM admin_audit WHERE request_id='prior-settings')='2'
 AND NOT EXISTS (SELECT 1 FROM transfer_permissions)`).Scan(&valid))
			if !valid {
				t.Fatal("migration changed existing balances, history or permissions")
			}
			svc := NewService(db, time.Now)
			if _, err := svc.BotWallet(ctx, admin(), 1); err != economy.ErrMissing {
				t.Fatal("admin read another owner wallet", err)
			}
			forged := player(2)
			forged.Kind = "bot"
			if _, err := svc.BotWallet(ctx, forged, 1); err != identity.ErrForbidden {
				t.Fatal("impersonation", err)
			}
			wallet, err := svc.BotWallet(ctx, player(2), 1)
			must(t, err)
			if wallet.BotID != 1 || wallet.Available != 0 || wallet.Username != "verified_bot" {
				t.Fatal(wallet)
			}
		})
	}
}

func TestPaymentsUpgradePause(t *testing.T) {
	ctx := t.Context()
	db := testPool(t)
	installPriorSchema(t, db, 11)
	_, err := db.Exec(ctx, `INSERT INTO users(telegram_id,created_at) VALUES(10,now()),(20,now());
 INSERT INTO bots(telegram_id,owner_user_id,username) VALUES(101,1,'live_bot'),(102,1,'stopped_bot');
 INSERT INTO transfer_permissions(user_id,bot_id,per_transfer_minor,budget_minor,spent_minor,revision,updated_at,revoked_at)
 VALUES(2,1,100,1000,101,2,now(),NULL),(2,2,300,3000,151,7,now(),now());
 INSERT INTO economy_requests(actor_id,request_id,fingerprint,result) VALUES (2,'old','old',
 '{"requestId":"old","status":"confirmed","kind":"permission_update","permission":{"id":"1","userId":"2","botId":"1","revision":"2","status":"active","spentMinor":"101","remainingMinor":"899"}}');
 INSERT INTO transfer_permission_events(permission_id,actor_id,request_id,kind,reason,parameters,previous,result,created_at)
 SELECT 1,actor_id,request_id,'permission_update','','{}','{}',result,now() FROM economy_requests WHERE request_id='old'`)
	must(t, err)
	must(t, migrate.Apply(ctx, db))
	must(t, migrate.Check(ctx, db))
	must(t, migrate.Apply(ctx, db))
	var valid bool
	must(t, db.QueryRow(ctx, `SELECT (SELECT count(*) FROM transfer_permissions WHERE NOT paused)=2
 AND (SELECT count(*) FROM transfer_permission_events)=1 AND (SELECT count(*) FROM schema_migrations WHERE version=12)=1`).Scan(&valid))
	if !valid {
		t.Fatal("upgrade changed prior permission history")
	}
	s := NewService(db, time.Now)
	page, err := s.Permissions(ctx, player(2), 0)
	must(t, err)
	if page.Total != 2 || page.Active != 1 || len(page.Items) != 2 {
		t.Fatal(page)
	}
	a, b := page.Items[1], page.Items[0]
	if a.Status != "active" || a.Spent != 101 || a.Revision != 2 || a.Remaining != 899 ||
		b.Status != "revoked" || b.Spent != 151 || b.Revision != 7 || b.Remaining != 2849 {
		t.Fatal(page)
	}
	old, err := s.LookupPermission(ctx, player(2), "old")
	must(t, err)
	if old.Permission.Revision != 2 || old.Permission.Spent != 101 || old.Permission.Status != "active" {
		t.Fatal(old)
	}
}
