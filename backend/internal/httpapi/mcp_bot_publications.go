package httpapi

import (
	"context"
	"encoding/json"

	"github.com/Seraf-seraf/botx/backend/internal/integrations"
	"github.com/Seraf-seraf/botx/backend/internal/news"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

type publicationIDInput struct {
	PublicationID int64 `json:"publicationId,string"`
}

type publicationUpdateInput struct {
	PublicationID    int64        `json:"publicationId,string"`
	RequestID        string       `json:"requestId"`
	ExpectedRevision int64        `json:"expectedRevision,string"`
	Content          news.Content `json:"content"`
}

type publicationSubmitInput struct {
	PublicationID    int64  `json:"publicationId,string"`
	RequestID        string `json:"requestId"`
	ExpectedRevision int64  `json:"expectedRevision,string"`
}

type publicationRequestInput struct {
	RequestID string `json:"requestId"`
}

func registerBotPublicationTools(srv *mcp.Server, c *integrations.BotTools) {
	addTool(srv, toolAppend, "create_publication", "Сохранить черновик новости для этого бота. Для публикации отправьте его на модерацию отдельной командой.", func(ctx context.Context, a integrations.AgentAccess, in news.BotCreateCommand) (any, error) {
		if !botPublicationBodyWithinLimit(in) {
			return nil, news.ErrInvalid
		}
		return c.News.BotCreate(ctx, c.BotPrincipalForAgent(a), in)
	})
	addTool(srv, toolRead, "list_publications", "Список публикаций этого бота, включая черновики владельца. Для следующей страницы передайте nextCursor как cursor.", func(ctx context.Context, a integrations.AgentAccess, in textPageInput) (any, error) {
		return c.News.BotList(ctx, c.BotPrincipalForAgent(a), in.Cursor)
	})
	addTool(srv, toolRead, "get_publication", "Текущий текст, версия и решение модерации по ID публикации.", func(ctx context.Context, a integrations.AgentAccess, in publicationIDInput) (any, error) {
		return c.News.BotGet(ctx, c.BotPrincipalForAgent(a), in.PublicationID)
	})
	addTool(srv, toolChange, "update_publication", "Сохранить новую редакцию. Передайте актуальную expectedRevision из get_publication.", func(ctx context.Context, a integrations.AgentAccess, in publicationUpdateInput) (any, error) {
		command := news.BotUpdateCommand{RequestID: in.RequestID, ExpectedRevision: in.ExpectedRevision, Content: in.Content}
		if !botPublicationBodyWithinLimit(command) {
			return nil, news.ErrInvalid
		}
		return c.News.BotUpdate(ctx, c.BotPrincipalForAgent(a), in.PublicationID, command)
	})
	addTool(srv, toolChange, "submit_publication", "Отправить текущую редакцию на проверку. Публикация появится в ленте после одобрения.", func(ctx context.Context, a integrations.AgentAccess, in publicationSubmitInput) (any, error) {
		command := news.BotCommand{RequestID: in.RequestID, ExpectedRevision: in.ExpectedRevision}
		if !botPublicationBodyWithinLimit(command) {
			return nil, news.ErrInvalid
		}
		return c.News.BotSubmit(ctx, c.BotPrincipalForAgent(a), in.PublicationID, command)
	})
	addTool(srv, toolRead, "get_publication_request", "Найти сохранённый результат операции по requestId после потери ответа.", func(ctx context.Context, a integrations.AgentAccess, in publicationRequestInput) (any, error) {
		return c.News.BotRequest(ctx, c.BotPrincipalForAgent(a), in.RequestID)
	})
}

func botPublicationBodyWithinLimit(value any) bool {
	body, err := json.Marshal(value)
	return err == nil && len(body) <= maxNewsBodyBytes
}
