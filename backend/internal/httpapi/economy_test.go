package httpapi

import (
	"testing"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
)

func TestEconomyBody(t *testing.T) {
	for _, s := range []string{`{"reason":"a","Reason":"b"}`, `{"values":{"buyRate":"0","buyRate":"10"}}`, `{}{}`, `{"actor":"me"}`, `{"values":{"buyRate":null}}`, `{"reason":null}`} {
		if decodeCommand([]byte(s), new(economy.Change)) == nil {
			t.Fatal(s)
		}
	}
}
