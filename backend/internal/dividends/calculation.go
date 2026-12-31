// Package dividends closes UTC market days and distributes their funded proceeds.
package dividends

import (
	"errors"
	"math/big"
	"sort"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
)

const dayLength = 24 * time.Hour

var errSource = errors.New("inconsistent dividend sources")

type rules struct {
	revision           int64
	base, bonus, share string
}
type holding struct {
	quantity      int64
	since, weight big.Int
	base, bonus   int64
}
type calculation struct {
	players                     map[int64]*holding
	priceTime, weight, costs    big.Int
	quantity, holders, revision int64
	base, bonus                 int64
}

// Walk publications backwards from the locked positions. The price integral
// accumulates once per tick. Only a change of quantity visits a holder.
func (c *calculation) interval(price int64, duration time.Duration) {
	integral := new(big.Int).Mul(big.NewInt(price), big.NewInt(duration.Microseconds()))
	c.priceTime.Add(&c.priceTime, integral)
	c.weight.Add(&c.weight, integral.Mul(integral, big.NewInt(c.quantity)))
}

func (c *calculation) change(id, delta int64) error {
	p := c.players[id]
	if p == nil {
		p = &holding{}
		c.players[id] = p
	}
	elapsed := new(big.Int).Sub(&c.priceTime, &p.since)
	p.weight.Add(&p.weight, elapsed.Mul(elapsed, big.NewInt(p.quantity)))
	p.since.Set(&c.priceTime)
	if p.quantity > 0 {
		c.holders--
	}
	p.quantity += delta
	c.quantity += delta
	if p.quantity < 0 || c.quantity < 0 {
		return errSource
	}
	if p.quantity > 0 {
		c.holders++
	}
	return nil
}

func percent(n *big.Int, denominator int64, rate string) (*big.Rat, error) {
	r, ok := new(big.Rat).SetString(rate)
	if !ok || r.Sign() < 0 || r.Cmp(big.NewRat(100, 1)) > 0 {
		return nil, economy.ErrInvalid
	}
	return r.Mul(r, new(big.Rat).SetFrac(n, big.NewInt(denominator*100))), nil
}

func (c *calculation) finish(r rules) error {
	sum := new(big.Int)
	for id, p := range c.players {
		if err := c.change(id, 0); err != nil {
			return err
		}
		if p.weight.Sign() == 0 {
			delete(c.players, id)
			continue
		}
		sum.Add(sum, &p.weight)
	}
	if sum.Cmp(&c.weight) != 0 {
		return errSource
	}
	if sum.Sign() == 0 {
		return nil
	}
	base, err := percent(sum, dayLength.Microseconds(), r.base)
	if err != nil {
		return err
	}
	bonus, err := percent(sum, dayLength.Microseconds(), r.bonus)
	if err != nil {
		return err
	}
	limit, err := percent(&c.costs, 1, r.share)
	if err != nil {
		return err
	}
	if limit.Cmp(bonus) < 0 {
		bonus = limit
	}
	a := new(big.Int).Quo(base.Num(), base.Denom())
	b := new(big.Int).Quo(bonus.Num(), bonus.Denom())
	if !new(big.Int).Add(a, b).IsInt64() {
		return economy.ErrInvalid
	}
	c.base, c.bonus = a.Int64(), b.Int64()
	c.allocate(c.base, func(p *holding) *int64 { return &p.base })
	c.allocate(c.bonus, func(p *holding) *int64 { return &p.bonus })
	return nil
}

func (c *calculation) allocate(pool int64, part func(*holding) *int64) {
	if pool == 0 {
		return
	}
	type remainder struct {
		id  int64
		rem *big.Int
	}
	order := make([]remainder, 0, len(c.players))
	left := pool
	for id, p := range c.players {
		n := new(big.Int).Mul(&p.weight, big.NewInt(pool))
		q, r := new(big.Int).QuoRem(n, &c.weight, new(big.Int))
		*part(p) = q.Int64()
		left -= q.Int64()
		order = append(order, remainder{id, r})
	}
	sort.Slice(order, func(i, j int) bool {
		a, b := order[i], order[j]
		if cmp := a.rem.Cmp(b.rem); cmp != 0 {
			return cmp > 0
		}
		return a.id < b.id
	})
	for _, v := range order[:left] {
		*part(c.players[v.id])++
	}
}
