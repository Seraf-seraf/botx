package rating

import (
	"math/big"
	"time"
)

const (
	minValue   = 1
	maxValue   = 5
	minVotes   = 3
	priorSum   = 15
	priorVotes = 5
)

type score struct {
	sum, n     int64
	achievedAt *time.Time
}

func (s score) fraction() *big.Rat {
	return new(big.Rat).SetFrac(
		new(big.Int).Add(big.NewInt(s.sum), big.NewInt(priorSum)),
		new(big.Int).Add(big.NewInt(s.n), big.NewInt(priorVotes)),
	)
}

// Zero denotes an absent contribution. Priority follows each committed
// change, including departures and returns between two publications.
func (s score) change(old, value int, at time.Time) score {
	next := s
	next.sum += int64(value - old)
	if old == 0 {
		next.n++
	}
	if value == 0 {
		next.n--
	}
	switch {
	case next.n < minVotes:
		next.achievedAt = nil
	case s.achievedAt == nil || s.fraction().Cmp(next.fraction()) != 0:
		next.achievedAt = &at
	}
	return next
}
