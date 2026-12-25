package listing

import (
	"errors"
	"strings"
	"testing"

	"github.com/Seraf-seraf/botx/backend/internal/identity"
)

func TestRequestKey(t *testing.T) {
	const lower = "acbd1234-4567-4000-a789-123456789abc"
	if got, err := canonicalKey(strings.ToUpper(lower)); err != nil || got != lower {
		t.Fatalf("UUID = %q, %v", got, err)
	}
	for _, invalid := range []string{"", "draft-1", " " + lower, lower + "0", strings.ReplaceAll(lower, "-", ""), lower[:35] + "x"} {
		if _, err := canonicalKey(invalid); !errors.Is(err, ErrInvalid) {
			t.Errorf("accepted UUID %q", invalid)
		}
	}
}

func TestDraftText(t *testing.T) {
	if got := canonicalUsername("  @Study_HELPER_bot  "); got != "study_helper_bot" {
		t.Errorf("canonical username = %q", got)
	}
	if !(Draft{}).withinLimits() {
		t.Fatal("an empty draft must be saveable")
	}
	for _, test := range []struct {
		limit int
		field func(string) Draft
	}{
		{128, func(v string) Draft { return Draft{Username: v} }},
		{256, func(v string) Draft { return Draft{Name: v} }},
		{4096, func(v string) Draft { return Draft{Description: v} }},
		{128, func(v string) Draft { return Draft{Category: v} }},
		{2048, func(v string) Draft { return Draft{Links: v} }},
		{512, func(v string) Draft { return Draft{Contact: v} }},
		{2048, func(v string) Draft { return Draft{VerificationComment: v} }},
	} {
		atLimit := strings.Repeat("Я", test.limit)
		if !test.field(atLimit).withinLimits() || test.field(atLimit+"Я").withinLimits() {
			t.Errorf("incorrect character boundary at %d", test.limit)
		}
		if test.field(string([]byte{0xff})).validEncoding() || test.field("a\x00b").validEncoding() {
			t.Error("unrepresentable database text accepted")
		}
	}
}

func TestPartialUsernameRemainsEditable(t *testing.T) {
	for _, value := range []string{"@@MyBot", "@ MyBot", "Kate"} {
		got := canonicalUsername(value)
		if got != value || canonicalUsername(got) != got {
			t.Errorf("incomplete username %q became %q", value, got)
		}
	}
}

func TestDraftPermissionPrecedesRequestFormat(t *testing.T) {
	s := NewService(nil)
	if _, err := s.UpdateDraft(t.Context(), identity.Principal{}, 0, 0, "invalid", Draft{}); !errors.Is(err, ErrForbidden) {
		t.Fatalf("unauthenticated edit: %v", err)
	}
}
