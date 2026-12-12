package identity

import "testing"

func TestPolicy(t *testing.T) {
	ids := []int64{55, 66, 55}
	policy := NewPolicy(ids)
	ids[0] = 77
	updated := NewPolicy([]int64{77})
	for _, id := range []int64{77, 55, 66} {
		name := "same"
		u := User{ID: 55, TelegramID: id, Username: &name}
		p := policy.player(u)
		if !Can(p, ReadSelf) || !Can(p, RevokeSelf) || Can(p, AdminAccess) != (id != 77) || Can(p, "other") {
			t.Fatal(id)
		}
		next := updated.player(u)
		if Can(next, AdminAccess) != (id == 77) || !Can(next, ReadSelf) || Can(NewPolicy(nil).player(u), AdminAccess) {
			t.Fatal("policy update")
		}
		for _, kind := range []string{"bot", "mcp", "unknown"} {
			p.Kind = kind
			if Can(p, AdminAccess) || Can(p, ReadSelf) || Can(p, RevokeSelf) {
				t.Fatal(kind)
			}
		}
	}
}
