// Package listing manages bot applications and their immutable command history.
package listing

import (
	"errors"
	"time"
)

var (
	ErrInvalid  = errors.New("invalid listing request")
	ErrConflict = errors.New("listing idempotency conflict")
	ErrMissing  = errors.New("listing resource not found")
)

// Command identifies a change to an existing application.
type Command struct {
	RequestID        string `json:"requestId"`
	ExpectedRevision int64  `json:"expectedRevision,string"`
}

// Draft contains only information provided by the owner.
type Draft struct {
	Username            string `json:"username"`
	Name                string `json:"name"`
	Description         string `json:"description"`
	Category            string `json:"category"`
	Links               string `json:"links"`
	Contact             string `json:"contact,omitempty"`
	VerificationComment string `json:"verificationComment,omitempty"`
}

// Verification tracks control of the bot separately from moderation.
type Verification struct {
	Status      string     `json:"status"`
	RequestedAt *time.Time `json:"requestedAt,omitempty"`
	DecidedAt   *time.Time `json:"decidedAt,omitempty"`
	Reason      string     `json:"reason,omitempty"`
}

// Moderation holds the current reason for revision or rejection.
type Moderation struct {
	Reason string `json:"reason,omitempty"`
}

// Application is a saved revision. Only a detail read includes history.
type Application struct {
	Trading       *TradingState `json:"trading,omitempty"`
	Moderation    Moderation    `json:"moderation"`
	Market        *Market       `json:"market,omitempty"`
	BotID         int64         `json:"botId,string,omitempty"`
	TelegramBotID int64         `json:"telegramBotId,string,omitempty"`
	ID            int64         `json:"id,string"`
	OwnerID       int64         `json:"ownerId,string"`
	Revision      int64         `json:"revision,string"`
	Status        string        `json:"status"`
	Draft         Draft         `json:"draft"`
	Verification  Verification  `json:"verification"`
	UpdatedAt     time.Time     `json:"updatedAt"`
	Events        []Event       `json:"events,omitempty"`
}

// EventParameters records the identity or market confirmed by a moderator.
type EventParameters struct {
	Market        *Market `json:"market,omitempty"`
	BotID         int64   `json:"botId,string,omitempty"`
	TelegramBotID int64   `json:"telegramBotId,string,omitempty"`
	Username      string  `json:"username,omitempty"`
}

// Event is one transition in the application's ordered history.
type Event struct {
	ActorID              int64            `json:"actorId,string,omitempty"`
	Roles                []string         `json:"roles,omitempty"`
	RequestID            string           `json:"requestId,omitempty"`
	Reason               string           `json:"reason,omitempty"`
	Parameters           *EventParameters `json:"parameters,omitempty"`
	ID                   int64            `json:"id,string"`
	Revision             int64            `json:"revision,string"`
	Kind                 string           `json:"kind"`
	PreviousStatus       string           `json:"previousStatus,omitempty"`
	Status               string           `json:"status"`
	PreviousVerification string           `json:"previousVerification,omitempty"`
	Verification         string           `json:"verification"`
	CreatedAt            time.Time        `json:"createdAt"`
}

// Page is ordered by descending application ID.
type Page struct {
	Items      []Application `json:"items"`
	NextCursor int64         `json:"nextCursor,string,omitempty"`
}

// Result is the permanent outcome of an authenticated command.
type Result struct {
	RequestID   string       `json:"requestId"`
	Status      string       `json:"status"`
	Code        string       `json:"code"`
	Application *Application `json:"application,omitempty"`
}
