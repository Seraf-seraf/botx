package economy

import (
	"context"

	"github.com/jackc/pgx/v5"
)

type BotWallet struct {
	BotID     int64  `json:"botId,string"`
	Username  string `json:"username"`
	Available Amount `json:"availableMinor,string"`
	Locked    Amount `json:"lockedMinor,string"`
	Revision  int64  `json:"revision,string"`
}

// AuthorizeBotTx checks the verified identity, independent of applications,
// listings or trading status. Keep the owner binding stable through commit.
func (a Actor) AuthorizeBotTx(ctx context.Context, tx pgx.Tx, botID int64) (string, error) {
	if !a.valid() {
		return "", ErrMissing
	}
	var username string
	err := tx.QueryRow(ctx, `SELECT username FROM bots
 WHERE id=$1 AND (owner_user_id=$2 OR id=$3) FOR SHARE`, botID, a.UserID, a.BotID).Scan(&username)
	return username, missing(err)
}

// BotWalletTx returns a wallet only to its owner or the bot itself. An INSERT
// that waited for another creator needs a fresh READ COMMITTED snapshot.
func BotWalletTx(ctx context.Context, tx pgx.Tx, a Actor, botID int64) (BotWallet, error) {
	username, err := a.AuthorizeBotTx(ctx, tx, botID)
	if err != nil {
		return BotWallet{}, err
	}
	_, err = tx.Exec(ctx, `INSERT INTO wallets(kind,owner_id) VALUES('bot',$1)
 ON CONFLICT(kind,owner_id) DO NOTHING`, botID)
	if err != nil {
		return BotWallet{}, err
	}
	w := BotWallet{BotID: botID, Username: username}
	err = tx.QueryRow(ctx, `SELECT available_minor,locked_minor,revision FROM wallets
 WHERE kind='bot' AND owner_id=$1`, botID).Scan(&w.Available, &w.Locked, &w.Revision)
	return w, err
}
