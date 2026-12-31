package httpapi

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"reflect"
	"strconv"

	"github.com/Seraf-seraf/botx/backend/internal/config"
	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/Seraf-seraf/botx/backend/internal/integrations"
	"github.com/Seraf-seraf/botx/backend/internal/listing"
	"github.com/Seraf-seraf/botx/backend/internal/marketquery"
	"github.com/Seraf-seraf/botx/backend/internal/news"
	"github.com/Seraf-seraf/botx/backend/internal/payments"
	"github.com/Seraf-seraf/botx/backend/internal/pricing"
	"github.com/Seraf-seraf/botx/backend/internal/rating"
	"github.com/Seraf-seraf/botx/backend/internal/trading"
	"github.com/google/jsonschema-go/jsonschema"
	"github.com/modelcontextprotocol/go-sdk/auth"
	"github.com/modelcontextprotocol/go-sdk/mcp"
	"github.com/modelcontextprotocol/go-sdk/oauthex"
)

func RegisterMCP(mux *http.ServeMux, sessions *identity.Service, svc *integrations.Service, cfg config.Integrations, policy identity.Policy, votes *rating.Service, markets *marketquery.Service) {
	oauth := integrations.NewOAuth(svc, cfg, policy)
	registerOAuth(mux, cfg, oauth)
	registerAgentRoutes(mux, cfg, sessions, svc, oauth)
	for _, audience := range []string{"client", "admin", "bot"} {
		path := "/mcp/" + audience
		metadata := "/.well-known/oauth-protected-resource" + path
		resource := auth.ProtectedResourceMetadataHandler(&oauthex.ProtectedResourceMetadata{
			Resource: cfg.Issuer + path, AuthorizationServers: []string{cfg.Issuer}, ScopesSupported: integrations.MCPScopes(audience), BearerMethodsSupported: []string{"header"},
		})
		mux.Handle(metadata, agentOrigin(cfg, resource))
		srv := mcp.NewServer(&mcp.Implementation{Name: "botx-" + audience, Version: "1"}, &mcp.ServerOptions{Capabilities: &mcp.ServerCapabilities{Tools: &mcp.ToolCapabilities{}}})
		srv.AddReceivingMiddleware(toolResponses)
		if audience == "bot" {
			registerBotTools(srv, svc.BotTools())
		} else if len(cfg.Secret) > 0 {
			switch audience {
			case "client":
				registerClientTools(srv, svc.ClientTools(), votes, oauth, markets)
			case "admin":
				registerAdminTools(srv, svc.AdminTools(), votes, markets)
			}
		}
		transport := mcp.NewStreamableHTTPHandler(func(*http.Request) *mcp.Server { return srv }, &mcp.StreamableHTTPOptions{Stateless: true, JSONResponse: true})
		verify := func(ctx context.Context, token string, r *http.Request) (*auth.TokenInfo, error) {
			if len(r.Header.Values("Authorization")) != 1 {
				return nil, auth.ErrInvalidToken
			}
			a, err := oauth.Verify(ctx, audience, token)
			if err != nil {
				return nil, auth.ErrInvalidToken
			}
			if audience == "client" {
				// A player grant cannot use elevated roles through shared lookups.
				a.Principal = identity.Policy{}.Player(a.Principal.User)
			}
			return &auth.TokenInfo{UserID: strconv.FormatInt(a.ConnectionID, 10), Scopes: []string{audience}, Expiration: a.ExpiresAt, Extra: map[string]any{"access": a}}, nil
		}
		opts := &auth.RequireBearerTokenOptions{Scopes: []string{audience}, AllowMissingExpiration: audience == "bot"}
		if len(cfg.Secret) > 0 {
			opts.ResourceMetadataURL = cfg.Issuer + metadata
		}
		protect := auth.RequireBearerToken(verify, opts)
		if audience == "bot" {
			mux.Handle(path, checkOrigin(cfg, protect(transport)))
		} else {
			mux.Handle(path, agentOrigin(cfg, protect(transport)))
		}
	}
}

func toolResponses(next mcp.MethodHandler) mcp.MethodHandler {
	return func(ctx context.Context, method string, req mcp.Request) (mcp.Result, error) {
		result, err := next(ctx, method, req)
		if list, ok := result.(*mcp.ListToolsResult); ok && list != nil && err == nil {
			if extra := req.GetExtra(); extra != nil && extra.TokenInfo != nil && len(extra.TokenInfo.Scopes) == 1 {
				slog.InfoContext(ctx, "MCP tools/list", "audience", extra.TokenInfo.Scopes[0], "count", len(list.Tools))
			}
		}
		// SDK validation runs before the typed handler. Keep raw arguments out of
		// diagnostics and give clients the same error format on either path.
		if r, ok := result.(*mcp.CallToolResult); ok && r != nil && r.IsError && r.StructuredContent == nil {
			return toolFailure(economy.ErrInvalid), nil
		}
		return result, err
	}
}

func botWalletSchema(kind, field string) *jsonschema.Schema {
	return &jsonschema.Schema{
		Type: "object", Required: []string{"kind", field},
		Properties: map[string]*jsonschema.Schema{
			"kind": {Type: "string", Enum: []any{kind}},
			field:  {Type: "string", Pattern: "^[1-9][0-9]*$"},
		},
		AdditionalProperties: &jsonschema.Schema{Not: &jsonschema.Schema{}},
	}
}

// Every registration declares its effect, including tools with the same
// name but different behavior across audiences. All targets belong to BOTX.
type toolEffect uint8

const (
	toolRead   toolEffect = iota
	toolAppend            // Creates a record once per requestId.
	toolChange            // Can overwrite state or lead to an irreversible transaction.
)

func (effect toolEffect) annotations() *mcp.ToolAnnotations {
	return &mcp.ToolAnnotations{
		ReadOnlyHint:    effect == toolRead,
		DestructiveHint: new(effect == toolChange),
		IdempotentHint:  true,
		OpenWorldHint:   new(false),
	}
}

// Preserve the decimal strings used by the shared command types. Without
// this override the inferred schema expects JSON numbers for Go int64 fields.
func addTool[In any](srv *mcp.Server, effect toolEffect, name, description string, call func(context.Context, integrations.AgentAccess, In) (any, error)) {
	decimal := &jsonschema.Schema{Type: "string", Pattern: "^(0|[1-9][0-9]*)$"}
	amount := decimal
	if name == "adjust_bc" {
		amount = &jsonschema.Schema{Type: "string", Pattern: "^-?[1-9][0-9]*$"}
	}
	schema, err := jsonschema.For[In](&jsonschema.ForOptions{TypeSchemas: map[reflect.Type]*jsonschema.Schema{
		reflect.TypeFor[int64](): decimal, reflect.TypeFor[economy.Amount](): amount,
		reflect.TypeFor[optionalPositive](): {Type: "string", Pattern: "^[1-9][0-9]*$"},
		reflect.TypeFor[payments.BotWalletTarget](): {OneOf: []*jsonschema.Schema{
			botWalletSchema("user", "telegramId"), botWalletSchema("bot", "id"),
		}},
	}})
	if err != nil {
		panic(err)
	}
	tool := &mcp.Tool{Name: name, Description: description, InputSchema: schema, Annotations: effect.annotations()}
	mcp.AddTool(srv, tool, func(ctx context.Context, r *mcp.CallToolRequest, in In) (*mcp.CallToolResult, any, error) {
		if r.Extra == nil || r.Extra.TokenInfo == nil {
			return toolFailure(identity.ErrUnauthorized), nil, nil
		}
		a, ok := r.Extra.TokenInfo.Extra["access"].(integrations.AgentAccess)
		if !ok {
			return toolFailure(identity.ErrUnauthorized), nil, nil
		}
		result, err := call(ctx, a, in)
		if err != nil {
			return toolFailure(err), nil, nil
		}
		return nil, result, nil
	})
}

func toolFailure(err error) *mcp.CallToolResult {
	code, message := "unavailable", "Сервис временно недоступен. Проверьте результат команды по requestId."
	switch {
	case errors.Is(err, identity.ErrForbidden), errors.Is(err, identity.ErrUnauthorized):
		code, message = "forbidden", "Для этого действия нет доступа."
	case errors.Is(err, economy.ErrDividendSettingsChanged):
		code, message = "stale", "Условия или дата изменились. Получите актуальные настройки через get_bot_dividend_settings."
	case errors.Is(err, economy.ErrSettingsChanged):
		code, message = "stale", "Настройки изменились. Запросите актуальную версию через get_platform_settings."
	case errors.Is(err, economy.ErrRequiredSetting):
		code, message = "invalid_request", "Нельзя сбросить стартовый баланс и комиссии покупки и продажи. Укажите новое значение."
	case errors.Is(err, economy.ErrTransferWindow):
		code, message = "invalid_request", "Задайте или сбросьте бюджет и период переводов вместе."
	case errors.Is(err, economy.ErrSaleRate):
		code, message = "invalid_request", "Укажите комиссию продажи от 0 до 100%."
	case errors.Is(err, economy.ErrInvalid), errors.Is(err, news.ErrInvalid), errors.Is(err, listing.ErrInvalid), errors.Is(err, rating.ErrInvalid), errors.Is(err, errMarketQuery):
		code, message = "invalid_request", "Проверьте параметры запроса."
	case errors.Is(err, economy.ErrMissing), errors.Is(err, pricing.ErrClosed), errors.Is(err, news.ErrMissing), errors.Is(err, listing.ErrMissing), errors.Is(err, rating.ErrMissing):
		code, message = "not_found", "Объект не найден."
	case errors.Is(err, economy.ErrConflict), errors.Is(err, news.ErrConflict), errors.Is(err, listing.ErrConflict), errors.Is(err, rating.ErrConflict):
		code, message = "idempotency_conflict", "Ключ уже использован для другой команды."
	case errors.Is(err, integrations.ErrQuoteExpired):
		code, message = "quote_expired", "Срок котировки истёк. Запросите новую."
	case errors.Is(err, integrations.ErrQuoteUsed):
		code, message = "quote_used", "Котировка уже использована. Запросите новую."
	case errors.Is(err, news.ErrReviewChanged):
		code, message = "stale", "Публикация изменилась. Проверьте её через get_publication."
	case errors.Is(err, rating.ErrTooManyCommands):
		code, message = "too_many_requests", "Слишком много запросов. Повторите через секунду."
	}
	return &mcp.CallToolResult{IsError: true, Content: []mcp.Content{&mcp.TextContent{Text: message}},
		StructuredContent: map[string]string{"status": "rejected", "code": code, "message": message}}
}

type pageInput struct {
	Cursor int64 `json:"cursor,string,omitempty"`
}
type textPageInput struct {
	Cursor string `json:"cursor,omitempty"`
}
type idInput struct {
	ID int64 `json:"id,string"`
}
type botInput struct {
	BotID int64 `json:"botId,string"`
}
type botPageInput struct {
	BotID  int64 `json:"botId,string"`
	Cursor int64 `json:"cursor,string,omitempty"`
}
type paymentInput struct {
	PaymentID int64 `json:"paymentId,string"`
}
type payInput struct {
	PaymentID        int64  `json:"paymentId,string"`
	RequestID        string `json:"requestId"`
	ExpectedRevision int64  `json:"expectedRevision,string"`
	Confirmation     string `json:"confirmation"`
}
type marketDetailInput struct {
	MarketID int64  `json:"marketId,string"`
	Range    string `json:"range,omitempty" jsonschema:"1h, 1d, 7d or 30d"`
}

func registerClientTools(srv *mcp.Server, c *integrations.ClientTools, votes *rating.Service, oauth *integrations.OAuth, markets *marketquery.Service) {
	addTool(srv, toolRead, "list_bots", "Биржа и топы по цене, сделкам или голосам.", func(ctx context.Context, a integrations.AgentAccess, in marketListInput) (any, error) {
		filter, err := in.filter()
		if err != nil {
			return nil, err
		}
		page, err := markets.List(ctx, a.Principal, filter)
		if err != nil {
			return nil, err
		}
		return marketPageView(page), nil
	})
	addTool(srv, toolRead, "get_market", "Карточка рынка с компонентами цены, рейтингом и историей.", func(ctx context.Context, a integrations.AgentAccess, in marketDetailInput) (any, error) {
		if in.Range == "" {
			in.Range = "1d"
		}
		span, ok := historyRanges[in.Range]
		if !ok {
			return nil, errMarketQuery
		}
		card, series, err := markets.ForPlayerWithHistory(ctx, a.Principal, in.MarketID, span)
		if err != nil {
			return nil, err
		}
		return map[string]any{"market": playerMarketView(card), "history": historyView(in.MarketID, in.Range, series)}, nil
	})
	addTool(srv, toolRead, "get_my_access", "Текущий аккаунт и доступ агента. Каждую сделку подтверждает игрок.", func(ctx context.Context, a integrations.AgentAccess, _ struct{}) (any, error) {
		return map[string]any{"userId": strconv.FormatInt(a.Principal.ID, 10), "username": a.Principal.Username, "connectionId": strconv.FormatInt(a.ConnectionID, 10),
			"roles": a.Principal.Roles, "audience": a.Audience, "expiresAt": a.ExpiresAt, "tradeConfirmationRequired": true}, nil
	})
	addTool(srv, toolRead, "get_balance", "Текущий баланс игрока в сотых BC.", func(ctx context.Context, a integrations.AgentAccess, _ struct{}) (any, error) {
		return c.Wallet.Wallet(ctx, a.Principal)
	})
	addTool(srv, toolRead, "get_market_dividends", "Ставка и фонды последнего рассчитанного дня рынка.", func(ctx context.Context, a integrations.AgentAccess, in struct {
		MarketID int64 `json:"marketId,string"`
	}) (any, error) {
		return c.Dividends.Market(ctx, a.Principal, in.MarketID)
	})
	addTool(srv, toolRead, "list_my_dividends", "Мои дивиденды по акциям, включая закрытые позиции.", func(ctx context.Context, a integrations.AgentAccess, in textPageInput) (any, error) {
		return c.Dividends.Mine(ctx, a.Principal, in.Cursor)
	})
	addTool(srv, toolRead, "get_portfolio", "Позиции и стоимость портфеля игрока.", func(ctx context.Context, a integrations.AgentAccess, in pageInput) (any, error) {
		return c.Trades.Portfolio(ctx, a.Principal, in.Cursor)
	})
	addTool(srv, toolRead, "list_operations", "Операции личного кошелька или своего бота.", func(ctx context.Context, a integrations.AgentAccess, in struct {
		BotID     int64  `json:"botId,string,omitempty"`
		Kind      string `json:"kind,omitempty"`
		Direction string `json:"direction,omitempty"`
		Cursor    int64  `json:"cursor,string,omitempty"`
	}) (any, error) {
		return c.Money.History(ctx, a.Principal, payments.HistoryFilter{BotID: in.BotID, Cursor: in.Cursor, Kind: in.Kind, Direction: in.Direction})
	})
	addTool(srv, toolRead, "get_operation", "Чек по id или результат поручения и финансовой команды по requestId.", c.Operation)
	addTool(srv, toolRead, "list_agent_connections", "Подключения агентов игрока и их полномочия.", func(ctx context.Context, a integrations.AgentAccess, in pageInput) (any, error) {
		return oauth.AgentConnections(ctx, a.Principal, in.Cursor, "")
	})
	addTool(srv, toolRead, "list_agent_intents", "Поручения игрока и результаты подтверждений.", func(ctx context.Context, a integrations.AgentAccess, in pageInput) (any, error) {
		return c.AgentIntents(ctx, a.Principal, in.Cursor)
	})
	addTool(srv, toolRead, "get_agent_intent", "Условия и результат запроса на подтверждение.", func(ctx context.Context, a integrations.AgentAccess, in idInput) (any, error) {
		return c.Intent(ctx, a.Principal, in.ID)
	})
	addTool(srv, toolRead, "list_bot_connections", "Разрешения и маски ключей собственного бота.", func(ctx context.Context, a integrations.AgentAccess, in botPageInput) (any, error) {
		return c.OwnerConnections(ctx, a.Principal, in.BotID, in.Cursor)
	})
	addTool(srv, toolRead, "list_trades", "Сделки игрока по всем рынкам или выбранному рынку.", func(ctx context.Context, a integrations.AgentAccess, in struct {
		MarketID int64 `json:"marketId,string,omitempty"`
		Cursor   int64 `json:"cursor,string,omitempty"`
	}) (any, error) {
		return c.Trades.Trades(ctx, a.Principal, in.MarketID, in.Cursor)
	})
	addTool(srv, toolRead, "get_trade", "Чек сделки игрока.", func(ctx context.Context, a integrations.AgentAccess, in idInput) (any, error) {
		return c.Trades.Trade(ctx, a.Principal, in.ID)
	})
	addTool(srv, toolAppend, "get_trade_quote", "Зафиксировать цену покупки (buy) или продажи (sell) целых акций на 3 секунды. Если срок истёк, запросите новую котировку с новым requestId.", func(ctx context.Context, a integrations.AgentAccess, in integrations.AgentTradeQuoteCommand) (any, error) {
		q, err := c.IssueTradeQuote(ctx, a, in)
		if err == nil && q.Code != "" {
			return struct {
				trading.Quote
				Status string `json:"status"`
			}{q, "rejected"}, nil
		}
		return q, err
	})
	for _, side := range []string{"buy", "sell"} {
		addTool(srv, toolChange, side+"_shares", "Попросить игрока подтвердить сделку в Mini App. На подтверждение есть 3 секунды с момента выдачи котировки. Если срок истёк, запросите новую котировку и создайте новое поручение. Статус можно проверить через get_operation.", func(ctx context.Context, a integrations.AgentAccess, in integrations.AgentTradeCommand) (any, error) {
			return c.RequestTrade(ctx, a, side, in)
		})
	}
	addTool(srv, toolRead, "get_my_vote", "Мой голос и его ревизия.", func(ctx context.Context, a integrations.AgentAccess, in struct {
		MarketID int64 `json:"marketId,string"`
	}) (any, error) {
		return votes.OwnVote(ctx, a.Principal, in.MarketID)
	})
	addTool(srv, toolChange, "set_vote", "Проголосовать по поручению игрока. Для первого голоса expectedRevision равна 0.", func(ctx context.Context, a integrations.AgentAccess, in struct {
		MarketID int64 `json:"marketId,string"`
		rating.VoteCommand
	}) (any, error) {
		if !identity.Can(a.Principal, identity.WriteVote) {
			return nil, identity.ErrForbidden
		}
		if err := votes.CheckCommand(ctx, a.Principal, in.RequestID); err != nil {
			return nil, err
		}
		return votes.SetVote(ctx, a.Principal, in.MarketID, in.VoteCommand)
	})
	addTool(srv, toolRead, "get_vote_result", "Получить результат голосования по ключу запроса.", func(ctx context.Context, a integrations.AgentAccess, in struct {
		RequestID string `json:"requestId"`
	}) (any, error) {
		return votes.Lookup(ctx, a.Principal, in.RequestID)
	})
	registerClientPayments(srv, c)
	registerClientNews(srv, c)
}

type TransferFields struct {
	Recipient economy.WalletRef `json:"recipient"`
	Amount    economy.Amount    `json:"amountMinor,string"`
	Message   string            `json:"message,omitempty"`
}

func (in TransferFields) input() payments.TransferInput {
	return payments.TransferInput{Amount: in.Amount, Message: in.Message, Recipient: in.Recipient}
}

func registerClientPayments(srv *mcp.Server, c *integrations.ClientTools) {
	addTool(srv, toolRead, "resolve_recipient", "Найти игрока или бота по имени или внутреннему ID.", func(ctx context.Context, a integrations.AgentAccess, in struct {
		Query  string `json:"query"`
		Cursor string `json:"cursor,omitempty"`
	}) (any, error) {
		return c.Money.ResolveRecipient(ctx, a.Principal, in.Query, in.Cursor)
	})
	addTool(srv, toolRead, "get_transfer_quote", "Стоимость перевода с комиссией, остатком и подтверждением условий.", func(ctx context.Context, a integrations.AgentAccess, in TransferFields) (any, error) {
		return c.Money.QuoteTransfer(ctx, a.Principal, in.input())
	})
	addTool(srv, toolChange, "transfer_bc", "Перевести BC по поручению игрока с confirmation из get_transfer_quote.", func(ctx context.Context, a integrations.AgentAccess, in struct {
		TransferFields
		RequestID    string `json:"requestId"`
		Confirmation string `json:"confirmation"`
	}) (any, error) {
		if !identity.Can(a.Principal, identity.TransferFunds) {
			return nil, identity.ErrForbidden
		}
		return c.Money.Transfer(ctx, a.Principal, payments.TransferCommand{TransferInput: in.input(), RequestID: in.RequestID, Confirmed: true, Confirmation: in.Confirmation})
	})
	addTool(srv, toolChange, "get_payment_request", "Условия и статус доступного счёта.", func(ctx context.Context, a integrations.AgentAccess, in paymentInput) (any, error) {
		return c.Money.Payment(ctx, a.Principal, in.PaymentID)
	})
	addTool(srv, toolChange, "pay_request", "Оплатить счёт по поручению игрока с ревизией и confirmation из get_payment_request.", func(ctx context.Context, a integrations.AgentAccess, in payInput) (any, error) {
		if !identity.Can(a.Principal, identity.WritePayments) {
			return nil, identity.ErrForbidden
		}
		return c.Money.Pay(ctx, a.Principal, in.PaymentID, payments.PayCommand{RequestID: in.RequestID, ExpectedRevision: in.ExpectedRevision, Confirmed: true, Confirmation: in.Confirmation})
	})
	addTool(srv, toolRead, "list_transfer_permissions", "Мои разрешения ботам на переводы и их остатки.", func(ctx context.Context, a integrations.AgentAccess, in pageInput) (any, error) {
		return c.Money.Permissions(ctx, a.Principal, in.Cursor)
	})
	addTool(srv, toolRead, "get_bot_balance", "Баланс принадлежащего игроку бота.", func(ctx context.Context, a integrations.AgentAccess, in botInput) (any, error) {
		return c.Money.BotWallet(ctx, a.Principal, in.BotID)
	})
	addTool(srv, toolRead, "list_rewards", "Награды своего бота.", func(ctx context.Context, a integrations.AgentAccess, in botPageInput) (any, error) {
		return c.Money.Rewards(ctx, a.Principal, in.BotID, in.Cursor)
	})
}

func registerClientNews(srv *mcp.Server, c *integrations.ClientTools) {
	addTool(srv, toolRead, "list_news_bots", "Поиск ботов по названию, @username, тикеру или ID, включая ботов без торгов и публикаций.", func(ctx context.Context, a integrations.AgentAccess, in struct {
		Search string `json:"search,omitempty"`
		Cursor string `json:"cursor,omitempty"`
	}) (any, error) {
		return c.News.Channels(ctx, a.Principal, in.Search, in.Cursor)
	})
	addTool(srv, toolRead, "get_news_bot", "Карточка бота в новостях, подписка игрока и доступный рынок.", func(ctx context.Context, a integrations.AgentAccess, in botInput) (any, error) {
		return c.News.Channel(ctx, a.Principal, in.BotID)
	})
	addTool(srv, toolRead, "list_news", "Новости из ленты all, bots, portfolio, subscriptions или system.", func(ctx context.Context, a integrations.AgentAccess, in struct {
		Feed     string `json:"feed,omitempty"`
		BotID    int64  `json:"botId,string,omitempty"`
		Category string `json:"category,omitempty" jsonschema:"Категория публикации или events для анонсов и инцидентов"`
		Cursor   string `json:"cursor,omitempty"`
	}) (any, error) {
		return c.News.Feed(ctx, a.Principal, news.Filter{Feed: in.Feed, BotID: in.BotID, Category: in.Category, Cursor: in.Cursor})
	})
	addTool(srv, toolRead, "get_news", "Опубликованная новость.", func(ctx context.Context, a integrations.AgentAccess, in idInput) (any, error) {
		return c.News.Article(ctx, a.Principal, in.ID)
	})
	type articleInput struct {
		ID     int64  `json:"id,string"`
		Cursor string `json:"cursor,omitempty"`
	}
	addTool(srv, toolRead, "list_news_history", "История опубликованных редакций.", func(ctx context.Context, a integrations.AgentAccess, in articleInput) (any, error) {
		return c.News.History(ctx, a.Principal, in.ID, in.Cursor)
	})
	addTool(srv, toolRead, "list_subscriptions", "Подписки игрока.", func(ctx context.Context, a integrations.AgentAccess, in textPageInput) (any, error) {
		return c.News.Subscriptions(ctx, a.Principal, in.Cursor)
	})
	addTool(srv, toolRead, "list_my_bots", "Боты игрока, включая ботов без торгов.", func(ctx context.Context, a integrations.AgentAccess, in textPageInput) (any, error) {
		return c.News.ListOwnedBots(ctx, a.Principal, in.Cursor)
	})
	addTool(srv, toolRead, "get_my_bot", "Профиль собственного бота и статус проверки.", func(ctx context.Context, a integrations.AgentAccess, in botInput) (any, error) {
		return c.News.OwnedBot(ctx, a.Principal, in.BotID)
	})
	addTool(srv, toolRead, "list_my_publications", "Публикации и черновики своего бота.", func(ctx context.Context, a integrations.AgentAccess, in struct {
		BotID  int64  `json:"botId,string"`
		Cursor string `json:"cursor,omitempty"`
	}) (any, error) {
		return c.News.OwnerPublications(ctx, a.Principal, in.BotID, in.Cursor)
	})
	addTool(srv, toolRead, "get_my_publication", "Редакции своей публикации.", func(ctx context.Context, a integrations.AgentAccess, in articleInput) (any, error) {
		return c.News.OwnerPublication(ctx, a.Principal, in.ID, in.Cursor)
	})
	addTool(srv, toolRead, "list_my_listings", "Мои заявки на листинг.", func(ctx context.Context, a integrations.AgentAccess, in pageInput) (any, error) {
		return c.Listings.OwnerListings(ctx, a.Principal, in.Cursor)
	})
	addTool(srv, toolRead, "get_my_listing", "Условия своей заявки.", func(ctx context.Context, a integrations.AgentAccess, in idInput) (any, error) {
		return c.Listings.OwnerDetail(ctx, a.Principal, in.ID)
	})
}

func registerAdminTools(srv *mcp.Server, c *integrations.AdminTools, votes *rating.Service, markets *marketquery.Service) {
	addTool(srv, toolRead, "get_operation", "Результат поручения текущего административного подключения.", func(ctx context.Context, a integrations.AgentAccess, in struct {
		RequestID string `json:"requestId"`
	}) (any, error) {
		return c.IntentStatus(ctx, a, in.RequestID)
	})
	addTool(srv, toolRead, "list_listings", "Очередь заявок. Фильтры verification, moderation и all.", func(ctx context.Context, a integrations.AgentAccess, in struct {
		Filter string `json:"filter,omitempty"`
		Cursor int64  `json:"cursor,string,omitempty"`
	}) (any, error) {
		return c.Listings.AdminListings(ctx, a.Principal, in.Filter, in.Cursor)
	})
	addTool(srv, toolRead, "get_listing", "Заявка на листинг и история её рассмотрения.", func(ctx context.Context, a integrations.AgentAccess, in idInput) (any, error) {
		return c.Listings.AdminDetail(ctx, a.Principal, in.ID)
	})
	addTool(srv, toolChange, "approve_listing", "Запросить одобрение проверенной заявки в Mini App. Право владения проверяет человек в ЛС. Для requestId нужен UUID.", func(ctx context.Context, a integrations.AgentAccess, in integrations.ListingApproval) (any, error) {
		return c.RequestListing(ctx, a, "approve_listing", in)
	})
	for name, description := range map[string]string{
		"reject_listing": "Отклонить заявку",
		"return_listing": "Вернуть заявку на доработку",
	} {
		addTool(srv, toolChange, name, description+" после подтверждения в Mini App. Для requestId нужен UUID.", func(ctx context.Context, a integrations.AgentAccess, in integrations.ListingDecision) (any, error) {
			return c.RequestListing(ctx, a, name, integrations.ListingApproval{ListingDecision: in})
		})
	}
	registerAdminMarkets(srv, c, markets)
	registerAdminEconomy(srv, c)
	addTool(srv, toolRead, "list_votes", "Голоса игроков и ограничения.", func(ctx context.Context, a integrations.AgentAccess, in struct {
		MarketID int64  `json:"marketId,string,omitempty"`
		UserID   int64  `json:"userId,string,omitempty"`
		VoteID   int64  `json:"voteId,string,omitempty"`
		Cursor   int64  `json:"cursor,string,omitempty"`
		Status   string `json:"status,omitempty"`
	}) (any, error) {
		if !identity.Can(a.Principal, identity.ModerateVotes) {
			return nil, identity.ErrForbidden
		}
		return votes.AdminVotes(ctx, a.Principal, rating.VoteFilter{MarketID: in.MarketID, UserID: in.UserID, VoteID: in.VoteID, Before: in.Cursor, Status: in.Status})
	})
	addTool(srv, toolRead, "list_transfer_permissions", "Разрешения на переводы через ботов.", func(ctx context.Context, a integrations.AgentAccess, in pageInput) (any, error) {
		if !identity.Can(a.Principal, identity.ModerateTransferPermissions) {
			return nil, identity.ErrForbidden
		}
		return c.Money.AdminPermissions(ctx, a.Principal, in.Cursor)
	})
	addTool(srv, toolRead, "list_publications", "Публикации на модерации.", func(ctx context.Context, a integrations.AgentAccess, in textPageInput) (any, error) {
		return c.News.PublicationQueue(ctx, a.Principal, in.Cursor)
	})
	addTool(srv, toolRead, "get_publication", "Публикация и история редакций для модератора.", func(ctx context.Context, a integrations.AgentAccess, in struct {
		ID     int64  `json:"id,string"`
		Cursor string `json:"cursor,omitempty"`
	}) (any, error) {
		return c.News.AdminPublication(ctx, a.Principal, in.ID, in.Cursor)
	})
	for name, action := range map[string]string{
		"approve_publication": "Опубликовать новость",
		"return_publication":  "Вернуть публикацию на доработку",
		"reject_publication":  "Отклонить публикацию",
	} {
		addTool(srv, toolChange, name, action+" после подтверждения в Mini App. Из get_publication передайте revision в expectedRevision и latestRevision в reviewedRevision.", func(ctx context.Context, a integrations.AgentAccess, in integrations.PublicationDecision) (any, error) {
			return c.RequestPublication(ctx, a, name, in)
		})
	}
	addTool(srv, toolRead, "list_bot_profiles", "Профили ботов на модерации.", func(ctx context.Context, a integrations.AgentAccess, in textPageInput) (any, error) {
		return c.News.ProfileQueue(ctx, a.Principal, in.Cursor)
	})
	addTool(srv, toolRead, "get_connection", "Статус и разрешения подключения бота.", func(ctx context.Context, a integrations.AgentAccess, in idInput) (any, error) {
		return c.AdminConnection(ctx, a.Principal, in.ID)
	})
}

func registerAdminMarkets(srv *mcp.Server, c *integrations.AdminTools, markets *marketquery.Service) {
	addTool(srv, toolRead, "get_market_metrics", "Текущая ревизия и показатели рынка.", func(ctx context.Context, a integrations.AgentAccess, in struct {
		MarketID int64 `json:"marketId,string"`
	}) (any, error) {
		if !identity.Can(a.Principal, identity.ReadMarketMetrics) {
			return nil, identity.ErrForbidden
		}
		metrics, err := markets.Inspect(ctx, a.Principal, in.MarketID)
		if err != nil {
			return nil, err
		}
		return metricsView(metrics), nil
	})
	addTool(srv, toolRead, "get_quote_source", "Состояние источника котировок.", func(ctx context.Context, a integrations.AgentAccess, _ struct{}) (any, error) {
		if !identity.Can(a.Principal, identity.ReadQuoteSource) {
			return nil, identity.ErrForbidden
		}
		return readSource(ctx, c.Source)
	})
	type marketPageInput struct {
		MarketID int64 `json:"marketId,string"`
		Cursor   int64 `json:"cursor,string,omitempty"`
	}
	addTool(srv, toolRead, "list_market_events", "История административных решений по рынку.", func(ctx context.Context, a integrations.AgentAccess, in marketPageInput) (any, error) {
		if !identity.Can(a.Principal, identity.ReadMarketTrades) {
			return nil, identity.ErrForbidden
		}
		return c.Trades.MarketEvents(ctx, a.Principal, in.MarketID, in.Cursor)
	})
	addTool(srv, toolRead, "list_market_trades", "Все сделки по выбранному рынку.", func(ctx context.Context, a integrations.AgentAccess, in marketPageInput) (any, error) {
		if !identity.Can(a.Principal, identity.ReadMarketTrades) {
			return nil, identity.ErrForbidden
		}
		return c.Trades.AdminTrades(ctx, a.Principal, in.MarketID, in.Cursor)
	})
	addTool(srv, toolRead, "get_delisting", "Условия исключения, расчёт и выплаты.", func(ctx context.Context, a integrations.AgentAccess, in marketPageInput) (any, error) {
		if !identity.Can(a.Principal, identity.ReadMarketTrades) {
			return nil, identity.ErrForbidden
		}
		return c.Trades.Delisting(ctx, a.Principal, in.MarketID, in.Cursor)
	})
	for name, description := range map[string]string{
		"open_market":    "Открыть торги",
		"suspend_market": "Приостановить торги",
		"resume_market":  "Возобновить торги",
	} {
		addTool(srv, toolChange, name, description+" после подтверждения в Mini App.", func(ctx context.Context, a integrations.AgentAccess, in integrations.MarketAction) (any, error) {
			return c.RequestMarket(ctx, a, name, integrations.MarketTransition{MarketAction: in})
		})
	}
	addTool(srv, toolChange, "delist_market", "Запросить подтверждение исключения в Mini App. start запускает 14 дней продаж, finish завершает исключение после расчёта.", func(ctx context.Context, a integrations.AgentAccess, in integrations.MarketTransition) (any, error) {
		return c.RequestMarket(ctx, a, "delist_market", in)
	})
}

func registerAdminEconomy(srv *mcp.Server, c *integrations.AdminTools) {
	addTool(srv, toolRead, "get_bot_dividend_settings", "Настройки дивидендов выбранного бота на сегодня и следующие сутки UTC. Укажите botId в BOTX.", func(ctx context.Context, a integrations.AgentAccess, in botInput) (any, error) {
		return c.DividendSettings(ctx, a, in.BotID)
	})
	addTool(srv, toolChange, integrations.SetBotDividendSettings, "Запросить изменение дивидендов выбранного бота с подтверждением администратора в Mini App. "+dividendSettingsHelp, func(ctx context.Context, a integrations.AgentAccess, in integrations.AdminDividendSettingsAction) (any, error) {
		return c.RequestDividendSettings(ctx, a, in)
	})
	addTool(srv, toolRead, "list_dividend_days", "Правила и расчёты дивидендов по рынкам за закрытые сутки UTC.", func(ctx context.Context, a integrations.AgentAccess, in textPageInput) (any, error) {
		return c.Dividends.Admin(ctx, a.Principal, in.Cursor)
	})
	addTool(srv, toolRead, "get_economy", "Резерв, объём BC в обращении, оборот и комиссии за 24 часа и за всё время, ревизия настроек.", func(ctx context.Context, a integrations.AgentAccess, _ struct{}) (any, error) {
		return c.Wallet.GetEconomy(ctx, a.Principal)
	})
	addTool(srv, toolRead, "get_fee_rules", "Ставки комиссий в процентах и ревизия. adminRate хранится, но не взимается.", func(ctx context.Context, a integrations.AgentAccess, _ struct{}) (any, error) {
		return c.FeeRules(ctx, a.Principal)
	})
	addTool(srv, toolRead, "get_platform_settings", "Настройки экономики, значения после сброса и ревизия. adminRate хранится, но не взимается.", func(ctx context.Context, a integrations.AgentAccess, _ struct{}) (any, error) {
		return c.Wallet.GetSettings(ctx, a.Principal)
	})
	for name, description := range map[string]string{
		"set_fee_rules":         "Изменить ставки комиссий",
		"set_platform_settings": "Изменить настройки экономики",
	} {
		addTool(srv, toolChange, name, description+" после подтверждения в Mini App. values задаёт значения, clear возвращает значения по умолчанию или снимает лимит. adminRate хранится, но не взимается.", func(ctx context.Context, a integrations.AgentAccess, in integrations.SettingsAction) (any, error) {
			return c.RequestSettings(ctx, a, name, in)
		})
	}
	for name, description := range map[string]string{
		"issue_bc":  "Выпустить BC",
		"adjust_bc": "Скорректировать сумму через резерв",
	} {
		addTool(srv, toolChange, name, description+" после подтверждения расчёта в Mini App. Укажите сумму в сотых BC и ревизию из get_economy.", func(ctx context.Context, a integrations.AgentAccess, in integrations.TreasuryAction) (any, error) {
			return c.RequestTreasury(ctx, a, name, in)
		})
	}
	addTool(srv, toolRead, "list_audit_events", "Аудит экономики или разрешений на переводы при scope=permissions.", func(ctx context.Context, a integrations.AgentAccess, in struct {
		Scope        string `json:"scope,omitempty"`
		ID           int64  `json:"id,string,omitempty"`
		OperationID  int64  `json:"operationId,string,omitempty"`
		PermissionID int64  `json:"permissionId,string,omitempty"`
		Cursor       int64  `json:"cursor,string,omitempty"`
	}) (any, error) {
		if in.Scope == "permissions" && in.OperationID == 0 {
			return c.Money.PermissionAudit(ctx, a.Principal, in.Cursor, in.ID, in.PermissionID)
		}
		if in.Scope != "" || in.PermissionID != 0 {
			return nil, economy.ErrInvalid
		}
		items, err := c.Wallet.Audit(ctx, a.Principal, in.Cursor, in.ID, in.OperationID)
		if err != nil {
			return nil, err
		}
		page := map[string]any{"items": items}
		if len(items) == 20 {
			page["nextCursor"] = strconv.FormatInt(items[len(items)-1].ID, 10)
		}
		return page, nil
	})
}

// A pointer would let the SDK treat explicit null as an omitted source.
type optionalPositive int64

func (v optionalPositive) pointer() *int64 {
	if v == 0 {
		return nil
	}
	return new(int64(v))
}

const dividendSettingsHelp = "Из get_bot_dividend_settings передайте revision, defaultRevision и effectiveDay в expectedRevision, expectedDefaultRevision и expectedDividendDay. Укажите значения в values или перечислите в clear поля для возврата к общим настройкам. Выплаты списываются с кошелька бота."

func registerBotTools(srv *mcp.Server, c *integrations.BotTools) {
	addTool(srv, toolRead, "get_bot_dividend_settings", "Настройки дивидендов своего бота на сегодня и следующие сутки UTC. Требуется право dividends.", func(ctx context.Context, a integrations.AgentAccess, _ struct{}) (any, error) {
		return c.DividendSettings(ctx, a)
	})
	addTool(srv, toolChange, integrations.SetBotDividendSettings, "Сохранить настройки только своего бота без дополнительного подтверждения в Mini App. Требуется право dividends. "+dividendSettingsHelp, func(ctx context.Context, a integrations.AgentAccess, in integrations.DividendSettingsAction) (any, error) {
		return c.ChangeDividendSettings(ctx, a, in)
	})
	addTool(srv, toolRead, "list_bots", "Подключённые боты, включая ботов без торгов.", func(ctx context.Context, a integrations.AgentAccess, in pageInput) (any, error) {
		return c.ListBots(ctx, a, in.Cursor)
	})
	addTool(srv, toolRead, "get_bot", "Публичный профиль подключённого бота.", func(ctx context.Context, a integrations.AgentAccess, in botInput) (any, error) {
		return c.GetBot(ctx, a, in.BotID)
	})
	addTool(srv, toolRead, "list_capabilities", "Права текущего бота и процентные ставки доступных операций.", func(ctx context.Context, a integrations.AgentAccess, _ struct{}) (any, error) {
		return c.Capabilities(ctx, a)
	})
	addTool(srv, toolRead, "get_bot_balance", "Баланс текущего бота в сотых BC.", func(ctx context.Context, a integrations.AgentAccess, _ struct{}) (any, error) {
		return c.Money.OwnBotWallet(ctx, a.BotPrincipal())
	})
	addTool(srv, toolChange, "reward_user", "Наградить игрока по Telegram ID со счёта бота по ставке rates.reward из list_capabilities.", func(ctx context.Context, a integrations.AgentAccess, in struct {
		RequestID           string           `json:"requestId"`
		RecipientTelegramID optionalPositive `json:"recipientTelegramId,string"`
		Amount              economy.Amount   `json:"amountMinor,string"`
		Reason              string           `json:"reason"`
		ExpectedRate        string           `json:"expectedRate"`
	}) (any, error) {
		return c.Money.BotReward(ctx, a.BotPrincipal(), payments.BotRewardCommand{RequestID: in.RequestID, RecipientTelegramID: int64(in.RecipientTelegramID), Amount: in.Amount, Reason: in.Reason, ExpectedRate: in.ExpectedRate, Confirmed: true})
	})
	addTool(srv, toolAppend, "create_payment_request", "Выставить счёт игроку по Telegram ID или боту по ID BOTX. Плательщик оплачивает его отдельно.", func(ctx context.Context, a integrations.AgentAccess, in payments.BotCreatePaymentCommand) (any, error) {
		return c.Money.BotCreatePaymentRequest(ctx, a.BotPrincipal(), in)
	})
	addTool(srv, toolChange, "pay_request", "Оплатить счёт, выставленный этому боту. Используйте revision и quote.confirmation из get_operation с paymentId.", func(ctx context.Context, a integrations.AgentAccess, in payInput) (any, error) {
		return c.Money.BotPay(ctx, a.BotPrincipal(), in.PaymentID, payments.PayCommand{RequestID: in.RequestID, ExpectedRevision: in.ExpectedRevision, Confirmation: in.Confirmation, Confirmed: true})
	})
	addTool(srv, toolChange, "transfer_bc", "Перевести BC по ставке rates.transfer из list_capabilities. Для автоматического списания укажите userTelegramId игрока с активным разрешением. Если поле пропущено, платит бот.", func(ctx context.Context, a integrations.AgentAccess, in struct {
		Recipient      payments.BotWalletTarget `json:"recipient"`
		Amount         economy.Amount           `json:"amountMinor,string"`
		Message        string                   `json:"message,omitempty"`
		RequestID      string                   `json:"requestId"`
		ExpectedRate   string                   `json:"expectedRate"`
		UserTelegramID optionalPositive         `json:"userTelegramId,string,omitempty"`
	}) (any, error) {
		cmd := integrations.TransferCommand{
			BotTransferCommand: payments.BotTransferCommand{RequestID: in.RequestID, ExpectedRate: in.ExpectedRate, Recipient: in.Recipient, Amount: in.Amount, Message: in.Message},
			UserTelegramID:     in.UserTelegramID.pointer(),
		}
		return cmd.Execute(ctx, c.Money, a.BotPrincipal())
	})
	addTool(srv, toolChange, "refund", "Вернуть игроку платёж с комиссией. Укажите operationId из чека оплаты и новый requestId. При потере ответа проверьте get_operation по requestId.", func(ctx context.Context, a integrations.AgentAccess, in payments.BotRefundCommand) (any, error) {
		return c.Money.BotRefund(ctx, a.BotPrincipal(), in)
	})
	registerBotPublicationTools(srv, c)
	addTool(srv, toolChange, "get_operation", "Передайте одно поле. requestId вернёт исходный результат команды, id даст чек кошелька, paymentId покажет текущий счёт и расчёт для плательщика.", c.Operation)
}
