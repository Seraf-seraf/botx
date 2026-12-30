package migrate

import (
	"context"
	"crypto/sha256"
	"embed"
	"errors"
	"fmt"
	"io/fs"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

//go:embed sql/*.sql
var sqlFiles embed.FS

const lockKey int64 = 0x424f5458 // BOTX

type migration struct{ name, checksum, sql string }

func readFiles(src fs.FS) ([]migration, error) {
	entries, err := fs.ReadDir(src, "sql")
	if err != nil || len(entries) == 0 {
		return nil, errors.New("missing migrations")
	}
	var files []migration
	for i, entry := range entries {
		name := entry.Name()
		if !strings.HasPrefix(name, fmt.Sprintf("%04d_", i+1)) || !strings.HasSuffix(name, ".sql") || len(name) <= len("0000_.sql") {
			return nil, errors.New("invalid migration sequence")
		}
		b, err := fs.ReadFile(src, "sql/"+name)
		if err != nil || len(strings.TrimSpace(string(b))) == 0 {
			return nil, errors.New("cannot read migration")
		}
		files = append(files, migration{name, fmt.Sprintf("%x", sha256.Sum256(b)), string(b)})
	}
	return files, nil
}

type querier interface {
	Query(context.Context, string, ...any) (pgx.Rows, error)
}

func history(ctx context.Context, q querier, files []migration) (int, error) {
	rows, err := q.Query(ctx, "SELECT version,name,checksum,applied_at IS NOT NULL FROM schema_migrations ORDER BY version")
	if err != nil {
		return 0, errors.New("migration history unavailable")
	}
	defer rows.Close()
	i := 0
	for rows.Next() {
		var version int
		var name, sum string
		var dated bool
		if err := rows.Scan(&version, &name, &sum, &dated); err != nil {
			return 0, errors.New("invalid migration record")
		}
		if !dated || i >= len(files) || version != i+1 ||
			name != files[i].name || sum != files[i].checksum {
			return 0, errors.New("incompatible migration history")
		}
		i++
	}
	if rows.Err() != nil || i == 0 {
		return 0, errors.New("incomplete migration history")
	}
	return i, nil
}

func Check(ctx context.Context, p *pgxpool.Pool) error {
	files, err := readFiles(sqlFiles)
	if err != nil {
		return err
	}
	n, err := history(ctx, p, files)
	if err != nil {
		return err
	}
	if n != len(files) {
		return errors.New("pending migrations")
	}
	return nil
}

// Apply initializes databases without published markets.
func Apply(ctx context.Context, p *pgxpool.Pool) error {
	return ApplyWithMarkets(ctx, p, nil)
}

// ApplyWithMarkets publishes the new quotes in the same transaction that
// funds their buyback. The command supplies the pricing implementation.
func ApplyWithMarkets(ctx context.Context, p *pgxpool.Pool, upgrade func(context.Context, pgx.Tx) error) error {
	return apply(ctx, p, sqlFiles, upgrade)
}

func apply(ctx context.Context, p *pgxpool.Pool, src fs.FS, upgrade func(context.Context, pgx.Tx) error) error {
	files, err := readFiles(src)
	if err != nil {
		return err
	}
	tx, err := p.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.ReadCommitted})
	if err != nil {
		return errors.New("migration begin failed")
	}
	defer tx.Rollback(ctx)
	if _, err := tx.Exec(ctx, "SELECT pg_advisory_xact_lock($1)", lockKey); err != nil {
		return errors.New("migration lock failed")
	}
	var exists bool
	if err := tx.QueryRow(ctx, "SELECT to_regclass('schema_migrations') IS NOT NULL").Scan(&exists); err != nil {
		return errors.New("migration lookup failed")
	}
	n := 0
	if exists {
		n, err = history(ctx, tx, files)
		if err != nil {
			return err
		}
	}
	for i := n; i < len(files); i++ {
		f := files[i]
		if _, err := tx.Exec(ctx, f.sql); err != nil {
			return fmt.Errorf("migration %d failed", i+1)
		}
		if f.name == "0017_amm.sql" {
			var published bool
			if err := tx.QueryRow(ctx, "SELECT EXISTS(SELECT FROM market_price_state)").Scan(&published); err != nil {
				return errors.New("cannot check published markets")
			}
			if published && (upgrade == nil || upgrade(ctx, tx) != nil) {
				return errors.New("AMM quote migration failed")
			}
		}
		if _, err := tx.Exec(ctx, "INSERT INTO schema_migrations(version,name,checksum,applied_at) VALUES ($1,$2,$3,clock_timestamp())", i+1, f.name, f.checksum); err != nil {
			return fmt.Errorf("record migration %d failed", i+1)
		}
	}
	if err := tx.Commit(ctx); err != nil {
		return errors.New("migration commit not confirmed")
	}
	return nil
}
