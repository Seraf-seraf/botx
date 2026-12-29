package payments

import (
	"context"
	"errors"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"github.com/Seraf-seraf/botx/backend/internal/identity"
)

// LookupAction keeps permission changes and invoice actions on their own route.
func (s *Service) LookupAction(ctx context.Context, p identity.Principal, key string) (any, error) {
	result, err := s.LookupPermission(ctx, p, key)
	if !errors.Is(err, ErrOtherRequest) {
		return result, err
	}
	payment, err := s.LookupPayment(ctx, p, key)
	if errors.Is(err, ErrOtherRequest) {
		return nil, economy.ErrMissing
	}
	return payment, err
}
