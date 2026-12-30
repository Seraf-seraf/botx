package architecture_test

import (
	"go/ast"
	"go/parser"
	"go/token"
	"io/fs"
	"os"
	"path"
	"slices"
	"strconv"
	"strings"
	"testing"
)

const internal = "github.com/Seraf-seraf/botx/backend/internal/"

// These rules share packages with SQL adapters, so their boundary is file-local.
var ruleFiles = []string{
	"integrations/intent_policy.go",
	"payments/quote_policy.go",
	"pricing/precision.go",
	"pricing/strategy.go",
	"pricing/volume.go",
	"rating/admission.go",
	"trading/confirmation.go",
}

func inPackage(dep, root string) bool {
	return dep == root || strings.HasPrefix(dep, root+"/")
}

func forbidden(file, dep string) bool {
	module, _, _ := strings.Cut(file, "/")
	if module != "httpapi" && inPackage(dep, internal+"httpapi") {
		return true
	}

	db := inPackage(dep, "database/sql") || inPackage(dep, "github.com/jackc/pgx") || inPackage(dep, internal+"postgres")
	switch {
	case module == "httpapi":
		return db
	case module == "marketpolicy":
		switch dep {
		case "time", "cmp", "math", "math/big", "math/bits":
			return false
		}
		return true
	case module == "marketquery", module == "requeststatus", slices.Contains(ruleFiles, file):
		return db || inPackage(dep, internal+"migrate") || inPackage(dep, internal+"trading/reserve") ||
			inPackage(dep, "net/http") || inPackage(dep, "github.com/modelcontextprotocol/go-sdk")
	}
	return false
}

func importPath(t *testing.T, spec *ast.ImportSpec) string {
	t.Helper()
	dep, err := strconv.Unquote(spec.Path.Value)
	if err != nil {
		t.Fatal(err)
	}
	return dep
}

func violations(t *testing.T, file string, src any) []string {
	t.Helper()
	f, err := parser.ParseFile(token.NewFileSet(), path.Join("..", file), src, parser.ImportsOnly)
	if err != nil {
		t.Fatal(err)
	}
	var blocked []string
	for _, spec := range f.Imports {
		if dep := importPath(t, spec); forbidden(file, dep) {
			blocked = append(blocked, dep)
		}
	}
	return blocked
}

func TestImportBoundaries(t *testing.T) {
	seen := make(map[string]bool)
	err := fs.WalkDir(os.DirFS(".."), ".", func(file string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if entry.IsDir() || !strings.HasSuffix(file, ".go") || strings.HasSuffix(file, "_test.go") {
			return nil
		}
		for _, dep := range violations(t, file, nil) {
			t.Errorf("internal/%s imports forbidden dependency %q", file, dep)
		}
		seen[file], seen[path.Dir(file)] = true, true
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	packages := []string{"httpapi", "marketpolicy", "marketquery", "requeststatus", "trading/reserve"}
	for _, target := range append(packages, ruleFiles...) {
		if !seen[target] {
			t.Errorf("no production Go source checked for internal/%s", target)
		}
	}
}

func TestImportRules(t *testing.T) {
	for _, tt := range []struct {
		file, dep string
		blocked   bool
	}{
		{"httpapi/new.go", "github.com/jackc/pgx/v5/pgxpool", true},
		{"httpapi/new.go", "database/sql", true},
		{"httpapi/new.go", internal + "postgres", true},
		{"marketpolicy/new.go", "time", false},
		{"marketpolicy/new.go", internal + "pricing", true},
		{"marketquery/new.go", internal + "pricing", false},
		{"marketquery/new.go", "github.com/modelcontextprotocol/go-sdk/mcp", true},
		{"requeststatus/new.go", "net/http", true},
		{"payments/quote_policy.go", "github.com/jackc/pgx/v5", true},
		{"payments/quote_postgres.go", "github.com/jackc/pgx/v5", false},
		{"pricing/volume.go", "github.com/jackc/pgx/v5", true},
		{"pricing/history.go", "github.com/jackc/pgx/v5", false},
		{"trading/confirmation.go", internal + "trading/reserve", true},
		{"integrations/intent_policy.go", "database/sql/driver", true},
		{"trading/reserve/initial.go", internal + "httpapi", true},
	} {
		src := "package example\nimport alias " + strconv.Quote(tt.dep)
		got := violations(t, tt.file, src)
		if (len(got) > 0) != tt.blocked {
			t.Errorf("%s importing %q: violations = %v, want blocked = %t", tt.file, tt.dep, got, tt.blocked)
		}
	}
}
