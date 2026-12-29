package integrations

import "time"

// visibleIntent projects expiry for a reader without recording a decision.
func visibleIntent(i Intent, now time.Time) Intent {
	if i.Status == "pending" && !now.Before(i.ExpiresAt) {
		i.Status = "expired"
	}
	return i
}

type intentDecision uint8

const (
	decisionConflict intentDecision = iota
	decisionExpire
	decisionDecline
	decisionExecute
)

// decideIntent applies only to a new decision after checking for an exact replay.
func decideIntent(i Intent, expectedRevision int64, confirm bool, now time.Time) intentDecision {
	switch {
	case i.revoked || i.Revision != expectedRevision || i.DecidedAt != nil:
		return decisionConflict
	case i.Status == "expired" || !now.Before(i.ExpiresAt):
		return decisionExpire
	case i.Status != "pending":
		return decisionConflict
	case !confirm:
		return decisionDecline
	default:
		return decisionExecute
	}
}
