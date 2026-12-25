//go:build integration

package listing

import (
	"encoding/json"
	"errors"
	"reflect"
	"strconv"
	"strings"
	"testing"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/jackc/pgx/v5/pgxpool"
)

func submittedForModeration(t *testing.T, s *Service, owner, admin identity.Principal, n int, telegramID string) *Application {
	t.Helper()
	a := pendingApplication(t, s, owner, n, "bot_"+telegramID)
	ctx := t.Context()
	checked, err := s.DecideVerification(ctx, admin, a.ID, a.Revision, requestKey(n+2), positiveDecision(telegramID, a.Draft.Username))
	requireErr(t, err, nil)
	if checked.Application == nil || checked.Application.Verification.Status != "verified" {
		t.Fatal(checked)
	}
	submitted, err := s.Submit(ctx, owner, a.ID, checked.Application.Revision, requestKey(n+3))
	requireErr(t, err, nil)
	if submitted.Application == nil || submitted.Application.Status != "pending" {
		t.Fatal(submitted)
	}
	return submitted.Application
}

func approve(ticker string) ModerationDecision {
	return ModerationDecision{Decision: "approve", Ticker: ticker, BasePriceMinor: "10000", IssuedQuantity: "10000"}
}

func requireIssues(t *testing.T, db *pgxpool.Pool, want int) {
	t.Helper()
	var markets, events, inconsistent int
	err := db.QueryRow(t.Context(), `SELECT count(*),
		(SELECT count(*) FROM listing_events WHERE kind='initial_shares_issued'),
		count(*) FILTER (WHERE m.status<>'awaiting_open' OR m.reserve_quantity<>m.issued_quantity
			OR a.status<>'approved' OR a.verification_status<>'verified' OR a.bot_id<>m.bot_id)
		FROM markets m JOIN listing_applications a ON a.id=m.application_id`).Scan(&markets, &events, &inconsistent)
	requireErr(t, err, nil)
	if markets != want || events != want || inconsistent != 0 {
		t.Fatalf("markets=%d, issuance events=%d, inconsistent=%d; want %d issues", markets, events, inconsistent, want)
	}
}

// Include every column and every row, including locked balances, receipts and the financial journal.
func financialTables(t *testing.T, db *pgxpool.Pool) string {
	t.Helper()
	var rows string
	err := db.QueryRow(t.Context(), `SELECT jsonb_build_object(
		'wallets',(SELECT jsonb_agg(w ORDER BY w.id) FROM wallets w),
		'operations',(SELECT jsonb_agg(o ORDER BY o.id) FROM operations o),
		'postings',(SELECT jsonb_agg(p ORDER BY p.wallet_id,p.operation_id) FROM postings p),
		'economy_requests',(SELECT jsonb_agg(r ORDER BY r.actor_id,r.request_id) FROM economy_requests r),
		'admin_audit',(SELECT jsonb_agg(a ORDER BY a.id) FROM admin_audit a),
		'economy_settings',(SELECT jsonb_agg(s ORDER BY s.singleton) FROM economy_settings s))::text`).Scan(&rows)
	requireErr(t, err, nil)
	return rows
}

func seedFinancialActivity(t *testing.T, db *pgxpool.Pool, owner, admin identity.Principal) string {
	t.Helper()
	ctx := t.Context()
	e := economy.NewService(db)
	for i, o := range []economy.Order{
		{Kind: "reserve", Target: "system", Amount: 250000},
		{Kind: "adjust", Target: "user", Owner: owner.ID, Amount: 40000},
	} {
		preview, err := e.Preview(ctx, admin, o)
		requireErr(t, err, nil)
		r, err := e.Submit(ctx, admin, economy.TreasuryCommand{Order: o, RequestID: requestKey(900 + i),
			Confirmed: true, Confirmation: preview.Confirmation, Reason: "Изолированная финансовая проверка"})
		requireErr(t, err, nil)
		if r.Status != "confirmed" {
			t.Fatal(r)
		}
	}
	summary, err := e.GetEconomy(ctx, admin)
	requireErr(t, err, nil)
	if summary.Supply != 250000 || summary.Reserve != 210000 {
		t.Fatalf("seeded BC supply/reserve: %d/%d", summary.Supply, summary.Reserve)
	}
	before := financialTables(t, db)
	var tables map[string][]json.RawMessage
	requireErr(t, json.Unmarshal([]byte(before), &tables), nil)
	for table, want := range map[string]int{"wallets": 2, "operations": 2, "postings": 3, "economy_requests": 2, "admin_audit": 2, "economy_settings": 1} {
		if len(tables[table]) != want {
			t.Fatalf("financial fixture %s: got %d rows, want %d", table, len(tables[table]), want)
		}
	}
	return before
}

func TestApproveIssuesReserveOnce(t *testing.T) {
	db := listingPool(t)
	s := NewService(db)
	ctx := t.Context()
	owner, admin := testOwner(t, db, 201), testModerator(t, db, 202)
	a := submittedForModeration(t, s, owner, admin, 10, "301")
	before := seedFinancialActivity(t, db, owner, admin)
	key := requestKey(20)
	in := approve("edu1")
	in.Reason = "Параметры сверены"
	_, err := s.DecideModeration(ctx, owner, a.ID, a.Revision, key, in)
	requireErr(t, err, ErrForbidden)
	r, err := s.DecideModeration(ctx, admin, a.ID, a.Revision, key, in)
	requireErr(t, err, nil)
	if r.Status != "confirmed" || r.Application == nil || r.Application.Status != "approved" ||
		r.Application.Revision != a.Revision+1 || r.Application.Market == nil {
		t.Fatal(r)
	}
	m := r.Application.Market
	want := Market{ID: m.ID, BotID: *a.BotID, Ticker: "EDU1", Status: "awaiting_open", BasePriceMinor: 10000,
		IssuedQuantity: 10000, ReserveQuantity: 10000, BaseCapitalizationMinor: 100000000}
	if m.ID <= 0 || *m != want {
		t.Fatalf("issued market: %+v", m)
	}
	var issued, reserve, outstanding, cap int64
	err = db.QueryRow(ctx, `SELECT issued_quantity,reserve_quantity,issued_quantity-reserve_quantity,
		base_price_minor*issued_quantity FROM markets WHERE application_id=$1 AND bot_id=$2`, a.ID, a.BotID).Scan(&issued, &reserve, &outstanding, &cap)
	requireErr(t, err, nil)
	if issued != 10000 || reserve != 10000 || outstanding != 0 || cap != 100000000 {
		t.Fatalf("issued/reserve/outside reserve/base capitalization: %d/%d/%d/%d", issued, reserve, outstanding, cap)
	}

	// Reconnect to the same schema. The original normalized payload must still replay the saved snapshot.
	freshDB, err := pgxpool.NewWithConfig(ctx, db.Config())
	requireErr(t, err, nil)
	defer freshDB.Close()
	fresh := NewService(freshDB)
	normalized := in
	normalized.Ticker, normalized.BasePriceMinor, normalized.IssuedQuantity = " EDU1 ", "0010000", " 010000 "
	replay, err := fresh.DecideModeration(ctx, admin, a.ID, a.Revision, key, normalized)
	requireErr(t, err, nil)
	recovered, err := fresh.Request(ctx, admin, key)
	requireErr(t, err, nil)
	if !reflect.DeepEqual(replay, r) || !reflect.DeepEqual(recovered, r) {
		t.Fatalf("receipt changed on recovery: %+v / %+v", replay, recovered)
	}
	_, err = fresh.Request(ctx, owner, key)
	requireErr(t, err, ErrNotFound)
	demoted := admin
	demoted.Roles = []string{"player"}
	_, err = fresh.Request(ctx, demoted, key)
	requireErr(t, err, ErrForbidden)
	changed := in
	changed.IssuedQuantity = "10001"
	_, err = fresh.DecideModeration(ctx, admin, a.ID, a.Revision, key, changed)
	requireErr(t, err, ErrConflict)
	_, err = fresh.DecideModeration(ctx, admin, a.ID, a.Revision, requestKey(21), changed)
	requireErr(t, err, ErrStale)
	requireCounts(t, db, 1, 5, 5)
	denied, err := fresh.DecideModeration(ctx, admin, a.ID, r.Application.Revision, requestKey(22), changed)
	requireErr(t, err, nil)
	if denied.Code != "invalid_transition" || denied.Status != "rejected" {
		t.Fatal(denied)
	}

	detail, err := fresh.AdminDetail(ctx, admin, a.ID)
	requireErr(t, err, nil)
	if detail.Market == nil || *detail.Market != want || len(detail.Events) != 6 {
		t.Fatal(detail)
	}
	event := detail.Events[4]
	if event.Kind != initialSharesIssued || event.Outcome != "confirmed" || event.PreviousStatus != "pending" ||
		event.Status != "approved" || event.ActorID != admin.ID || !reflect.DeepEqual(event.ActorRoles, admin.Roles) ||
		event.RequestID != key || event.Reason != in.Reason || event.Revision != r.Application.Revision || event.CreatedAt.IsZero() {
		t.Fatalf("issuance audit: %+v", event)
	}
	var params struct {
		Decision string
		Market   *Market
	}
	requireErr(t, json.Unmarshal(event.Parameters, &params), nil)
	if params.Decision != "approve" || params.Market == nil || *params.Market != want {
		t.Fatal(params)
	}
	ownerDetail, err := fresh.OwnerDetail(ctx, owner, a.ID)
	requireErr(t, err, nil)
	if ownerDetail.Market == nil || *ownerDetail.Market != want || ownerDetail.Moderation.Reason != "" || len(ownerDetail.Events) != 6 {
		t.Fatal(ownerDetail)
	}
	visible := ownerDetail.Events[4]
	if visible.Kind != initialSharesIssued || visible.Status != "approved" || visible.Reason != "" || visible.ActorID != 0 ||
		visible.Parameters != nil || visible.RequestID != "" {
		t.Fatal(visible)
	}
	requireIssues(t, db, 1)
	if financialTables(t, db) != before {
		t.Fatal("approval, replay or refusal altered the BC ledger")
	}
	t.Logf("issued=%d reserve=%d outside reserve=%d issuance events=1 base capitalization=%d minor BC; financial rows unchanged: supply=250000 minor BC, system=210000, user=40000, wallets=2, operations=2, postings=3, receipts=2, audit=2",
		issued, reserve, outstanding, cap)
}

func TestMarketReadFromApprovedApplication(t *testing.T) {
	db := listingPool(t)
	s := NewService(db)
	ctx := t.Context()
	owner, admin := testOwner(t, db, 221), testModerator(t, db, 222)
	a := submittedForModeration(t, s, owner, admin, 30, "303")
	if a.Market != nil {
		t.Fatal("pending application already has a market")
	}
	in := ModerationDecision{Decision: "approve", Ticker: "read2", BasePriceMinor: "7", IssuedQuantity: "13"}
	r, err := s.DecideModeration(ctx, admin, a.ID, a.Revision, requestKey(35), in)
	requireErr(t, err, nil)
	if r.Status != "confirmed" {
		t.Fatal(r)
	}
	detail, err := s.OwnerDetail(ctx, owner, a.ID)
	requireErr(t, err, nil)
	wire, err := json.Marshal(detail)
	requireErr(t, err, nil)
	var fields struct{ Market map[string]string }
	requireErr(t, json.Unmarshal(wire, &fields), nil)
	want := map[string]string{"id": strconv.FormatInt(r.Application.Market.ID, 10), "botId": strconv.FormatInt(*a.BotID, 10),
		"ticker": "READ2", "status": "awaiting_open", "basePriceMinor": "7", "issuedQuantity": "13", "reserveQuantity": "13", "baseCapitalizationMinor": "91"}
	if !reflect.DeepEqual(fields.Market, want) || strings.Contains(string(wire), `"currentPrice`) || strings.Contains(string(wire), `"currentCapitalization`) {
		t.Fatalf("persisted market wire fields: %+v", fields.Market)
	}
	ownerPage, err := s.OwnerList(ctx, owner, 0, 20)
	requireErr(t, err, nil)
	history, err := s.AdminList(ctx, admin, "all", 0, 20)
	requireErr(t, err, nil)
	for _, page := range []Page{ownerPage, history} {
		if len(page.Items) != 1 || !reflect.DeepEqual(page.Items[0].Market, detail.Market) {
			t.Fatal(page)
		}
	}
	active, err := s.AdminList(ctx, admin, "moderation", 0, 20)
	requireErr(t, err, nil)
	if len(active.Items) != 0 {
		t.Fatal(active)
	}
}

func TestReturnResubmitAndReject(t *testing.T) {
	db := listingPool(t)
	s := NewService(db)
	ctx := t.Context()
	owner, admin := testOwner(t, db, 241), testModerator(t, db, 242)
	a := submittedForModeration(t, s, owner, admin, 40, "304")
	before := seedFinancialActivity(t, db, owner, admin)
	ret := ModerationDecision{Decision: "return", Reason: " Уточните описание "}
	r, err := s.DecideModeration(ctx, admin, a.ID, a.Revision, requestKey(45), ret)
	requireErr(t, err, nil)
	if r.Status != "confirmed" || r.Application == nil || r.Application.Status != "revision" || r.Application.Moderation.Reason != "Уточните описание" {
		t.Fatal(r)
	}
	fresh, err := s.OwnerDetail(ctx, owner, a.ID)
	requireErr(t, err, nil)
	if !reflect.DeepEqual(fresh.Verification, a.Verification) || fresh.Events[4].Reason != "Уточните описание" ||
		fresh.Events[4].PreviousStatus != "pending" || fresh.Events[4].Status != "revision" || fresh.Market != nil {
		t.Fatal(fresh)
	}
	d := fresh.Draft
	d.Description += ". Добавили примеры."
	edit, err := s.UpdateDraft(ctx, owner, a.ID, fresh.Revision, requestKey(46), d)
	requireErr(t, err, nil)
	if edit.Status != "confirmed" || edit.Application.Verification.Status != "verified" {
		t.Fatal(edit)
	}
	submitted, err := s.Submit(ctx, owner, a.ID, edit.Application.Revision, requestKey(47))
	requireErr(t, err, nil)
	if submitted.Status != "confirmed" || submitted.Application.Status != "pending" {
		t.Fatal(submitted)
	}
	replayed, err := s.DecideModeration(ctx, admin, a.ID, a.Revision, requestKey(45), ret)
	requireErr(t, err, nil)
	if !reflect.DeepEqual(replayed, r) {
		t.Fatal(replayed, r)
	}
	rejection := ModerationDecision{Decision: "reject", Reason: "Не соблюдены условия размещения"}
	rejected, err := s.DecideModeration(ctx, admin, a.ID, submitted.Application.Revision, requestKey(48), rejection)
	requireErr(t, err, nil)
	fresh, err = s.OwnerDetail(ctx, owner, a.ID)
	requireErr(t, err, nil)
	if rejected.Status != "confirmed" || fresh.Status != "rejected" || fresh.Moderation.Reason != rejection.Reason ||
		fresh.Events[7].Reason != rejection.Reason || fresh.Events[7].PreviousStatus != "pending" || fresh.Events[7].Status != "rejected" || fresh.Market != nil {
		t.Fatal(rejected, fresh)
	}

	// After a final rejection the same owner can submit another application for the same permanent bot.
	next := submittedForModeration(t, s, owner, admin, 50, "304")
	if next.ID == a.ID || *next.BotID != *a.BotID {
		t.Fatalf("new application did not reuse the canonical bot: %+v", next)
	}
	original, err := s.OwnerDetail(ctx, owner, a.ID)
	requireErr(t, err, nil)
	if !reflect.DeepEqual(original, fresh) {
		t.Fatal("new application modified the rejected one or its history")
	}
	requireIssues(t, db, 0)
	if financialTables(t, db) != before {
		t.Fatal("return, resubmission or rejection changed the financial records")
	}
}

func TestModerationDataAndScope(t *testing.T) {
	db := listingPool(t)
	s := NewService(db)
	ctx := t.Context()
	owner, admin := testOwner(t, db, 251), testModerator(t, db, 252)
	a := submittedForModeration(t, s, owner, admin, 60, "305")
	private, err := s.CreateDraft(ctx, owner, requestKey(65), Draft{})
	requireErr(t, err, nil)
	_, err = s.DecideModeration(ctx, admin, private.Application.ID, 1, requestKey(66), approve("X"))
	requireErr(t, err, ErrNotFound)
	unverified := pendingApplication(t, s, owner, 68, "unverified_bot")
	state, err := s.DecideModeration(ctx, admin, unverified.ID, unverified.Revision, requestKey(70), approve("X"))
	requireErr(t, err, nil)
	if state.Status != "rejected" || state.Code != "invalid_transition" {
		t.Fatal(state)
	}
	cases := []struct {
		in   ModerationDecision
		code string
	}{
		{ModerationDecision{Decision: "return", Reason: " "}, "invalid_moderation"},
		{ModerationDecision{Decision: "reject"}, "invalid_moderation"},
		{ModerationDecision{Decision: "return", Reason: strings.Repeat("я", maxReviewReasonRunes+1)}, "invalid_moderation"},
		{ModerationDecision{Decision: "reject", Reason: "reason", IssuedQuantity: "9"}, "invalid_moderation"},
		{ModerationDecision{Decision: "listed"}, "invalid_moderation"},
		{approve(""), "invalid_market"},
		{approve("2X"), "invalid_market"},
		{approve("ſold"), "invalid_market"},
		{approve("abcdefghijklmnopq"), "invalid_market"},
		{ModerationDecision{Decision: "approve", Ticker: "A", BasePriceMinor: "0", IssuedQuantity: "1"}, "invalid_market"},
		{ModerationDecision{Decision: "approve", Ticker: "A", BasePriceMinor: "1", IssuedQuantity: "0"}, "invalid_market"},
		{ModerationDecision{Decision: "approve", Ticker: "A", BasePriceMinor: "1"}, "invalid_market"},
		{ModerationDecision{Decision: "approve", Ticker: "A", BasePriceMinor: "9223372036854775808", IssuedQuantity: "1"}, "invalid_market"},
		{ModerationDecision{Decision: "approve", Ticker: "A", BasePriceMinor: "9223372036854775807", IssuedQuantity: "2"}, "invalid_market"},
	}
	for i, tc := range cases {
		key := requestKey(100 + i)
		r, err := s.DecideModeration(ctx, admin, a.ID, a.Revision, key, tc.in)
		requireErr(t, err, nil)
		recorded, err := s.Request(ctx, admin, key)
		requireErr(t, err, nil)
		if r.Status != "rejected" || r.Code != tc.code || !reflect.DeepEqual(r, recorded) {
			t.Fatalf("case %d: %+v, receipt=%+v", i, r, recorded)
		}
	}
	invalid := approve("X")
	invalid.BasePriceMinor = "100.00"
	_, err = s.DecideModeration(ctx, admin, a.ID, a.Revision, requestKey(130), invalid)
	requireErr(t, err, ErrInvalid)
	_, err = s.Request(ctx, admin, requestKey(130))
	requireErr(t, err, ErrNotFound)
	fresh, err := s.OwnerDetail(ctx, owner, a.ID)
	requireErr(t, err, nil)
	if fresh.Status != "pending" || fresh.Revision != a.Revision || fresh.Market != nil {
		t.Fatal(fresh)
	}
	requireIssues(t, db, 0)
	limit := ModerationDecision{Decision: "approve", Ticker: "abcdefghijklmnop", BasePriceMinor: "1", IssuedQuantity: "9223372036854775807"}
	r, err := s.DecideModeration(ctx, admin, a.ID, a.Revision, requestKey(131), limit)
	requireErr(t, err, nil)
	if r.Status != "confirmed" || r.Application.Market.BaseCapitalizationMinor != 9223372036854775807 ||
		r.Application.Market.ReserveQuantity != 9223372036854775807 || r.Application.Market.Ticker != "ABCDEFGHIJKLMNOP" {
		t.Fatal(r)
	}
}

func TestCompetingApprovalAndReturn(t *testing.T) {
	db := listingPool(t)
	s := NewService(db)
	ctx := t.Context()
	owner, first, second := testOwner(t, db, 261), testModerator(t, db, 262), testModerator(t, db, 263)
	a := submittedForModeration(t, s, owner, first, 140, "306")
	results := together(
		func() (Result, error) {
			return s.DecideModeration(ctx, first, a.ID, a.Revision, requestKey(145), approve("R1"))
		},
		func() (Result, error) {
			return s.DecideModeration(ctx, second, a.ID, a.Revision, requestKey(146), ModerationDecision{Decision: "return", Reason: "Уточните категорию"})
		},
	)
	var wins, stale int
	for _, answer := range results {
		switch {
		case errors.Is(answer.err, ErrStale):
			stale++
		case answer.err == nil && answer.result.Status == "confirmed":
			wins++
		default:
			t.Fatalf("unexpected decision: %+v", answer)
		}
	}
	if wins != 1 || stale != 1 {
		t.Fatal(results)
	}
	requireCounts(t, db, 1, 5, 5)
	fresh, err := s.AdminDetail(ctx, first, a.ID)
	requireErr(t, err, nil)
	if fresh.Revision != a.Revision+1 {
		t.Fatal(fresh)
	}
	switch fresh.Status {
	case "approved":
		requireIssues(t, db, 1)
		if fresh.Market == nil || fresh.Market.Ticker != "R1" {
			t.Fatal(fresh)
		}
	case "revision":
		requireIssues(t, db, 0)
		if fresh.Market != nil || fresh.Moderation.Reason != "Уточните категорию" {
			t.Fatal(fresh)
		}
	default:
		t.Fatal(fresh)
	}
}

func TestConcurrentApprovalReplay(t *testing.T) {
	db := listingPool(t)
	s := NewService(db)
	owner, admin := testOwner(t, db, 271), testModerator(t, db, 272)
	a := submittedForModeration(t, s, owner, admin, 150, "307")
	run := func() (Result, error) {
		return s.DecideModeration(t.Context(), admin, a.ID, a.Revision, requestKey(155), approve("ONE"))
	}
	results := together(run, run)
	for _, answer := range results {
		requireErr(t, answer.err, nil)
		if answer.result.Status != "confirmed" {
			t.Fatal(answer)
		}
	}
	if !reflect.DeepEqual(results[0].result, results[1].result) {
		t.Fatal(results)
	}
	requireCounts(t, db, 1, 5, 5)
	requireIssues(t, db, 1)
}

func TestConcurrentTickerApproval(t *testing.T) {
	db := listingPool(t)
	s := NewService(db)
	ctx := t.Context()
	p1, p2 := testOwner(t, db, 281), testOwner(t, db, 282)
	admin1, admin2 := testModerator(t, db, 283), testModerator(t, db, 284)
	a := submittedForModeration(t, s, p1, admin1, 160, "308")
	b := submittedForModeration(t, s, p2, admin2, 170, "309")
	left := func() (Result, error) {
		return s.DecideModeration(ctx, admin1, a.ID, a.Revision, requestKey(165), approve("Same9"))
	}
	right := func() (Result, error) {
		return s.DecideModeration(ctx, admin2, b.ID, b.Revision, requestKey(175), approve("sAme9"))
	}
	results := together(left, right)
	var confirmed, duplicates int
	for _, answer := range results {
		requireErr(t, answer.err, nil)
		switch {
		case answer.result.Status == "confirmed" && answer.result.Application.Market.Ticker == "SAME9":
			confirmed++
		case answer.result.Status == "rejected" && answer.result.Code == "duplicate":
			duplicates++
		default:
			t.Fatal(answer)
		}
	}
	if confirmed != 1 || duplicates != 1 {
		t.Fatal(results)
	}
	requireIssues(t, db, 1)
	requireCounts(t, db, 2, 10, 10)
	for _, x := range []struct {
		a     *Application
		admin identity.Principal
		run   func() (Result, error)
	}{{a, admin1, left}, {b, admin2, right}} {
		detail, err := s.AdminDetail(ctx, x.admin, x.a.ID)
		requireErr(t, err, nil)
		if detail.Status == "approved" {
			continue
		}
		if detail.Status != "pending" || detail.Revision != x.a.Revision || detail.Market != nil {
			t.Fatal(detail)
		}
		retry, err := x.run()
		requireErr(t, err, nil)
		if retry.Status != "rejected" || retry.Code != "duplicate" {
			t.Fatal(retry)
		}
		recovered, err := s.Request(ctx, x.admin, retry.RequestID)
		requireErr(t, err, nil)
		if !reflect.DeepEqual(retry, recovered) {
			t.Fatal(recovered)
		}
		alternate, err := s.DecideModeration(ctx, x.admin, x.a.ID, detail.Revision, requestKey(180), approve("Alt9"))
		requireErr(t, err, nil)
		if alternate.Status != "confirmed" {
			t.Fatal(alternate)
		}
	}
	requireIssues(t, db, 2)
}

func TestApprovalRollsBackAtReceipt(t *testing.T) {
	db := listingPool(t)
	s := NewService(db)
	ctx := t.Context()
	owner, admin := testOwner(t, db, 291), testModerator(t, db, 292)
	a := submittedForModeration(t, s, owner, admin, 190, "310")
	before := seedFinancialActivity(t, db, owner, admin)
	key, in := requestKey(195), approve("RETRY")
	_, err := db.Exec(ctx, "ALTER TABLE listing_requests ADD CONSTRAINT interrupt_approval_receipt CHECK (kind <> 'moderation_decided')")
	requireErr(t, err, nil)
	_, err = s.DecideModeration(ctx, admin, a.ID, a.Revision, key, in)
	requireSQLState(t, err, "23514")
	_, err = s.Request(ctx, admin, key)
	requireErr(t, err, ErrNotFound)
	fresh, err := s.AdminDetail(ctx, admin, a.ID)
	requireErr(t, err, nil)
	if fresh.Status != "pending" || fresh.Revision != a.Revision || fresh.Market != nil {
		t.Fatal(fresh)
	}
	requireCounts(t, db, 1, 4, 4)
	requireIssues(t, db, 0)
	if financialTables(t, db) != before {
		t.Fatal("failed transaction altered financial rows")
	}

	_, err = db.Exec(ctx, "ALTER TABLE listing_requests DROP CONSTRAINT interrupt_approval_receipt")
	requireErr(t, err, nil)
	r, err := s.DecideModeration(ctx, admin, a.ID, a.Revision, key, in)
	requireErr(t, err, nil)
	if r.Status != "confirmed" || r.Application.Market == nil {
		t.Fatal(r)
	}
	requireCounts(t, db, 1, 5, 5)
	requireIssues(t, db, 1)
	if financialTables(t, db) != before {
		t.Fatal("retry altered financial rows")
	}
}
