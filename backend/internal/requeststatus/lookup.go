// Package requeststatus looks up the caller's financial commands by request ID.
package requeststatus

import (
	"context"
	"encoding/json"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/Seraf-seraf/botx/backend/internal/payments"
	"github.com/Seraf-seraf/botx/backend/internal/trading"
)

type Reader func(context.Context, identity.Principal, string, economy.RequestDecoder[any]) (any, error)

// Lookup dispatches on the stored kind without retrying a failed read or authorization.
func Lookup(ctx context.Context, read Reader, p identity.Principal, key string) (any, error) {
	return read(ctx, p, key, func(raw json.RawMessage, authorizeBot func(int64) error) (any, error) {
		kind, err := economy.RequestKind(raw)
		if err != nil {
			return nil, err
		}
		switch {
		case payments.IsAction(kind):
			return nil, economy.ErrMissing
		case payments.IsTransferResult(kind):
			return payments.DecodeTransfer(raw, authorizeBot)
		case trading.IsTradingResult(kind):
			return trading.DecodeResult(p, kind, raw)
		default:
			return economy.DecodeUserResult(p, raw, authorizeBot)
		}
	})
}
