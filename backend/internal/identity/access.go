package identity

type Permission string

const (
	ManageAgentConnections Permission = "agent-connections.manage.self"
	DecideAgentIntents     Permission = "agent-intents.decide.self"
	UseClientMCP           Permission = "mcp.client"
	UseAdminMCP            Permission = "mcp.admin"
	ManageBotConnections   Permission = "connections.manage.owner"
	InspectConnections     Permission = "connections.read.admin"

	ReadOwnerBots          Permission = "bots.read.owner"
	WriteBotProfiles       Permission = "bot-profiles.write.owner"
	ModerateBotProfiles    Permission = "bot-profiles.moderate"
	ReadOwnerPublications  Permission = "publications.read.owner"
	WriteOwnerPublications Permission = "publications.write.owner"
	ModeratePublications   Permission = "publications.moderate"
	ReadNews               Permission = "news.read"
	ManageSubscriptions    Permission = "subscriptions.manage.self"
	PublishSystemNews      Permission = "news.publish.system"

	ReadRecipients              Permission = "recipients.read"
	TransferFunds               Permission = "transfers.write.self"
	ManageTransferPermissions   Permission = "transfer-permissions.manage.self"
	ModerateTransferPermissions Permission = "transfer-permissions.moderate"
	ReadPayments                Permission = "payments.read.self"
	WritePayments               Permission = "payments.write.self"
	RequestPayment              Permission = "payments.request.owner"
	ReadBotWallet               Permission = "wallet.read.owner"
	IssueReward                 Permission = "rewards.write.owner"

	ReadVote          Permission = "votes.read.self"
	WriteVote         Permission = "votes.write.self"
	ModerateVotes     Permission = "votes.moderate"
	ReadTrades        Permission = "trades.read.self"
	Trade             Permission = "trades.write.self"
	ReadMarketTrades  Permission = "markets.trades"
	ManageMarkets     Permission = "markets.manage"
	ReadMarkets       Permission = "markets.read"
	ReadMarketMetrics Permission = "markets.metrics"
	ReadQuoteSource   Permission = "quotes.source"
	ReadListings      Permission = "listing.read.self"
	WriteListings     Permission = "listing.write.self"
	ModerateListings  Permission = "listing.moderate"
	ReadWallet        Permission = "wallet.read.self"
	RequestGrant      Permission = "wallet.grant.self"
	ReadEconomy       Permission = "economy.read"
	ReadAudit         Permission = "economy.audit"
	WriteSettings     Permission = "economy.settings"
	SetReserve        Permission = "economy.reserve"
	Issue             Permission = "economy.issue"
	Adjust            Permission = "economy.adjust"
	ReadSelf          Permission = "profile.read.self"
	RevokeSelf        Permission = "session.revoke.self"
	AdminAccess       Permission = "admin.access"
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
	return p.Player(u)
}

// Player resolves current roles for a user loaded from a verified session or grant.
func (p Policy) Player(u User) Principal {
	roles := []string{"player"}
	if p.admins[u.TelegramID] {
		roles = append(roles, "admin")
	}
	return Principal{User: u, Kind: "player", Roles: roles}
}

var permissions = map[string]map[Permission]bool{
	"player": {
		ManageAgentConnections: true, DecideAgentIntents: true, UseClientMCP: true,
		ManageBotConnections: true,
		ReadOwnerBots:        true, WriteBotProfiles: true, ReadOwnerPublications: true, WriteOwnerPublications: true, ReadNews: true, ManageSubscriptions: true,
		ReadRecipients: true, TransferFunds: true, ManageTransferPermissions: true, ReadPayments: true, WritePayments: true, RequestPayment: true, ReadBotWallet: true, IssueReward: true,
		ReadVote: true, WriteVote: true, ReadTrades: true, Trade: true, ReadSelf: true, RevokeSelf: true, ReadWallet: true, RequestGrant: true, ReadListings: true, WriteListings: true, ReadMarkets: true},
	"admin": {
		UseAdminMCP:         true,
		InspectConnections:  true,
		ModerateBotProfiles: true, ModeratePublications: true, PublishSystemNews: true,
		ModerateTransferPermissions: true, ModerateVotes: true, ReadMarketTrades: true, ManageMarkets: true, AdminAccess: true, ReadEconomy: true, ReadAudit: true, WriteSettings: true, SetReserve: true, Issue: true, Adjust: true, ModerateListings: true, ReadMarketMetrics: true, ReadQuoteSource: true},
}

// Can checks the permission. Self operations derive the owner ID from
// the authenticated session and scope resource IDs to that owner.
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
