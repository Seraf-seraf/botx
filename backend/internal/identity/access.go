package identity

type Permission string

const (
	ReadWallet    Permission = "wallet.read.self"
	RequestGrant  Permission = "wallet.grant.self"
	ReadEconomy   Permission = "economy.read"
	ReadAudit     Permission = "economy.audit"
	WriteSettings Permission = "economy.settings"
	SetReserve    Permission = "economy.reserve"
	Issue         Permission = "economy.issue"
	Adjust        Permission = "economy.adjust"
	ReadSelf      Permission = "profile.read.self"
	RevokeSelf    Permission = "session.revoke.self"
	AdminAccess   Permission = "admin.access"

	// ReadListingSelf permits reading the authenticated player's listing applications.
	ReadListingSelf Permission = "listing.read.self"
	// WriteListingSelf permits changing the authenticated player's listing applications.
	WriteListingSelf Permission = "listing.write.self"
	// ModerateListings permits reviewing verification requests and submitted listings.
	ModerateListings Permission = "listing.moderate"
)

type Principal struct {
	User
	Kind  string
	Roles []string
}

type Policy struct{ admins map[int64]bool }

func NewPolicy(ids []int64) Policy {
	admins := make(map[int64]bool, len(ids))
	for _, id := range ids {
		admins[id] = true
	}
	return Policy{admins: admins}
}

func (p Policy) player(u User) Principal {
	roles := []string{"player"}
	if p.admins[u.TelegramID] {
		roles = append(roles, "admin")
	}
	return Principal{User: u, Kind: "player", Roles: roles}
}

var permissions = map[string]map[Permission]bool{
	"player": {
		ReadSelf: true, RevokeSelf: true, ReadWallet: true, RequestGrant: true,
		ReadListingSelf: true, WriteListingSelf: true,
	},
	"admin": {
		AdminAccess: true, ReadEconomy: true, ReadAudit: true, WriteSettings: true, SetReserve: true, Issue: true, Adjust: true,
		ModerateListings: true,
	},
}

// Can checks the permission. Self operations derive their target from the
// authenticated session and never accept a target ID from the caller.
func Can(p Principal, permission Permission) bool {
	if p.Kind != "player" || p.ID <= 0 || p.TelegramID <= 0 {
		return false
	}
	for _, role := range p.Roles {
		if permissions[role][permission] {
			return true
		}
	}
	return false
}
