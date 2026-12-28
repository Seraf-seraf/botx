package news

import (
	"strings"
	"testing"
)

func TestPublicationContent(t *testing.T) {
	for _, category := range []string{"update", "patchnote", "announcement", "incident", "maintenance", "integration"} {
		d := Content{Category: category, Title: "<b>Старт</b>", Body: "Текст", Details: "10:00 UTC", Link: "t.me/start"}
		if !d.valid() || d.complete() != (category != "patchnote") {
			t.Errorf("wrong completeness for %s", category)
		}
		d.Version = "1.0"
		if !d.complete() {
			t.Errorf("valid content rejected: %+v", d)
		}
	}
	d := Content{Category: "update", Title: " Заголовок ", Body: " \n ", Link: " https://example.org "}
	partial := d.normalized()
	if !partial.valid() || partial.complete() || partial.Link != "https://example.org" || partial.Title != "Заголовок" || partial.Body != "" {
		t.Fatal(partial)
	}
	for _, bad := range []Content{
		{Category: "update", Title: " ", Body: " "},
		{Category: "news", Title: "Новость", Body: "текст"},
		{Category: "events", Title: "Фильтр ленты", Body: "текст"},
		{Category: "update", Title: "Новость", Body: "текст", Link: "javascript:alert(1)"},
		{Category: "update", Title: "Новость", Body: "текст", Details: "a\x00b"},
	} {
		if bad.normalized().valid() {
			t.Errorf("invalid content accepted: %+v", bad)
		}
	}
}

func TestProfileLimits(t *testing.T) {
	for _, delta := range []int{-1, 0, 1} {
		d := Profile{Category: "Сервисы", Description: strings.Repeat("ж", maxDescriptionRunes+delta)}
		if d.valid() != (delta <= 0) {
			t.Errorf("description at boundary %+d", delta)
		}
		const prefix = "https://example.org/"
		d.Description = "Ссылка"
		d.Links = prefix + strings.Repeat("a", maxLinkRunes-len(prefix)+delta)
		if d.valid() != (delta <= 0) {
			t.Errorf("link at boundary %+d", delta)
		}
		_, code := (Decision{Decision: "return", Reason: strings.Repeat("ж", maxReasonRunes+delta)}).status("approved")
		if (code == "") != (delta <= 0) {
			t.Errorf("reason at boundary %+d", delta)
		}
	}
}
