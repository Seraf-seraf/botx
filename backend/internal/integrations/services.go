package integrations

import (
	"github.com/Seraf-seraf/botx/backend/internal/dividends"
	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"github.com/Seraf-seraf/botx/backend/internal/listing"
	"github.com/Seraf-seraf/botx/backend/internal/news"
	"github.com/Seraf-seraf/botx/backend/internal/payments"
	"github.com/Seraf-seraf/botx/backend/internal/pricing"
	"github.com/Seraf-seraf/botx/backend/internal/trading"
)

// Services holds the application services shared by the Mini App and agents.
// Transaction-bound copies belong to individual decisions.
type Services struct {
	Dividends *dividends.Service
	Wallet    *economy.Service
	Money     *payments.Service
	Trades    *trading.Service
	Markets   *pricing.Service
	Source    *pricing.Source
	Listings  *listing.Service
	News      *news.Service
}
