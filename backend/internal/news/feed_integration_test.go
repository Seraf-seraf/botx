//go:build integration

package news

import (
	"errors"
	"fmt"
	"reflect"
	"testing"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/Seraf-seraf/botx/backend/internal/listing"
	"github.com/Seraf-seraf/botx/backend/internal/trading"
)

func systemStory() SystemNews {
	return SystemNews{Content: Content{Title: "Обновление BOTX", Body: "Открыли раздел новостей", Category: "update"}, Reason: "Решение редакции"}
}

func TestFeedAndSubscriptionsWithoutListing(t *testing.T) {
	s, ctx, reader := fixture(t), t.Context(), player(3)
	bot := verified(t, s).BotID
	pub := publish(t, s, bot)
	check := func(p identity.Principal, f Filter, wants ...int64) {
		t.Helper()
		page, err := s.Feed(ctx, p, f)
		must(t, err)
		if page.Items == nil || len(page.Items) != len(wants) || page.NextCursor != "" {
			t.Fatalf("for %+v got %+v, want %v", f, page, wants)
		}
		for i, id := range wants {
			if page.Items[i].PublicationID != id {
				t.Fatal(page)
			}
		}
	}
	check(reader, Filter{}, pub.PublicationID)
	check(reader, Filter{Feed: "subscriptions"})
	check(reader, Filter{Feed: "portfolio"})
	if _, err := s.SetSubscription(ctx, reader, 999, "missing", true); !errors.Is(err, ErrMissing) {
		t.Fatal(err)
	}
	added, err := s.SetSubscription(ctx, reader, bot, "add", true)
	must(t, err)
	if added.Status != "confirmed" || !*added.Subscribed || added.BotID != bot {
		t.Fatal(added)
	}
	_, err = s.SetSubscription(ctx, reader, bot, "again", true)
	must(t, err)
	check(reader, Filter{Feed: "subscriptions", Category: "patchnote"}, pub.PublicationID)
	check(reader, Filter{Feed: "portfolio"})
	check(player(4), Filter{Feed: "subscriptions"})
	subs, err := s.Subscriptions(ctx, reader, "")
	must(t, err)
	if len(subs.Items) != 1 || subs.Items[0].Name != "StudyBot" || subs.Items[0].Symbol != "" {
		t.Fatal(subs)
	}
	if _, err := s.SetSubscription(ctx, reader, bot, "add", false); !errors.Is(err, ErrConflict) {
		t.Fatal(err)
	}
	removed, err := s.SetSubscription(ctx, reader, bot, "remove", false)
	must(t, err)
	if removed.Subscribed == nil || *removed.Subscribed {
		t.Fatal(removed)
	}
	replay, err := s.SetSubscription(ctx, reader, bot, "add", true)
	must(t, err)
	if !reflect.DeepEqual(added, replay) {
		t.Fatal(replay)
	}
	check(reader, Filter{Feed: "subscriptions"})
	subs, err = s.Subscriptions(ctx, reader, "")
	must(t, err)
	if subs.Items == nil || len(subs.Items) != 0 {
		t.Fatal(subs)
	}

	if _, err := s.PublishSystem(ctx, player(2), "denied", systemStory()); !errors.Is(err, identity.ErrForbidden) {
		t.Fatal(err)
	}
	r, err := s.PublishSystem(ctx, admin(1), "system", systemStory())
	sys := confirmed(t, r, err)
	if sys.Source != "system" || sys.BotID != 0 || sys.ActiveRevision != 1 || sys.Status != "published" {
		t.Fatal(sys)
	}
	check(reader, Filter{Feed: "all"}, sys.PublicationID, pub.PublicationID)
	check(reader, Filter{Feed: "system"}, sys.PublicationID)
	check(reader, Filter{Feed: "system", BotID: bot})
	check(reader, Filter{BotID: bot}, pub.PublicationID)
	check(reader, Filter{Category: "update"}, sys.PublicationID)
	check(reader, Filter{Category: "patchnote"}, pub.PublicationID)
	post, err := s.Article(ctx, reader, sys.PublicationID)
	must(t, err)
	if post.Source != "system" || post.AuthorName != "Команда BOTX" || post.BotID != 0 || post.BotName != "" || post.Content != systemStory().Content {
		t.Fatal(post)
	}
	history, err := s.History(ctx, reader, sys.PublicationID, "")
	must(t, err)
	if len(history.Items) != 1 || history.Items[0] != post {
		t.Fatal(history)
	}
}

func TestSystemNewsReplayAndAudit(t *testing.T) {
	s, ctx := fixture(t), t.Context()
	d := systemStory()
	d.Reason = " "
	bad, err := s.PublishSystem(ctx, admin(1), "empty", d)
	must(t, err)
	if bad.Code != "invalid_reason" {
		t.Fatal(bad)
	}
	d = systemStory()
	start := make(chan struct{})
	type outcome struct {
		r   Result
		err error
	}
	done := make(chan outcome, 2)
	for range 2 {
		go func() {
			<-start
			r, err := s.PublishSystem(ctx, admin(1), "publish", d)
			done <- outcome{r, err}
		}()
	}
	close(start)
	a, b := <-done, <-done
	first := confirmed(t, a.r, a.err)
	must(t, b.err)
	if !reflect.DeepEqual(a.r, b.r) {
		t.Fatal(a, b)
	}
	if _, err := s.Lookup(ctx, player(1), "publish"); !errors.Is(err, identity.ErrForbidden) {
		t.Fatal(err)
	}
	if _, err := s.PublishSystem(ctx, player(1), "publish", d); !errors.Is(err, identity.ErrForbidden) {
		t.Fatal(err)
	}
	if _, err := s.AdminPublication(ctx, admin(1), first.PublicationID, ""); !errors.Is(err, ErrMissing) {
		t.Fatal(err)
	}
	if _, err := s.SaveRevision(ctx, admin(1), first.PublicationID, Command{RequestID: "override", ExpectedRevision: 1}, patchnote()); !errors.Is(err, ErrMissing) {
		t.Fatal(err)
	}
	var count int
	must(t, s.db.QueryRow(ctx, `SELECT count(*) FROM news_events WHERE actor_id=1 AND actor_name='user_1' AND publication_id=$1
 AND kind='system_publish' AND reason=$2 AND bot_id IS NULL AND created_at=$3`, first.PublicationID, d.Reason, s.now()).Scan(&count))
	if count != 1 {
		t.Fatal(count)
	}
	d.Content.Title = "Другая новость"
	if _, err := s.PublishSystem(ctx, admin(1), "publish", d); !errors.Is(err, ErrConflict) {
		t.Fatal(err)
	}
}

func TestBotEventFilterBeforePagination(t *testing.T) {
	s, ctx, reader := fixture(t), t.Context(), player(3)
	bot := verified(t, s).BotID
	add := func(category string, n int) {
		t.Helper()
		key := fmt.Sprintf("%s-%d", category, n)
		content := patchnote()
		content.Category = category
		r, err := s.CreateDraft(ctx, player(2), bot, "create-"+key, content)
		pub := confirmed(t, r, err)
		r, err = s.Submit(ctx, player(2), pub.PublicationID, Command{RequestID: "submit-" + key, ExpectedRevision: pub.Revision})
		pub = confirmed(t, r, err)
		r, err = s.Decide(ctx, admin(1), pub.PublicationID, Command{RequestID: "publish-" + key, ExpectedRevision: pub.Revision}, review(pub, "approve"))
		confirmed(t, r, err)
	}
	add("announcement", 1)
	add("incident", 1)
	for i := range pageSize {
		add("patchnote", i)
	}
	page, err := s.Feed(ctx, reader, Filter{BotID: bot, Category: "events"})
	must(t, err)
	if len(page.Items) != 2 || page.Items[0].Content.Category != "incident" ||
		page.Items[1].Content.Category != "announcement" || page.NextCursor != "" {
		t.Fatal(page)
	}
}

func TestFeedOrderAndActiveContent(t *testing.T) {
	s, ctx, p := fixture(t), t.Context(), player(3)
	bot := verified(t, s).BotID
	pub := publish(t, s, bot)
	for i := range pageSize {
		r, err := s.PublishSystem(ctx, admin(1), fmt.Sprintf("system-%d", i), systemStory())
		confirmed(t, r, err)
	}
	d := patchnote()
	d.Title, d.Category = "Следующий релиз", "announcement"
	r, err := s.SaveRevision(ctx, player(2), pub.PublicationID, Command{RequestID: "edit", ExpectedRevision: pub.Revision}, d)
	draft := confirmed(t, r, err)
	r, err = s.Submit(ctx, player(2), pub.PublicationID, Command{RequestID: "resubmit", ExpectedRevision: draft.Revision})
	pending := confirmed(t, r, err)
	byBot, err := s.Feed(ctx, p, Filter{Feed: "bots"})
	must(t, err)
	if len(byBot.Items) != 1 || byBot.Items[0].PublicationID != pub.PublicationID ||
		byBot.Items[0].Content != patchnote() || byBot.NextCursor != "" {
		t.Fatal(byBot)
	}
	page, err := s.Feed(ctx, p, Filter{Category: "announcement"})
	must(t, err)
	if len(page.Items) != 0 {
		t.Fatal(page)
	}
	page, err = s.Feed(ctx, p, Filter{Category: "patchnote"})
	must(t, err)
	if len(page.Items) != 1 || page.Items[0].Content != patchnote() {
		t.Fatal(page)
	}
	r, err = s.Decide(ctx, admin(1), pub.PublicationID, Command{RequestID: "decide", ExpectedRevision: pending.Revision}, review(pending, "approve"))
	confirmed(t, r, err)
	page, err = s.Feed(ctx, p, Filter{})
	must(t, err)
	if len(page.Items) != pageSize || page.NextCursor == "" {
		t.Fatal(page)
	}
	for i, item := range page.Items {
		if item.PublicationID != int64(pageSize+1-i) || !item.PublishedAt.Equal(s.now()) {
			t.Fatal(i, item)
		}
	}
	tail, err := s.Feed(ctx, p, Filter{Cursor: page.NextCursor})
	must(t, err)
	if len(tail.Items) != 1 || tail.Items[0].PublicationID != pub.PublicationID || tail.Items[0].Content != d || tail.NextCursor != "" {
		t.Fatal(tail)
	}
	for _, invalid := range []Filter{{Feed: "owner"}, {BotID: -1}, {Category: "other"}, {Cursor: "invalid"}, {Cursor: "1."}} {
		if _, err := s.Feed(ctx, p, invalid); !errors.Is(err, ErrInvalid) {
			t.Fatal(invalid, err)
		}
	}
}

func TestPortfolioFeedAndNoMoneyEffects(t *testing.T) {
	s, ctx, p := fixture(t), t.Context(), player(3)
	a := verified(t, s)
	l := listing.NewService(s.db)
	r, err := l.Submit(ctx, player(2), a.ID, listingCmd(4, a.Revision))
	a = application(t, r, err)
	r, err = l.Decide(ctx, admin(1), a.ID, listingCmd(5, a.Revision), listing.ModerationDecision{Decision: "approve", Ticker: "STUDY", BasePriceMinor: 24000, IssuedQuantity: 42})
	a = application(t, r, err)
	e := economy.NewService(s.db)
	settings, err := e.GetSettings(ctx, admin(1))
	must(t, err)
	_, err = e.ChangeSettings(ctx, admin(1), economy.Change{RequestID: "enable", Revision: settings.Revision, Reason: "Тест", Confirmed: true, Values: map[string]string{"tradeEnabled": "true", "startMinor": "328000"}})
	must(t, err)
	order := economy.Order{Kind: "reserve", Target: "system", Amount: 1000000}
	v, err := e.Preview(ctx, admin(1), order)
	must(t, err)
	_, err = e.Submit(ctx, admin(1), economy.TreasuryCommand{Order: order, RequestID: "reserve", Confirmation: v.Confirmation, Confirmed: true, Reason: "Тест"})
	must(t, err)
	_, err = e.EnsureInitialGrant(ctx, p, "start")
	must(t, err)
	trade := trading.NewService(s.db, s.now)
	_, err = trade.OpenMarket(ctx, admin(1), a.Market.ID, trading.MarketCommand{RequestID: "open", ExpectedRevision: 1, Reason: "Тест"})
	must(t, err)
	transact := func(side string) {
		t.Helper()
		q, err := trade.IssueQuote(ctx, p, trading.IssueCommand{RequestID: "quote-" + side, Order: trading.Order{MarketID: a.Market.ID, Side: side, Quantity: 1}})
		must(t, err)
		if q.Code != "" {
			t.Fatal(q)
		}
		result, err := trade.Execute(ctx, p, trading.TradeCommand{RequestID: side, QuoteID: q.QuoteID})
		must(t, err)
		if result.Status != "confirmed" {
			t.Fatal(result)
		}
	}
	transact("buy")
	detail, err := l.OwnerDetail(ctx, player(2), a.ID)
	must(t, err)
	if detail.Trading == nil || detail.Trading.ReserveQuantity != 41 || detail.Market.ReserveQuantity != 42 {
		t.Fatal("current reserve and original issue", detail.Trading, detail.Market)
	}
	snapshot := func() [3]int64 {
		var data [3]int64
		must(t, s.db.QueryRow(ctx, `SELECT revision,price_minor,(SELECT count(*) FROM operations)
 FROM market_price_state JOIN quote_history USING (market_id,revision)`).Scan(&data[0], &data[1], &data[2]))
		return data
	}
	before := snapshot()
	pub := publish(t, s, a.BotID)
	_, err = s.SetSubscription(ctx, p, a.BotID, "follow", true)
	must(t, err)
	page, err := s.Feed(ctx, p, Filter{Feed: "portfolio"})
	must(t, err)
	if len(page.Items) != 1 || page.Items[0].PublicationID != pub.PublicationID || page.Items[0].Symbol != "STUDY" {
		t.Fatal(page)
	}
	if after := snapshot(); after != before {
		t.Fatal(before, after)
	}
	transact("sell")
	page, err = s.Feed(ctx, p, Filter{Feed: "portfolio"})
	must(t, err)
	if len(page.Items) != 0 {
		t.Fatal(page)
	}
}
