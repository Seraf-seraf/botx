package listing

import (
	"strings"
	"testing"
)

func completeDraft() Draft {
	return Draft{
		Username: "test_bot", Name: "Помощник", Description: "Помогает учиться",
		Category: "Образование", Links: "t.me/test_bot", Contact: "@alice",
		VerificationComment: "Связаться вечером",
	}
}

func TestDraftValidation(t *testing.T) {
	if !(Draft{}).valid() || (Draft{}).complete() {
		t.Fatal("an empty draft must be storable but incomplete")
	}
	d := completeDraft()
	d.Username = " @Test_Bot "
	if d.normalized() != completeDraft() || !d.normalized().complete() {
		t.Fatal("username was not normalized")
	}
	for _, name := range []string{"", "@", "@@name", "a b", "Бот", "K_bot"} {
		d.Username = name
		if d.normalized().complete() {
			t.Errorf("accepted username %q", name)
		}
	}
	d = completeDraft()
	for _, link := range []string{
		"", "t.me/bot", "https://example.com/путь", "http://example.org",
		"https://example.org:443", "https://example.org:65535", "https://example.org/%20?x=%25",
		"https://[::1]:443/", "https://127.0.0.1/", "https://127.1/", "https://[::ffff:192.0.2.1]/",
		"https://пример.рф:443/путь%20вперёд?x=%3C#%7D", "https://[::1]:443/a%2Fb",
		"https://example.org/%7Bdomain%7D?q=abc%2ecom", "https://user:p%40ss@пример.рф/path",
	} {
		d.Links = link
		if !d.complete() {
			t.Errorf("rejected link %q", link)
		}
	}
	for _, link := range []string{
		"url", "javascript:alert(1)", "https://", "t.me/", "https://test.com/a b", "https://.invalid",
		"https://example.org:90000", "https://example.org:65536", "https:///example.org",
		"https://example.org/%zz", "https://example.org/?q=%zz", "https://[abc]/",
		"https://999.999.999.999/", "https://[1.2.3.4]/", "https://test.123/", "http://[fe80::1%25zone]/",
		"https://<domain>/path", "https://{domain}/path", "https://abc%2ecom/", "https://abc%2Ecom:443/",
		"https://abc%2ecom@{example.org}/", "https://foo]/", "https://bad\u00adhost.org/",
		"https://exa\tmple.org/", "https://exa\u007fmple.org/", "https://example.org/a\u001f", "https://example.org/?q=\u0080",
	} {
		d.Links = link
		if !d.valid() {
			t.Errorf("incomplete link %q must be storable in a draft", link)
		}
		if d.complete() {
			t.Errorf("accepted link %q", link)
		}
	}
	d = completeDraft()
	for _, field := range []*string{&d.Username, &d.Name, &d.Description, &d.Category} {
		saved := *field
		*field = ""
		if !d.valid() || d.complete() {
			t.Errorf("incorrect partial draft %+v", d)
		}
		*field = saved
	}
	d.Category = "Иное"
	if d.valid() || d.complete() {
		t.Fatal("unknown category accepted")
	}
}

func TestDraftLimits(t *testing.T) {
	var d Draft
	for _, test := range []struct {
		field *string
		limit int
	}{
		{&d.Username, 64}, {&d.Name, 256}, {&d.Description, 4096}, {&d.Links, 2048},
		{&d.Contact, 256}, {&d.VerificationComment, 1024},
	} {
		for _, size := range []int{test.limit - 1, test.limit, test.limit + 1} {
			*test.field = strings.Repeat("я", size)
			if d.valid() != (size <= test.limit) {
				t.Errorf("field size %d, limit %d", size, test.limit)
			}
		}
		*test.field = ""
	}
	for _, bad := range []string{"a\x00b", "\xff"} {
		d.Description = bad
		if d.valid() {
			t.Errorf("accepted %q", bad)
		}
	}
}
