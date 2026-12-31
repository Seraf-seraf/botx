//go:build integration

package migrate

import (
	"errors"
	"testing"
	"testing/fstest"

	"github.com/jackc/pgx/v5/pgconn"
)

func TestBotDividendAuditUpgrade(t *testing.T) {
	ctx := t.Context()
	db := ammDatabase(t)
	files, err := readFiles(sqlFiles)
	if err != nil {
		t.Fatal(err)
	}
	const priorMigrations = 22
	prior := fstest.MapFS{}
	for _, file := range files[:priorMigrations] {
		prior["sql/"+file.name] = &fstest.MapFile{Data: []byte(file.sql)}
	}
	if err := apply(ctx, db, prior, nil); err != nil {
		t.Fatal(err)
	}
	personalMarkets(t, db)
	if _, err := db.Exec(ctx, `INSERT INTO admin_audit(actor_id,request_id,kind,reason,parameters,result)
 VALUES(1,'same','settings','original','{}','{}')`); err != nil {
		t.Fatal(err)
	}
	if err := Apply(ctx, db); err != nil {
		t.Fatal(err)
	}
	const insert = `INSERT INTO admin_audit(actor_id,actor_bot_id,request_id,kind,reason,parameters,result)
 VALUES($1,$2,$3,$4,'bot',$5,$6)`
	const own, other = `{"botId":"1"}`, `{"botId":"2"}`
	if _, err := db.Exec(ctx, insert, nil, 1, "same", "settings", own, own); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(ctx, insert, nil, 2, "same", "settings", other, other); err != nil {
		t.Fatal(err)
	}
	for _, test := range []struct {
		user, bot                      any
		key, kind, input, result, code string
	}{
		{nil, nil, "missing", "settings", own, own, "23514"},
		{1, 1, "both", "settings", own, own, "23514"},
		{nil, 1, "wrong-input", "settings", other, own, "23514"},
		{nil, 1, "wrong-result", "settings", own, other, "23514"},
		{nil, 1, "missing-target", "settings", "{}", "{}", "23514"},
		{nil, 1, "wrong-kind", "issuance", own, own, "23514"},
		{nil, 1, "same", "settings", own, own, "23505"},
	} {
		_, err := db.Exec(ctx, insert, test.user, test.bot, test.key, test.kind, test.input, test.result)
		var pgErr *pgconn.PgError
		if !errors.As(err, &pgErr) || pgErr.Code != test.code {
			t.Fatalf("audit constraint %s: %v", test.key, err)
		}
	}
	if _, err := db.Exec(ctx, `DELETE FROM admin_audit WHERE actor_bot_id=1`); err == nil {
		t.Fatal("bot events must stay immutable")
	}
	if err := Apply(ctx, db); err != nil {
		t.Fatal(err)
	}
	var ok bool
	err = db.QueryRow(ctx, `SELECT count(*)=3 AND count(actor_bot_id)=2
 AND count(*) FILTER (WHERE actor_id=1 AND actor_bot_id IS NULL AND reason='original')=1
 FROM admin_audit WHERE request_id='same'`).Scan(&ok)
	if err != nil || !ok {
		t.Fatal("upgrade changed audit actors", err)
	}
}
