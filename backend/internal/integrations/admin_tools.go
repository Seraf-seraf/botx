package integrations

import (
	"context"
	"encoding/json"
	"errors"
	"strconv"
	"strings"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/Seraf-seraf/botx/backend/internal/listing"
	"github.com/Seraf-seraf/botx/backend/internal/news"
	"github.com/Seraf-seraf/botx/backend/internal/pricing"
	"github.com/Seraf-seraf/botx/backend/internal/trading"
	"github.com/jackc/pgx/v5"
)

type AdminTools struct {
	*ClientTools
	Source *pricing.Source
}

func (s *Service) AdminTools() *AdminTools {
	return &AdminTools{ClientTools: s.ClientTools(), Source: s.services.Source}
}

type AdminCommand struct {
	Command
	Reason string `json:"reason"`
}

type ListingDecision struct {
	AdminCommand
	ID int64 `json:"id,string"`
}

type PublicationDecision struct {
	AdminCommand
	ID               int64 `json:"id,string" jsonschema:"publicationId from get_publication"`
	ReviewedRevision int64 `json:"reviewedRevision,string" jsonschema:"latestRevision from get_publication"`
}

type publicationTerms struct {
	PublicationDecision
	Publication news.PublicationPreview `json:"publication"`
}

func (in PublicationDecision) decision(kind string) news.PublicationDecision {
	return news.PublicationDecision{
		Decision:         news.Decision{Decision: strings.TrimSuffix(kind, "_publication"), Reason: in.Reason},
		ReviewedRevision: in.ReviewedRevision,
	}
}

type ListingApproval struct {
	ListingDecision
	Ticker         string         `json:"ticker"`
	BasePriceMinor economy.Amount `json:"basePriceMinor,string"`
	IssuedQuantity int64          `json:"issuedQuantity,string"`
}

func (in ListingApproval) approval() listing.ModerationDecision {
	return listing.ModerationDecision{Decision: "approve", Ticker: in.Ticker, BasePriceMinor: in.BasePriceMinor, IssuedQuantity: in.IssuedQuantity}
}

type MarketAction struct {
	AdminCommand
	MarketID int64 `json:"marketId,string"`
}

type MarketTransition struct {
	MarketAction
	Phase string `json:"phase" jsonschema:"start or finish"`
}

type SettingsAction struct {
	AdminCommand
	Values map[string]string `json:"values,omitempty"`
	Clear  []string          `json:"clear,omitempty"`
}

type settingsTerms struct {
	SettingsAction
	ResetValues map[string]string `json:"resetValues,omitempty"`
}

type TreasuryAction struct {
	AdminCommand
	Target  string         `json:"target" jsonschema:"user, bot or system"`
	OwnerID int64          `json:"ownerId,string,omitempty"`
	Amount  economy.Amount `json:"amountMinor,string"`
}

type treasuryTerms struct {
	TreasuryAction
	Preview economy.Preview `json:"preview"`
}

func adminAllowed(p identity.Principal, kind string) bool {
	switch kind {
	case "approve_publication", "return_publication", "reject_publication":
		return identity.Can(p, identity.ModeratePublications)
	case "approve_listing", "reject_listing", "return_listing":
		return identity.Can(p, identity.ModerateListings)
	case "open_market", "suspend_market", "resume_market", "delist_market":
		return identity.Can(p, identity.ManageMarkets)
	case "set_fee_rules", "set_platform_settings", SetBotDividendSettings:
		return identity.Can(p, identity.WriteSettings)
	case "issue_bc":
		return identity.Can(p, identity.Issue)
	case "adjust_bc":
		return identity.Can(p, identity.Adjust)
	}
	return false
}

func (c *AdminTools) propose(ctx context.Context, a AgentAccess, cmd AdminCommand, input IntentInput) (AgentAction, error) {
	if a.Audience != "admin" || !adminAllowed(a.Principal, input.Kind) {
		return AgentAction{}, identity.ErrForbidden
	}
	// A bot without overrides has revision zero.
	if cmd.Reason == "" || strings.ContainsRune(cmd.Reason, 0) || cmd.ExpectedRevision < 0 ||
		cmd.ExpectedRevision == 0 && input.Kind != SetBotDividendSettings {
		return AgentAction{}, economy.ErrInvalid
	}
	input.RequestID = cmd.RequestID
	input.ExpiresAt = c.now().UTC().Add(5 * time.Minute)
	i, err := c.CreateIntent(ctx, a, input)
	if err != nil {
		return AgentAction{}, err
	}
	return action(i)
}

func (c *AdminTools) RequestListing(ctx context.Context, a AgentAccess, kind string, in ListingApproval) (AgentAction, error) {
	if !listing.ValidRequestID(in.RequestID) || in.ID <= 0 {
		return AgentAction{}, economy.ErrInvalid
	}
	in.RequestID = strings.ToLower(in.RequestID)
	in.Reason = strings.TrimSpace(in.Reason)
	var terms any = in.ListingDecision
	if kind == "approve_listing" {
		market, code := in.approval().PreviewMarket()
		if code != "" {
			return AgentAction{}, economy.ErrInvalid
		}
		in.Ticker = market.Ticker
		terms = in
	}
	return c.propose(ctx, a, in.AdminCommand, IntentInput{Kind: kind, Target: strconv.FormatInt(in.ID, 10), Terms: terms})
}

func (c *AdminTools) RequestPublication(ctx context.Context, a AgentAccess, kind string, in PublicationDecision) (AgentAction, error) {
	in.Reason = strings.TrimSpace(in.Reason)
	return c.propose(ctx, a, in.AdminCommand, IntentInput{
		Kind: kind, Target: strconv.FormatInt(in.ID, 10), Terms: in,
		preview: func(ctx context.Context, tx pgx.Tx) (any, error) {
			pub, err := news.PreviewDecisionTx(ctx, tx, a.Principal, in.ID, news.Command(in.Command), in.decision(kind))
			return publicationTerms{in, pub}, err
		},
	})
}

func (c *AdminTools) RequestMarket(ctx context.Context, a AgentAccess, kind string, in MarketTransition) (AgentAction, error) {
	if in.MarketID <= 0 {
		return AgentAction{}, economy.ErrInvalid
	}
	in.Reason = strings.TrimSpace(in.Reason)
	var terms any = in.MarketAction
	if kind == "delist_market" {
		if in.Phase != "start" && in.Phase != "finish" {
			return AgentAction{}, economy.ErrInvalid
		}
		terms = in
	}
	return c.propose(ctx, a, in.AdminCommand, IntentInput{Kind: kind, Target: strconv.FormatInt(in.MarketID, 10), Terms: terms})
}

func (c *AdminTools) FeeRules(ctx context.Context, p identity.Principal) (economy.Settings, error) {
	v, err := c.Wallet.GetSettings(ctx, p)
	if err != nil {
		return economy.Settings{}, err
	}
	fees := economy.Settings{Revision: v.Revision, Values: make(map[string]string)}
	for _, key := range []string{"buyRate", "sellRate", "transferRate", "paymentRate", "rewardRate", "adminRate"} {
		fees.Values[key] = v.EffectiveValue(key)
	}
	return fees, nil
}

func (c *AdminTools) RequestSettings(ctx context.Context, a AgentAccess, kind string, in SettingsAction) (AgentAction, error) {
	if len(in.Values)+len(in.Clear) == 0 {
		return AgentAction{}, economy.ErrInvalid
	}
	if kind == "set_fee_rules" {
		for key := range in.Values {
			if !strings.HasSuffix(key, "Rate") || strings.HasPrefix(key, "dividend") {
				return AgentAction{}, economy.ErrInvalid
			}
		}
		for _, key := range in.Clear {
			if !strings.HasSuffix(key, "Rate") || strings.HasPrefix(key, "dividend") {
				return AgentAction{}, economy.ErrInvalid
			}
		}
	}
	in.Reason = strings.TrimSpace(in.Reason)
	terms := settingsTerms{SettingsAction: in, ResetValues: make(map[string]string)}
	for _, key := range in.Clear {
		if v := (economy.Settings{}).EffectiveValue(key); v != "" {
			terms.ResetValues[key] = v
		}
	}
	return c.propose(ctx, a, in.AdminCommand, IntentInput{
		Kind: kind, Target: "economy_settings", Terms: terms,
		preview: func(ctx context.Context, tx pgx.Tx) (any, error) {
			change := economy.Change{Revision: in.ExpectedRevision, Values: in.Values, Clear: in.Clear}
			return terms, change.ValidateTx(ctx, tx)
		},
	})
}

func (c *AdminTools) RequestTreasury(ctx context.Context, a AgentAccess, kind string, in TreasuryAction) (AgentAction, error) {
	order := economy.Order{Target: in.Target, Owner: in.OwnerID, Amount: in.Amount}
	switch kind {
	case "issue_bc":
		order.Kind = "issuance"
	case "adjust_bc":
		order.Kind = "adjust"
	default:
		return AgentAction{}, economy.ErrInvalid
	}
	in.Reason = strings.TrimSpace(in.Reason)
	return c.propose(ctx, a, in.AdminCommand, IntentInput{
		Kind: kind, Target: in.Target + "/" + strconv.FormatInt(in.OwnerID, 10), Terms: in,
		preview: func(ctx context.Context, tx pgx.Tx) (any, error) {
			v, err := c.Wallet.PreviewTx(ctx, tx, a.Principal, order)
			return treasuryTerms{in, v}, err
		},
	})
}

func (s *Service) executeAdminTx(ctx context.Context, tx pgx.Tx, p identity.Principal, i Intent) (string, any, error) {
	if !adminAllowed(p, i.Kind) {
		return "", nil, identity.ErrForbidden
	}
	status, receipt, err := s.applyAdminTx(ctx, tx, p, i)
	switch {
	case errors.Is(err, economy.ErrConflict), errors.Is(err, listing.ErrConflict), errors.Is(err, news.ErrConflict):
		return "rejected", map[string]string{"code": "idempotency_conflict"}, nil
	case errors.Is(err, economy.ErrMissing), errors.Is(err, listing.ErrMissing), errors.Is(err, news.ErrMissing):
		return "rejected", map[string]string{"code": "not_found"}, nil
	case errors.Is(err, economy.ErrInvalid), errors.Is(err, listing.ErrInvalid), errors.Is(err, news.ErrInvalid):
		return "rejected", map[string]string{"code": "invalid_request"}, nil
	}
	return status, receipt, err
}

func (s *Service) applyAdminTx(ctx context.Context, tx pgx.Tx, p identity.Principal, i Intent) (string, any, error) {
	switch i.Kind {
	case "approve_publication", "return_publication", "reject_publication":
		var in PublicationDecision
		if err := json.Unmarshal(i.Terms, &in); err != nil {
			return "", nil, err
		}
		r, err := s.services.News.WithCommandTx(tx).Decide(ctx, p, in.ID, news.Command(in.Command), in.decision(i.Kind))
		if err != nil {
			return "", nil, err
		}
		receipt := map[string]string{"status": r.Status, "code": r.Code, "publicationId": strconv.FormatInt(in.ID, 10)}
		if pub := r.Publication; pub != nil {
			receipt["revision"] = strconv.FormatInt(pub.Revision, 10)
			receipt["publicationStatus"] = pub.Status
		}
		return r.Status, receipt, nil
	case "approve_listing", "reject_listing", "return_listing":
		var in ListingApproval
		if err := json.Unmarshal(i.Terms, &in); err != nil {
			return "", nil, err
		}
		decision := listing.ModerationDecision{Decision: strings.TrimSuffix(i.Kind, "_listing"), Reason: in.Reason}
		if i.Kind == "approve_listing" {
			// Approval accepts only issuance parameters. Its reason stays in the
			// signed-in administrator's decision, separate from a moderation refusal.
			decision = in.approval()
		}
		r, err := s.services.Listings.WithCommandTx(tx).Decide(ctx, p, in.ID, listing.Command(in.Command), decision)
		if err != nil {
			return "", nil, err
		}
		receipt := map[string]any{"status": r.Status, "code": r.Code, "id": strconv.FormatInt(in.ID, 10)}
		if a := r.Application; a != nil {
			receipt["revision"] = strconv.FormatInt(a.Revision, 10)
			receipt["applicationStatus"] = a.Status
			receipt["market"] = a.Market
		}
		return r.Status, receipt, nil
	case "open_market", "suspend_market", "resume_market", "delist_market":
		var in MarketTransition
		if err := json.Unmarshal(i.Terms, &in); err != nil {
			return "", nil, err
		}
		markets := s.services.Trades.WithMarketTx(tx)
		r, err := in.apply(ctx, markets, p, i.Kind)
		return r.Status, r, err
	case SetBotDividendSettings:
		var in AdminDividendSettingsAction
		if err := json.Unmarshal(i.Terms, &in); err != nil {
			return "", nil, err
		}
		change := in.change()
		change.Confirmed = true
		r, err := s.services.Wallet.WithCommandTx(tx).ChangeBotDividends(ctx, p, in.BotID, change)
		return r.Status, r, err
	case "set_fee_rules", "set_platform_settings":
		var in SettingsAction
		if err := json.Unmarshal(i.Terms, &in); err != nil {
			return "", nil, err
		}
		r, err := s.services.Wallet.WithCommandTx(tx).ChangeSettings(ctx, p, economy.Change{RequestID: i.RequestID, Revision: in.ExpectedRevision, Reason: in.Reason, Confirmed: true, Values: in.Values, Clear: in.Clear})
		return r.Status, r, err
	case "issue_bc", "adjust_bc":
		var in treasuryTerms
		if err := json.Unmarshal(i.Terms, &in); err != nil {
			return "", nil, err
		}
		if in.ExpectedRevision != in.Preview.Revision {
			return "rejected", map[string]string{"code": "stale"}, nil
		}
		r, err := s.services.Wallet.WithCommandTx(tx).Submit(ctx, p, economy.TreasuryCommand{Order: in.Preview.Order, RequestID: i.RequestID, Reason: in.Reason, Confirmation: in.Preview.Confirmation, Confirmed: true})
		return r.Status, r, err
	}
	return "", nil, identity.ErrForbidden
}

func (in MarketTransition) apply(ctx context.Context, markets *trading.Service, p identity.Principal, kind string) (trading.MarketResult, error) {
	cmd := trading.MarketCommand{RequestID: in.RequestID, ExpectedRevision: in.ExpectedRevision, Reason: in.Reason}
	switch kind {
	case "open_market":
		return markets.OpenMarket(ctx, p, in.MarketID, cmd)
	case "suspend_market":
		return markets.Suspend(ctx, p, in.MarketID, cmd)
	case "resume_market":
		return markets.Resume(ctx, p, in.MarketID, cmd)
	case "delist_market":
		switch in.Phase {
		case "start":
			return markets.StartDelisting(ctx, p, in.MarketID, cmd)
		case "finish":
			return markets.FinishDelisting(ctx, p, in.MarketID, cmd)
		}
	}
	return trading.MarketResult{}, economy.ErrInvalid
}
