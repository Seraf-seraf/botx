//go:build integration

package migrate

import "testing"

func TestAppliedMigrationHistory(t *testing.T) {
	ctx := t.Context()
	db := ammDatabase(t)
	if err := Apply(ctx, db); err != nil {
		t.Fatal(err)
	}
	exec := func(statement string) {
		t.Helper()
		if _, err := db.Exec(ctx, statement); err != nil {
			t.Fatal(err)
		}
	}
	// The journal retains the checksum of the file that was actually applied.
	exec("UPDATE schema_migrations SET checksum='previous' WHERE version=5")
	if err := Check(ctx, db); err != nil {
		t.Fatal(err)
	}
	if err := Apply(ctx, db); err != nil {
		t.Fatal(err)
	}
	var sum string
	if err := db.QueryRow(ctx, "SELECT checksum FROM schema_migrations WHERE version=5").Scan(&sum); err != nil || sum != "previous" {
		t.Fatal("applied migration was rewritten", sum, err)
	}

	reject := func() {
		t.Helper()
		if Check(ctx, db) == nil || Apply(ctx, db) == nil {
			t.Fatal("accepted inconsistent migration history")
		}
	}
	exec("UPDATE schema_migrations SET name='renamed.sql' WHERE version=5")
	reject()
	exec("UPDATE schema_migrations SET name='0005_pricing.sql' WHERE version=5")
	exec("ALTER TABLE schema_migrations ALTER COLUMN applied_at DROP NOT NULL")
	exec("UPDATE schema_migrations SET applied_at=NULL WHERE version=5")
	reject()
	exec("DELETE FROM schema_migrations WHERE version=5")
	reject()
}
