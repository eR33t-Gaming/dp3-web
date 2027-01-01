# Discord callsigns on DP3 Web

## How to play

1. In the [eR33t Gaming paintball channel](https://discord.com/channels/552524857875628042/552553133742489601), send `!dp3 link`. AlexAI sends a one-time code by direct message. Allow DMs from the server if delivery fails.
2. Open [play.er33t.com](https://play.er33t.com/) and click **Link Discord** beside Callsign. Enter the callsign you want to keep and paste the private code. Only paste a code you requested yourself, and only on play.er33t.com.
3. The first successful link reserves that name for your Discord account. A later link on another browser recovers it. Use **Discord linked** to see available aliases or **Sign out** to revoke the current browser. Signing out keeps your reservation.
4. **Career** beside your callsign opens your lifetime record. After a public match, use **Copy link** to share it. Both owner aliases open [the same career](https://play.er33t.com/player/blitz). A guest can play without a profile.

## What counts

- Finished public matches count for linked players, including games against bots. Guest, spectator-only, bot and private scrim scores are excluded. A reconnect keeps one score. The server uses the account authenticated at join even if the player leaves before the match finishes.
- `GET /api/players/<callsign>` returns the display name, aliases, totals and up to five recent games. Only you can see your own empty profile. After a public match the page is public. It omits account keys, Discord IDs, cookies and private room activity.
- Accuracy is all direct hits divided by shots fired. Records use the best single streak and the most eliminations in a match. The leaderboard still uses recent reports. A match link expires with its recap, while totals persist.
- A later registration never claims an earlier guest score. Any verified historical correction must identify the exact approved matches and players separately. The server does no automatic name-based import.

The game accepts guests. Public names must fit in 18 printable ASCII characters after Unicode normalization, include a letter or digit, and omit bot tags and color codes. The server checks new claims and guest joins for case, spacing, punctuation and common lookalikes. It reserves `[eR33t]Blitz` and `Blitz` for the configured owner even before the first link. This does not guarantee detection of every visually similar name.

## Production setup

Use Node 24 with built-in `node:sqlite`. Use a single authoritative DP3 process and AlexAI on the same Linux host and service account. Mount a persistent private directory outside the checkout, public assets and map root. Allow the DP3 systemd service to write there. Put these variables in a private environment file. Use the actual numeric IDs for this installation.

```ini
DP3_IDENTITY_DIR=/home/ubuntu/dp3-data/state/identity
DP3_DISCORD_GUILD_ID=<eR33t Gaming server ID>
DP3_DISCORD_OWNER_ID=<verified owner Discord user ID>
DP3_PUBLIC_ORIGIN=https://play.er33t.com
```

Load the file with a required systemd `EnvironmentFile=` directive. The directory must be owned by the game user with mode 0700. The service creates `players.json`, `careers.sqlite` and `alexai.sock` with mode 0600. Run behind HTTPS with the original Host and Origin headers preserved for HTTP and WebSocket requests. Keep the game listener on loopback. AlexAI uses the socket path shown above and checks the Discord server and requesting user. DP3 needs no Discord bot token.

If identity is omitted completely, standalone play has no protected names. Partial configuration, an invalid registry or unsafe file permissions must stop startup. Check `GET /api/identity` for `{"enabled":true,"linked":false}` in a fresh browser after deployment. Confirm the private socket is available. The public server must never issue codes.

## Lifetime, recovery and privacy

- A private code lasts five minutes, works once, and is kept as a digest in memory. A replacement invalidates the previous code. Issuance and redemption are rate limited. A server restart discards pending codes.
- Each browser gets a random, host-only `__Host-dp3` cookie with Secure, HttpOnly, SameSite=Strict and a 30-day lifetime. The registry stores callsigns, hashed Discord identifiers, session digests and expirations. Five browsers per account are allowed. A sixth sign-in expires the oldest browser. Treat this registry and backups as sensitive personal data. Never log codes, cookies or request bodies.
- A linked player can resume a disconnected seat in the same running match, subject to room capacity and retention. A guest can resume with the same name and the same tab's rotating ticket for up to three minutes. Returning restores totals and best streak, with a fresh life. A public player ID or a display name alone cannot reclaim a seat. A new match clears saved scores. Private scrims still expire on their own idle timer, and public overflow rooms can close.
- Preserve both private data files across releases. Back up the registry and the score database securely with the service stopped, or use a consistent SQLite backup for online copies. Never copy the socket. Before restoring a backup, stop the game, verify the backup, clear the restored sessions to avoid reviving signed-out browsers, and restore ownership and permissions. Keep the configured owner and guild consistent. A rollback to a build without checks reopens protected names, so restrict joins until protection is restored.

## Verification

Run `npm run typecheck`, `npm test`, `npm run build` and `npm run soak` following the [deployment guide](DEPLOY-PLAY-ER33T.md). Run `tests/dp3Identity.test.ts` and `tests/playerCareer.test.ts` on Linux for socket and storage coverage. Verify a complete command, redemption, reconnect and sign-out with an isolated account and temporary registry before production. Never put a live sign-in code in a URL, chat, test fixture or screenshot.
