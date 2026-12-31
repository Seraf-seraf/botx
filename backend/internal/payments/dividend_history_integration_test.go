//go:build integration

package payments

import (
	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"testing"
)

func TestDividendHistory(t *testing.T) {
	s := fixture(t)
	ctx := t.Context()
	page, err := s.History(ctx, player(2), HistoryFilter{Kind: "dividend"})
	must(t, err)
	if len(page.Items) != 0 {
		t.Fatal(page)
	}
	if _, err = s.History(ctx, player(2), HistoryFilter{Kind: "dividend", BotID: 1}); err != economy.ErrInvalid {
		t.Fatal(err)
	}
}
