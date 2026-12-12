package postgres

import (
	"strings"
	"testing"

	"github.com/Seraf-seraf/botx/backend/internal/config"
)

func TestInvalidDSN(t *testing.T) {
	p, err := Open(t.Context(), config.Config{DSN: "postgres://MARKER:%zz@bad", MaxConns: 1})
	if err == nil || p != nil || strings.Contains(err.Error(), "MARKER") {
		t.Fatal("invalid DSN exposed or accepted")
	}
}
