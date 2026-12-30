//go:build integration

package migrate

import (
	"testing"
	"testing/fstest"
	"time"
)

func TestBotPublicationUpgrade(t *testing.T) {
	ctx := t.Context()
	db := ammDatabase(t)
	files, err := readFiles(sqlFiles)
	if err != nil {
		t.Fatal(err)
	}
	prior := fstest.MapFS{}
	const priorMigrations = 17
	for _, f := range files[:priorMigrations] {
		prior["sql/"+f.name] = &fstest.MapFile{Data: []byte(f.sql)}
	}
	if err := apply(ctx, db, prior, nil); err != nil {
		t.Fatal(err)
	}
	for _, statement := range []string{
		`INSERT INTO users(telegram_id,username,created_at) VALUES (10,'owner',now())`,
		`INSERT INTO bots(telegram_id,owner_user_id,username) VALUES (50,1,'example_bot')`,
	} {
		if _, err := db.Exec(ctx, statement); err != nil {
			t.Fatal(err)
		}
	}
	tx, err := db.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	var publicationID int64
	if err := tx.QueryRow(ctx, `INSERT INTO publications(source,bot_id,author_id,revision,latest_revision,status,updated_at)
 VALUES ('bot',1,1,1,1,'draft',now()) RETURNING id`).Scan(&publicationID); err != nil {
		t.Fatal(err)
	}
	if _, err := tx.Exec(ctx, `INSERT INTO publication_revisions(publication_id,revision,author_id,content,created_at)
 VALUES ($1,1,1,'{"category":"update","title":"Old draft","body":"Existing content"}',now())`, publicationID); err != nil {
		t.Fatal(err)
	}
	if err := tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	if err := Apply(ctx, db); err != nil {
		t.Fatal(err)
	}
	if err := Apply(ctx, db); err != nil {
		t.Fatalf("second apply: %v", err)
	}
	var ok bool
	if err := db.QueryRow(ctx, `SELECT count(*)=1 AND max(content->>'title')='Old draft'
AND bool_and(bot_connection_id IS NULL) FROM publication_revisions`).Scan(&ok); err != nil || !ok {
		t.Fatalf("historical revision changed: ok=%v err=%v", ok, err)
	}
	var connectionID int64
	if err := db.QueryRow(ctx, `INSERT INTO connections(owner_user_id,bot_id,audience,mask,created_at,updated_at)
VALUES (1,1,'http','mask', $1,$1) RETURNING id`, time.Now()).Scan(&connectionID); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(ctx, `INSERT INTO publication_revisions(publication_id,revision,author_id,content,created_at,bot_connection_id)
 VALUES ($1,2,1,'{"category":"update","title":"Bot edit","body":"New content"}',now(),$2)`, publicationID, connectionID); err != nil {
		t.Fatal(err)
	}
	if err := db.QueryRow(ctx, "SELECT bot_connection_id=$1 FROM publication_revisions WHERE publication_id=$2 AND revision=2", connectionID, publicationID).Scan(&ok); err != nil || !ok {
		t.Fatalf("bot marker was not stored: ok=%v err=%v", ok, err)
	}
	if err := Check(ctx, db); err != nil {
		t.Fatal(err)
	}
}
