package payments

import "github.com/Seraf-seraf/botx/backend/internal/economy"

func (c commandTx) readQuoteFacts(sender, recipient economy.WalletRef) (quoteFacts, error) {
	var facts quoteFacts
	err := c.tx.QueryRow(c.ctx, `SELECT CASE WHEN $1::text='user' THEN EXISTS (SELECT 1 FROM users WHERE id=$2)
 ELSE EXISTS (SELECT 1 FROM bots WHERE id=$2) END,
 COALESCE((SELECT available_minor-CASE WHEN $3::text='user' THEN trade_buy_hold($4,$5) ELSE 0 END
 FROM wallets WHERE kind=$3 AND owner_id=$4),0)`,
		recipient.Kind, recipient.ID, sender.Kind, sender.ID, c.at).Scan(&facts.recipientExists, &facts.available)
	return facts, err
}

func (c commandTx) transferSpent(sender economy.WalletRef, periodSeconds string) (string, error) {
	var spentMinor string
	err := c.tx.QueryRow(c.ctx, `SELECT COALESCE(sum(o.total_minor),0)::text
 FROM operations o JOIN transfer_receipts r ON r.operation_id=o.id
 JOIN wallets w ON w.id=r.sender_wallet_id WHERE o.kind='transfer' AND w.kind=$1 AND w.owner_id=$2
 AND extract(epoch FROM ($3::timestamptz-o.created_at))<$4::text::numeric`,
		sender.Kind, sender.ID, c.at, periodSeconds).Scan(&spentMinor)
	return spentMinor, err
}
