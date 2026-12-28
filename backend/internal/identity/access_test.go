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
	user := User{ID: 1, TelegramID: 123}
	player := NewPolicy(nil).player(user)
	admin := NewPolicy([]int64{123}).player(user)
	for _, permission := range []Permission{"listing.read.self", "listing.write.self", "listing.moderate"} {
		if !Can(admin, permission) || Can(player, permission) != (permission != "listing.moderate") {
			t.Errorf("unexpected access to %s for player or admin", permission)
		}
		for _, kind := range []string{"bot", "mcp", "unknown"} {
			other := admin
			other.Kind = kind
			if Can(other, permission) {
				t.Errorf("%s may use %s", kind, permission)
			}
		}
	}
}

func TestPricingPermissions(t *testing.T) {
	u := User{ID: 1, TelegramID: 123}
	player, admin := NewPolicy(nil).player(u), NewPolicy([]int64{123}).player(u)
	for _, right := range []Permission{"markets.read", "markets.metrics", "quotes.source"} {
		if !Can(admin, right) || Can(player, right) != (right == "markets.read") {
			t.Errorf("incorrect access to %s", right)
		}
		for _, kind := range []string{"bot", "mcp", "unknown"} {
			p := admin
			p.Kind = kind
			if Can(p, right) {
				t.Errorf("%s may use %s", kind, right)
			}
		}
	}
}

func TestTradingPermissions(t *testing.T) {
	user := User{ID: 1, TelegramID: 123}
	player, admin := NewPolicy(nil).player(user), NewPolicy([]int64{123}).player(user)
	for right, personal := range map[Permission]bool{
		"trades.read.self": true, "trades.write.self": true, "markets.manage": false, "markets.trades": false,
	} {
		if !Can(admin, right) || Can(player, right) != personal {
			t.Errorf("incorrect access to %s", right)
		}
		for _, kind := range []string{"bot", "mcp", "unknown"} {
			p := admin
			p.Kind = kind
			if Can(p, right) {
				t.Errorf("%s may use %s", kind, right)
			}
		}
	}
}

func TestRatingPermissions(t *testing.T) {
	user := User{ID: 1, TelegramID: 123}
	player, admin := NewPolicy(nil).player(user), NewPolicy([]int64{123}).player(user)
	for permission, self := range map[Permission]bool{"votes.read.self": true, "votes.write.self": true, "votes.moderate": false} {
		if Can(player, permission) != self || !Can(admin, permission) {
			t.Errorf("unexpected access to %s", permission)
		}
		for _, kind := range []string{"system", "bot", ""} {
			p := admin
			p.Kind = kind
			if Can(p, permission) {
				t.Errorf("%q can use %s", kind, permission)
			}
		}
	}
}

func TestPaymentPermissions(t *testing.T) {
	u := User{ID: 1, TelegramID: 100}
	admin, player := NewPolicy([]int64{100}).player(u), NewPolicy(nil).player(u)
	for permission, personal := range map[Permission]bool{
		"recipients.read":                  true,
		"transfers.write.self":             true,
		"transfer-permissions.manage.self": true,
		"transfer-permissions.moderate":    false,
		"payments.request.owner":           true,
		"payments.read.self":               true,
		"payments.write.self":              true,
		"wallet.read.owner":                true,
		"rewards.write.owner":              true,
	} {
		if !Can(admin, permission) || Can(player, permission) != personal {
			t.Errorf("unexpected access to %s", permission)
		}
		for _, kind := range []string{"bot", "owner", "mcp", "system", ""} {
			caller := admin
			caller.Kind = kind
			if Can(caller, permission) {
				t.Fatalf("%s may use %s", kind, permission)
			}
		}
	}
}

func TestNewsPermissions(t *testing.T) {
	u := User{ID: 1, TelegramID: 100}
	admin, player := NewPolicy([]int64{100}).player(u), NewPolicy(nil).player(u)
	for permission, personal := range map[Permission]bool{
		"bots.read.owner": true, "bot-profiles.write.owner": true, "bot-profiles.moderate": false,
		"publications.read.owner": true, "publications.write.owner": true, "publications.moderate": false,
		"news.read": true, "subscriptions.manage.self": true, "news.publish.system": false,
	} {
		if !Can(admin, permission) || Can(player, permission) != personal {
			t.Errorf("unexpected access to %s", permission)
		}
		for _, kind := range []string{"bot", "owner", "mcp", "system", ""} {
			other := admin
			other.Kind = kind
			if Can(other, permission) {
				t.Errorf("%s may use %s", kind, permission)
			}
		}
	}
}

func TestConnectionPermissions(t *testing.T) {
	u := User{ID: 1, TelegramID: 123}
	player, admin := NewPolicy(nil).player(u), NewPolicy([]int64{123}).player(u)
	for permission, own := range map[Permission]bool{"connections.manage.owner": true, "connections.read.admin": false} {
		if Can(player, permission) != own || !Can(admin, permission) {
			t.Errorf("unexpected access to %s", permission)
		}
		for _, kind := range []string{"bot", "mcp", "system", ""} {
			p := admin
			p.Kind = kind
			if Can(p, permission) {
				t.Errorf("%s may use %s", kind, permission)
			}
		}
	}
}

func TestAgentPermissions(t *testing.T) {
	u := User{ID: 1, TelegramID: 10}
	player, admin := NewPolicy(nil).player(u), NewPolicy([]int64{10}).player(u)
	for _, permission := range []Permission{"agent-connections.manage.self", "agent-intents.decide.self", "mcp.client", "mcp.admin"} {
		if !Can(admin, permission) || Can(player, permission) != (permission != "mcp.admin") {
			t.Error(permission)
		}
		other := admin
		other.Kind = "bot"
		if Can(other, permission) {
			t.Error("bot inherited", permission)
		}
	}
}
