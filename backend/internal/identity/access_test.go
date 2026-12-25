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
func TestEconomyPermissions(t *testing.T) {
	u := User{ID: 1, TelegramID: 1}
	admin := NewPolicy([]int64{1}).player(u)
	normal := NewPolicy(nil).player(u)
	for _, permission := range []Permission{ReadEconomy, ReadAudit, WriteSettings, SetReserve, Issue, Adjust} {
		if !Can(admin, permission) || Can(normal, permission) {
			t.Fatal(permission)
		}
	}
	if !Can(normal, ReadWallet) || !Can(normal, RequestGrant) {
		t.Fatal("wallet")
	}
}

func TestListingPermissions(t *testing.T) {
	user := User{ID: 1, TelegramID: 55}
	player := NewPolicy(nil).player(user)
	admin := NewPolicy([]int64{55}).player(user)
	for _, permission := range []Permission{"listing.read.self", "listing.write.self"} {
		if !Can(player, permission) || !Can(admin, permission) {
			t.Errorf("owner permission %q missing", permission)
		}
	}
	if Can(player, "listing.moderate") || !Can(admin, "listing.moderate") {
		t.Error("only a configured admin may moderate listings")
	}
	for _, invalid := range []Principal{{}, {User: user, Kind: "bot", Roles: admin.Roles}, {User: user, Kind: "player", Roles: []string{"unknown"}}} {
		for _, permission := range []Permission{"listing.read.self", "listing.write.self", "listing.moderate"} {
			if Can(invalid, permission) {
				t.Errorf("unexpected permission %q for %q", permission, invalid.Kind)
			}
		}
	}
}
