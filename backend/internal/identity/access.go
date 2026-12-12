package identity

type Permission string

const (
	ReadSelf    Permission = "profile.read.self"
	RevokeSelf  Permission = "session.revoke.self"
	AdminAccess Permission = "admin.access"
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
	"player": {ReadSelf: true, RevokeSelf: true},
	"admin":  {AdminAccess: true},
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
