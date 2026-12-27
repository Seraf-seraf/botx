//go:build integration

package economy

import (
	"bytes"
	"encoding/json"
	"errors"
	"testing"

	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/jackc/pgx/v5/pgconn"
)

func botFixture(t *testing.T) *Service {
	t.Helper()
	s := fixture(t)
	_, err := s.db.Exec(t.Context(), `INSERT INTO bots(telegram_id,owner_user_id,username)
 VALUES (80,2,'service_bot'), (90,3,'other_bot')`)
	must(t, err)
	return s
}

func TestBotLedgerIdentity(t *testing.T) {
	ctx := t.Context()
	s := botFixture(t)
	fund(t, s, 1000)
	// User 1 and bot 1 may both have a request named "init".
	_, err := s.db.Exec(ctx, `INSERT INTO bot_requests(actor_bot_id,request_id,fingerprint,result)
 VALUES (1,'init',repeat('x',32)::bytea,'{"kind":"reward"}')`)
	must(t, err)
	const insert = `INSERT INTO operations(actor_id,actor_bot_id,initiator,request_id,kind,amount_minor,total_minor,revision,reason,status,code)
 VALUES($1,$2,$3,'init',$4,0,0,1,'test','rejected','insufficient_funds')`
	_, err = s.db.Exec(ctx, insert, nil, 1, "bot", "reward")
	must(t, err)
	for _, test := range []struct {
		user, bot                 any
		initiator, kind, sqlState string
	}{
		{nil, 1, "bot", "reward", "23505"},
		{nil, nil, "user", "transfer", "23514"},
		{2, 1, "bot", "transfer", "23514"},
		{2, nil, "bot", "transfer", "23514"},
		{nil, 1, "bot", "issuance", "23514"},
		{nil, 1, "admin", "reward", "23514"},
		{nil, 100, "bot", "payment", "23503"},
	} {
		_, err = s.db.Exec(ctx, insert, test.user, test.bot, test.initiator, test.kind)
		var pgErr *pgconn.PgError
		if !errors.As(err, &pgErr) || pgErr.Code != test.sqlState {
			t.Fatalf("%+v: %v", test, err)
		}
	}
	if _, err = s.db.Exec(ctx, "DELETE FROM bot_requests"); err == nil {
		t.Fatal("bot request deleted")
	}
	p := player(1)
	p.Kind = "bot"
	if _, err = s.Submit(ctx, p, command(t, s, "mint", "issuance", 0, 30)); err != identity.ErrForbidden {
		t.Fatal(err)
	}
	if _, err = s.Lookup(ctx, p, "init"); err != identity.ErrForbidden {
		t.Fatal(err)
	}
	original, err := s.Lookup(ctx, player(1), "init")
	must(t, err)
	if original.Kind != "reserve" || original.Amount != 1000 {
		t.Fatal(original)
	}
}

func TestBotWallet(t *testing.T) {
	ctx := t.Context()
	s := botFixture(t)
	read := func(a Actor, id int64) (BotWallet, error) {
		tx, err := s.db.Begin(ctx)
		if err != nil {
			return BotWallet{}, err
		}
		defer tx.Rollback(ctx)
		w, err := BotWalletTx(ctx, tx, a, id)
		if err != nil {
			return BotWallet{}, err
		}
		return w, tx.Commit(ctx)
	}
	for _, a := range []Actor{{UserID: 1}, {UserID: 80}, {BotID: 2}, {UserID: 2, BotID: 1}, {}} {
		if _, err := read(a, 1); !errors.Is(err, ErrMissing) {
			t.Fatalf("unauthorized wallet %+v: %v", a, err)
		}
	}
	if _, err := read(Actor{UserID: 2}, 80); err != ErrMissing {
		t.Fatal("Telegram ID used as a bot key", err)
	}
	var count int
	must(t, s.db.QueryRow(ctx, `SELECT count(*) FROM wallets WHERE kind='bot'`).Scan(&count))
	if count != 0 {
		t.Fatal("wallet created on denied access")
	}
	type outcome struct {
		wallet BotWallet
		err    error
	}
	out := make(chan outcome, 2)
	start := make(chan struct{})
	for _, a := range []Actor{{UserID: 2}, {BotID: 1}} {
		go func() {
			<-start
			w, err := read(a, 1)
			out <- outcome{w, err}
		}()
	}
	close(start)
	for range 2 {
		got := <-out
		must(t, got.err)
		if got.wallet != (BotWallet{BotID: 1, Username: "service_bot"}) {
			t.Fatal(got.wallet)
		}
	}
	var empty bool
	must(t, s.db.QueryRow(ctx, `SELECT (SELECT count(*) FROM wallets WHERE kind='bot')=1
 AND NOT EXISTS(SELECT 1 FROM operations) AND NOT EXISTS(SELECT 1 FROM markets)
 AND NOT EXISTS(SELECT 1 FROM postings) AND NOT EXISTS(SELECT 1 FROM wallets WHERE available_minor<>0)`).Scan(&empty))
	if !empty {
		t.Fatal("unexpected listing, issuance or multiple wallets")
	}
}

func TestBotRequestNamespace(t *testing.T) {
	ctx := t.Context()
	s := botFixture(t)
	fund(t, s, 150)
	tx, err := s.db.Begin(ctx)
	must(t, err)
	defer tx.Rollback(ctx)
	bot := Actor{BotID: 1}
	if _, _, err := bot.Request(ctx, tx, "init"); err != ErrMissing {
		t.Fatal("bot inherited user request", err)
	}
	l := ledger{tx: tx, ctx: ctx, actorBot: 1, key: "init", kind: "reward", revision: 1}
	r := Result{Kind: "reward", Status: "rejected", RequestID: "init", Code: "insufficient_funds"}
	must(t, l.recordAs(&r, "bot", nil, nil))
	hash := [32]byte{31: 5}
	must(t, bot.SaveRequestTx(ctx, tx, "init", hash[:], r))
	must(t, tx.Commit(ctx))
	for _, a := range []Actor{{UserID: 1}, bot} {
		raw, digest, err := a.Request(ctx, s.db, "init")
		must(t, err)
		var got Result
		must(t, json.Unmarshal(raw, &got))
		if a == bot {
			if got.Kind != "reward" || got.OperationID != r.OperationID || !bytes.Equal(digest, hash[:]) {
				t.Fatal(got)
			}
		} else if got.Kind != "reserve" || got.OperationID == r.OperationID {
			t.Fatal(got)
		}
	}
	if _, _, err := (Actor{UserID: 1, BotID: 1}).Request(ctx, s.db, "init"); err != ErrInvalid {
		t.Fatal("ambiguous request", err)
	}
}
