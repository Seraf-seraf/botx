// Package listing manages BOTX bot registration, listing applications and their command history.
package listing

import (
	"encoding/json"
	"errors"
	"time"
)

// Service errors distinguish access, request format and retry conflicts from storage failures.
var (
	ErrForbidden = errors.New("listing permission denied")
	ErrNotFound  = errors.New("listing resource not found")
	ErrInvalid   = errors.New("invalid listing request format")
	ErrConflict  = errors.New("listing idempotency conflict")
	ErrStale     = errors.New("stale listing revision")
)

// Draft contains only editable applicant input. It may be incomplete until submission.
type Draft struct {
	Username            string `json:"username"`
	Name                string `json:"name"`
	Description         string `json:"description"`
	Category            string `json:"category"`
	Links               string `json:"links"`
	Contact             string `json:"contact,omitempty"`
	VerificationComment string `json:"verificationComment,omitempty"`
}

// Verification is the applicant-visible state of the manual ownership check.
type Verification struct {
	Username    string     `json:"username,omitempty"`
	Status      string     `json:"status"`
	RequestedAt *time.Time `json:"requestedAt,omitempty"`
	CheckedAt   *time.Time `json:"checkedAt,omitempty"`
	Reason      string     `json:"reason,omitempty"`
}

// VerificationDecision contains only the moderator's manual result for a pending request.
type VerificationDecision struct {
	Decision      string `json:"decision"`
	TelegramBotID string `json:"telegramBotId,omitempty"`
	Username      string `json:"username,omitempty"`
	Reason        string `json:"reason"`
}

// Moderation contains the applicant-visible explanation for the latest moderation decision.
type Moderation struct {
	Reason string `json:"reason,omitempty"`
}

// Application is an owner-scoped snapshot. Detail reads additionally include the visible events.
type Application struct {
	ID            int64        `json:"id,string"`
	OwnerID       int64        `json:"ownerId,string"`
	Revision      int64        `json:"revision,string"`
	BotID         *int64       `json:"botId,string,omitempty"`
	TelegramBotID *int64       `json:"telegramBotId,string,omitempty"`
	Draft         Draft        `json:"draft"`
	Status        string       `json:"status"`
	Verification  Verification `json:"verification"`
	Moderation    Moderation   `json:"moderation"`
	Market        *Market      `json:"market,omitempty"`
	CreatedAt     time.Time    `json:"createdAt"`
	UpdatedAt     time.Time    `json:"updatedAt"`
	Events        []Event      `json:"events,omitempty"`
}

// Event describes a listing transition. Staff-only fields are omitted from owner reads.
type Event struct {
	ActorID              int64           `json:"actorId,string,omitempty"`
	ActorRoles           []string        `json:"actorRoles,omitempty"`
	Parameters           json.RawMessage `json:"parameters,omitempty"`
	ID                   int64           `json:"id,string"`
	Revision             int64           `json:"revision,string"`
	RequestID            string          `json:"requestId,omitempty"`
	Kind                 string          `json:"kind"`
	Outcome              string          `json:"outcome"`
	PreviousStatus       string          `json:"previousStatus,omitempty"`
	Status               string          `json:"status"`
	PreviousVerification string          `json:"previousVerification,omitempty"`
	Verification         string          `json:"verification"`
	Reason               string          `json:"reason,omitempty"`
	CreatedAt            time.Time       `json:"createdAt"`
}

// Result is a durable command receipt. Application is the snapshot at execution time.
type Result struct {
	RequestID   string       `json:"requestId"`
	Status      string       `json:"status"`
	Code        string       `json:"code"`
	Application *Application `json:"application,omitempty"`
}

// Page contains applications in descending ID order and a cursor when more results exist.
type Page struct {
	Items      []Application `json:"items"`
	NextCursor int64         `json:"nextCursor,string,omitempty"`
}
