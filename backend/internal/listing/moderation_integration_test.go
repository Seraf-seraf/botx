//go:build integration

package listing

import (
	"encoding/json"
	"errors"
	"math"
	"reflect"
	"testing"

	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/jackc/pgx/v5/pgconn"
)

func submitted(t *testing.T, s *Service, p identity.Principal, n int, telegramID int64) Application {
	t.Helper()
	a := verified(t, s, p, n, completeDraft(), telegramID)
	r, err := s.Submit(t.Context(), p, a.ID, Command{key(n + 3), a.Revision})
	return confirmed(t, r, err)
}

func TestReadApprovedReserve(t *testing.T) {
	s, p, ctx := fixture(t), player(2), t.Context()
	a := submitted(t, s, p, 1, 123)
	_, err := s.db.Exec(ctx, `WITH approved AS (
 UPDATE listing_applications SET status='approved' WHERE id=$1 RETURNING id,bot_id)
 INSERT INTO markets(application_id,bot_id,ticker,base_price_minor,issued_quantity,reserve_quantity)
 SELECT id,bot_id,'TEST',10000,10000,10000 FROM approved`, a.ID)
	must(t, err)
	detail, err := s.OwnerDetail(ctx, p, a.ID)
	must(t, err)
	data, err := json.Marshal(detail)
	must(t, err)
	var response struct {
		Market map[string]string `json:"market"`
	}
	must(t, json.Unmarshal(data, &response))
	market := response.Market
	if market["status"] != "awaiting_open" || market["ticker"] != "TEST" || market["basePriceMinor"] != "10000" ||
		market["issuedQuantity"] != "10000" || market["reserveQuantity"] != "10000" || market["baseCapitalizationMinor"] != "100000000" {
		t.Fatalf("approved market: %v", market)
	}
	for _, field := range []string{"currentPrice", "currentPriceMinor", "currentCapitalizationMinor"} {
		if _, ok := market[field]; ok {
			t.Errorf("unexpected market field %s", field)
		}
	}
}

func balanceSnapshot(t *testing.T, s *Service) string {
	t.Helper()
	var snapshot string
	must(t, s.db.QueryRow(t.Context(), `SELECT jsonb_build_object(
 'wallets', (SELECT jsonb_agg(to_jsonb(w) ORDER BY id) FROM wallets w),
 'supply', (SELECT sum(available_minor::numeric+locked_minor) FROM wallets),
 'operations', (SELECT count(*) FROM operations),
 'postings', (SELECT count(*) FROM postings),
 'requests', (SELECT count(*) FROM economy_requests),
 'audit', (SELECT count(*) FROM admin_audit))::text`).Scan(&snapshot))
	return snapshot
}

func checkIssue(t *testing.T, s *Service, want int) {
	t.Helper()
	var markets, issues, approvals int
	must(t, s.db.QueryRow(t.Context(), `SELECT
 (SELECT count(*) FROM markets),
 (SELECT count(*) FROM listing_events WHERE kind='shares_issued'),
 (SELECT count(*) FROM listing_events WHERE kind='approved')`).Scan(&markets, &issues, &approvals))
	if markets != want || issues != want || approvals != want {
		t.Fatalf("want %d markets, issues and approvals, got %d,%d,%d", want, markets, issues, approvals)
	}
}

func TestReturnEditRejectAndReapply(t *testing.T) {
	s, p, m, ctx := fixture(t), player(2), admin(1), t.Context()
	before := balanceSnapshot(t, s)
	a := submitted(t, s, p, 1, 100)
	for i, decision := range []string{"return", "reject"} {
		r, err := s.Decide(ctx, m, a.ID, Command{key(50 + i), a.Revision}, ModerationDecision{Decision: decision, Reason: "  "})
		rejected(t, r, err, "invalid_reason")
	}
	correction := ModerationDecision{Decision: "return", Reason: "Уточните описание"}
	r, err := s.Decide(ctx, m, a.ID, Command{key(5), a.Revision}, correction)
	b := confirmed(t, r, err)
	if b.Status != "revision" || b.Verification.Status != "verified" || b.Moderation.Reason != correction.Reason {
		t.Fatal(b)
	}
	view, err := s.OwnerDetail(ctx, p, a.ID)
	must(t, err)
	if view.Moderation.Reason != correction.Reason || view.Events[len(view.Events)-1].Reason != correction.Reason {
		t.Fatal(view)
	}
	b.Draft.Description = "Уточнённые сведения"
	r, err = s.UpdateDraft(ctx, p, a.ID, Command{key(6), b.Revision}, b.Draft)
	c := confirmed(t, r, err)
	if c.Verification.Status != "verified" || c.Status != "revision" {
		t.Fatal(c)
	}
	r, err = s.Submit(ctx, p, a.ID, Command{key(7), c.Revision})
	d := confirmed(t, r, err)
	if d.Status != "pending" || d.Moderation.Reason != "" || d.Draft != b.Draft {
		t.Fatal(d)
	}
	refusal := ModerationDecision{Decision: "reject", Reason: "Нарушение правил"}
	r, err = s.Decide(ctx, m, a.ID, Command{key(8), d.Revision}, refusal)
	e := confirmed(t, r, err)
	if e.Status != "rejected" || e.Moderation.Reason != refusal.Reason || e.Market != nil {
		t.Fatal(e)
	}
	r, err = s.Decide(ctx, m, a.ID, Command{key(9), e.Revision}, approval("ABC"))
	rejected(t, r, err, "invalid_transition")
	other := pendingCheck(t, s, player(3), 10, completeDraft())
	r, err = s.DecideVerification(ctx, m, other.ID, Command{key(12), other.Revision}, proof(other, 100))
	rejected(t, r, err, "duplicate")
	newDraft := completeDraft()
	newDraft.Username = "after_refusal"
	again := verified(t, s, p, 20, newDraft, 100)
	if again.BotID != a.BotID || again.ID == a.ID {
		t.Fatal(again)
	}
	prior, err := s.OwnerDetail(ctx, p, a.ID)
	must(t, err)
	if prior.Status != "rejected" || prior.Draft.Username != a.Draft.Username || prior.Moderation.Reason != refusal.Reason ||
		prior.Events[len(prior.Events)-1].Reason != refusal.Reason || prior.Events[4].Reason != correction.Reason {
		t.Fatal(prior)
	}
	checkIssue(t, s, 0)
	if after := balanceSnapshot(t, s); after != before {
		t.Fatalf("BC changed: %s => %s", before, after)
	}
}

func TestRegistrationBeforeApproval(t *testing.T) {
	s, p, m, ctx := fixture(t), player(2), admin(1), t.Context()
	a := submitted(t, s, p, 1, 500)
	_, err := s.db.Exec(ctx, "INSERT INTO users(telegram_id,created_at) VALUES (500,now())")
	must(t, err)
	cmd := Command{key(5), a.Revision}
	for range 2 {
		result, err := s.Decide(ctx, m, a.ID, cmd, approval("TEST"))
		rejected(t, result, err, "invalid_verification")
	}
	checkIssue(t, s, 0)
	view, err := s.OwnerDetail(ctx, p, a.ID)
	must(t, err)
	if view.Status != "pending" || view.Revision != a.Revision || view.Market != nil {
		t.Fatal(view)
	}
	result, err := s.Decide(ctx, m, a.ID, Command{key(6), a.Revision}, ModerationDecision{
		Decision: "reject", Reason: "Недействительный Telegram ID",
	})
	confirmed(t, result, err)
}

func TestApproveReserveAndReplay(t *testing.T) {
	s, p, m, ctx := fixture(t), player(2), admin(1), t.Context()
	_, err := s.db.Exec(ctx, "INSERT INTO wallets(kind,owner_id,available_minor,locked_minor) VALUES ('user',2,12345,100)")
	must(t, err)
	before := balanceSnapshot(t, s)
	a := submitted(t, s, p, 1, 100)
	cmd := Command{key(5), a.Revision}
	d := approval(" abc9 ")
	if _, err := s.Decide(ctx, p, a.ID, cmd, d); err != identity.ErrForbidden {
		t.Fatal(err)
	}
	first, err := s.Decide(ctx, m, a.ID, cmd, d)
	b := confirmed(t, first, err)
	if b.Status != "approved" || b.Revision != a.Revision+1 || b.Market == nil || b.Market.ID <= 0 || b.Market.Status != "awaiting_open" ||
		b.Market.Ticker != "ABC9" || b.Market.IssuedQuantity != 10000 || b.Market.ReserveQuantity != 10000 || b.Market.BasePriceMinor != 10000 ||
		b.Market.BaseCapitalizationMinor != 100000000 {
		t.Fatal(b)
	}
	s.db.Reset()
	again, err := s.Decide(ctx, m, a.ID, cmd, approval("ABC9"))
	must(t, err)
	if !reflect.DeepEqual(first, again) {
		t.Fatal("approval changed")
	}
	if _, err := s.Decide(ctx, m, a.ID, cmd, approval("OTHER")); err != ErrConflict {
		t.Fatal(err)
	}
	if _, err := s.Lookup(ctx, player(m.ID), cmd.RequestID); err != identity.ErrForbidden {
		t.Fatal(err)
	}
	r, err := s.Decide(ctx, m, a.ID, Command{key(6), a.Revision}, d)
	rejected(t, r, err, "stale")
	r, err = s.Decide(ctx, m, a.ID, Command{key(7), b.Revision}, approval("NEW"))
	rejected(t, r, err, "invalid_transition")
	owner, err := s.OwnerDetail(ctx, p, a.ID)
	must(t, err)
	if !reflect.DeepEqual(owner.Market, b.Market) || owner.Status != "approved" || len(owner.Events) != 6 ||
		owner.Trading == nil || owner.Trading.Status != "awaiting_open" || owner.Trading.ReserveQuantity != b.Market.IssuedQuantity {
		t.Fatal(owner)
	}
	detail, err := s.AdminDetail(ctx, m, a.ID)
	must(t, err)
	if !reflect.DeepEqual(detail.Market, b.Market) || len(detail.Events) != 6 || detail.Events[4].Kind != "approved" ||
		detail.Events[5].Kind != "shares_issued" || detail.Events[5].ActorID != m.ID || detail.Events[5].RequestID != cmd.RequestID ||
		detail.Events[5].Parameters == nil || !reflect.DeepEqual(detail.Events[5].Parameters.Market, b.Market) {
		t.Fatal(detail)
	}
	list, err := s.OwnerListings(ctx, p, 0)
	must(t, err)
	if len(list.Items) != 1 || !reflect.DeepEqual(list.Items[0].Market, b.Market) {
		t.Fatal(list)
	}
	var issued, reserve, botID int64
	must(t, s.db.QueryRow(ctx, "SELECT issued_quantity,reserve_quantity,bot_id FROM markets WHERE application_id=$1", a.ID).Scan(&issued, &reserve, &botID))
	if issued != 10000 || reserve != issued || botID != a.BotID {
		t.Fatal(issued, reserve, botID)
	}
	if _, err := s.db.Exec(ctx, "UPDATE markets SET base_price_minor=1"); err == nil {
		t.Fatal("mutable issue")
	}
	checkIssue(t, s, 1)
	if after := balanceSnapshot(t, s); after != before {
		t.Fatalf("BC changed: %s => %s", before, after)
	}
}

func TestMarketRejections(t *testing.T) {
	s, p, m, ctx := fixture(t), player(2), admin(1), t.Context()
	a := submitted(t, s, p, 1, 100)
	invalid := []ModerationDecision{
		approval("9NO"),
		{Decision: "approve", Ticker: "AAA", BasePriceMinor: 0, IssuedQuantity: 1},
		{Decision: "approve", Ticker: "AAA", BasePriceMinor: 1, IssuedQuantity: -1},
		{Decision: "approve", Ticker: "AAA", BasePriceMinor: math.MaxInt64, IssuedQuantity: 2},
		{Decision: "reject", Ticker: "ABC", Reason: "invalid fields"},
	}
	for i, d := range invalid {
		r, err := s.Decide(ctx, m, a.ID, Command{key(20 + i), a.Revision}, d)
		must(t, err)
		if r.Status != "rejected" || r.Application != nil {
			t.Fatal(r)
		}
	}
	checkIssue(t, s, 0)
	view, err := s.OwnerDetail(ctx, p, a.ID)
	must(t, err)
	if view.Revision != a.Revision || view.Status != "pending" || len(view.Events) != 4 {
		t.Fatal(view)
	}
}

func TestCompetingDecisions(t *testing.T) {
	s, ctx := fixture(t), t.Context()
	a := submitted(t, s, player(2), 1, 100)
	before := balanceSnapshot(t, s)
	x, y := concurrent(t,
		func() (Result, error) {
			return s.Decide(ctx, admin(1), a.ID, Command{key(5), a.Revision}, approval("ONE"))
		},
		func() (Result, error) {
			return s.Decide(ctx, admin(4), a.ID, Command{key(6), a.Revision}, ModerationDecision{Decision: "return", Reason: "Уточните данные"})
		})
	if x.Code == "stale" {
		x, y = y, x
	}
	if x.Status != "confirmed" {
		t.Fatal(x)
	}
	rejected(t, y, nil, "stale")
	view, err := s.AdminDetail(ctx, admin(1), a.ID)
	must(t, err)
	if view.Revision != a.Revision+1 || view.Status != x.Application.Status {
		t.Fatal(view)
	}
	switch view.Status {
	case "approved":
		checkIssue(t, s, 1)
	case "revision":
		checkIssue(t, s, 0)
	default:
		t.Fatal(view)
	}
	if after := balanceSnapshot(t, s); after != before {
		t.Fatal("BC changed")
	}
}

func TestConcurrentTicker(t *testing.T) {
	s, ctx := fixture(t), t.Context()
	a := submitted(t, s, player(2), 1, 100)
	b := submitted(t, s, player(3), 10, 200)
	x, y := concurrent(t,
		func() (Result, error) {
			return s.Decide(ctx, admin(1), a.ID, Command{key(5), a.Revision}, approval("ONE"))
		},
		func() (Result, error) {
			return s.Decide(ctx, admin(4), b.ID, Command{key(14), b.Revision}, approval("one"))
		})
	if x.Code == "duplicate" {
		x, y = y, x
		a, b = b, a
	}
	if x.Status != "confirmed" || x.Application.ID != a.ID {
		t.Fatal(x)
	}
	rejected(t, y, nil, "duplicate")
	view, err := s.AdminDetail(ctx, admin(1), b.ID)
	must(t, err)
	if view.Revision != b.Revision || view.Status != "pending" || view.Market != nil {
		t.Fatal(view)
	}
	checkIssue(t, s, 1)
}

func TestIssueRollback(t *testing.T) {
	checkIssueRollback(t,
		"ALTER TABLE listing_events ADD CONSTRAINT fail_issue CHECK (kind<>'shares_issued')",
		"ALTER TABLE listing_events DROP CONSTRAINT fail_issue")
}

func TestInitialReserveRollback(t *testing.T) {
	checkIssueRollback(t,
		"ALTER TABLE trading_markets ADD CONSTRAINT fail_issue CHECK (false)",
		"ALTER TABLE trading_markets DROP CONSTRAINT fail_issue")
}

func checkIssueRollback(t *testing.T, block, restore string) {
	t.Helper()
	s, p, m, ctx := fixture(t), player(2), admin(1), t.Context()
	a := submitted(t, s, p, 1, 100)
	cmd := Command{key(5), a.Revision}
	before := balanceSnapshot(t, s)
	_, err := s.db.Exec(ctx, block)
	must(t, err)
	var pgErr *pgconn.PgError
	if r, err := s.Decide(ctx, m, a.ID, cmd, approval("TEST")); !errors.As(err, &pgErr) || pgErr.ConstraintName != "fail_issue" || r.Status != "" {
		t.Fatal(r, err)
	}
	if _, err := s.Lookup(ctx, m, cmd.RequestID); err != ErrMissing {
		t.Fatal(err)
	}
	checkIssue(t, s, 0)
	view, err := s.AdminDetail(ctx, m, a.ID)
	must(t, err)
	if view.Status != "pending" || view.Revision != a.Revision || view.Market != nil || len(view.Events) != 4 {
		t.Fatal(view)
	}
	_, err = s.db.Exec(ctx, restore)
	must(t, err)
	r, err := s.Decide(ctx, m, a.ID, cmd, approval("TEST"))
	confirmed(t, r, err)
	checkIssue(t, s, 1)
	if after := balanceSnapshot(t, s); after != before {
		t.Fatal("BC changed")
	}
}
