# Deploying DP3-Web to `play.er33t.com`

Production operator runbook for hosting **DP3-Web** on an Ubuntu 24.04 EC2 host (Node `v24.24.0`, Apache 2.4 TLS + HTTP/2 + WSS) while keeping retail Digital Paintball 2 / DP3-RTX assets **strictly read-only and outside git**.

---

## 1. Repository Policy (Plain `git` over HTTPS — Never Retail Assets)

- Clone/pull using plain `git` over HTTPS (`https://github.com/eR33t-Gaming/dp3-web.git`).
- **Never commit or bake retail DP2 assets** (`.bsp`, `.tga`, `.wal`, `.wav`, `.md3`, `.pak`, `.dm2`) or `.cache/` outputs into git or Docker images.
- Retail assets live exclusively on the host at `/home/ubuntu/dp3-data/pball` mounted read-only.

```bash
# On EC2 (always prefix nvm Node 24.24.0 on non-interactive shells)
export PATH="/home/ubuntu/.nvm/versions/node/v24.24.0/bin:$PATH"
git clone https://github.com/eR33t-Gaming/dp3-web.git /home/ubuntu/dp3-web
cd /home/ubuntu/dp3-web
```

---

## 2. Read-Only `pball` Data Volume Sync

Sync the read-only retail DP2 / DP3-RTX `pball/` directories from your trusted staging source to `/home/ubuntu/dp3-data/pball` (only the served subdirectories are needed: `maps/`, `materials/`, `textures/`, `players/`, `models/`, `env/`, `sound/`, `pics/`):

```bash
sudo mkdir -p /home/ubuntu/dp3-data/pball
rsync -avz --delete \
  --include='maps/***' --include='materials/***' --include='textures/***' \
  --include='players/***' --include='models/***' --include='env/***' \
  --include='sound/***' --include='pics/***' --exclude='*' \
  <source-pball-dir>/ /home/ubuntu/dp3-data/pball/

# Enforce read-only permissions so runtime processes can never mutate retail assets
chmod -R a-w /home/ubuntu/dp3-data/pball
```

---

## 3. Offline Asset Baking (`.cache/`) & Production Build

Install `ffmpeg` (with `libwebp`, and optionally Khronos `toktx` for BasisU `.ktx2`) on the host, bake the gitignored caches, and compile all 5 workspaces:

```bash
export PATH="/home/ubuntu/.nvm/versions/node/v24.24.0/bin:$PATH"
export DP3_PBALL_DIR=/home/ubuntu/dp3-data/pball
cd /home/ubuntu/dp3-web

npm ci --no-audit --no-fund

# 1. Bake 4-team player atlas + 8 weapon skins (54.25 MB PNGs -> ~505 KB WebP)
#    Run BEFORE `npm run build` so Vite copies `apps/client/public/.cache/char/` into `dist/.cache/char/`!
node scripts/bake-char-atlas.mjs --pball "$DP3_PBALL_DIR"

# 2. Bake remastered world `dp3rm/*.tga` PBR maps into gitignored `.cache/pbr/` (served by Apache Alias)
node scripts/bake-pbr-cache.mjs --pball "$DP3_PBALL_DIR"

# 3. Verify types, build `@dp3/client` + `@dp3/server`, and verify git stays clean
npm run typecheck && npm run build
git status --short  # Must show zero `.cache/` or retail files!
```

---

## 4. Option A — Hardened Systemd + Apache 2.4 Deployment (Recommended on Ubuntu 24.04 / EC2)

### Install & Enable `dp3-web.service`

```bash
sudo cp /home/ubuntu/dp3-web/deploy/dp3-web.service /etc/systemd/system/dp3-web.service
sudo systemctl daemon-reload
sudo systemctl enable --now dp3-web.service
sudo systemctl status dp3-web.service --no-pager
```

### Enable Apache 2.4 HTTPS + HTTP/2 + WSS Reverse Proxy

```bash
sudo a2enmod ssl http2 proxy proxy_http proxy_wstunnel headers rewrite expires deflate
sudo cp /home/ubuntu/dp3-web/deploy/play.er33t.com.apache.conf /etc/apache2/sites-available/play.er33t.com.conf
sudo a2ensite play.er33t.com.conf

# Issue Let's Encrypt cert if not yet provisioned:
# sudo certbot certonly --webroot -w /var/www/html -d play.er33t.com

sudo apache2ctl configtest
sudo systemctl reload apache2
```

---

## 5. Option B — Docker Compose Deployment

```bash
export DP3_PBALL_DIR=/home/ubuntu/dp3-data/pball
docker compose build
docker compose up -d
docker compose ps
```

The image is **100% clean-room** (zero retail assets or `.cache/` baked inside); `${DP3_PBALL_DIR}` and baked `.cache/` directories are mounted `:ro` at runtime under non-root `node` with `read_only: true` and `cap_drop: [ALL]`.

---

## 6. Verification & Smoke Checks

Run the automated production smoke test locally or on EC2 (verifies compiled dist files, `/api/health`, `/api/rooms`, `/api/maps`, `/assets/pball/maps/pbcup.bsp`, traversal `404` rejection, live 64Hz binary WebSocket snapshot, and `0H/8B -> 1H/7B -> 0H/8B` bot backfill):

```bash
export PATH="/home/ubuntu/.nvm/versions/node/v24.24.0/bin:$PATH"
node scripts/verify-deploy-readiness.mjs
```

Live public endpoint checks after Apache reload:

```bash
curl -sf https://play.er33t.com/api/health | jq '{ok, tickRate, binaryProtocol, pballMounted, mapCount, totals}'
curl -sf https://play.er33t.com/api/rooms | jq '{ok, rooms: [.rooms[] | {id, mapName, mode, humanCount, botCount, scores}]}'
curl -sI https://play.er33t.com/assets/pball/../package.json | head -n 1  # Must be 404
```

---

### Team voice smoke check

Deploy the client, including `/team-voice-capture.js`, and the server together. Apply the vhost's `microphone=(self)` permission on the HTTPS game page. Check for stricter duplicate headers from a proxy or CDN. Camera access stays disabled.

```bash
curl -fsSI https://play.er33t.com/ | grep -i permissions-policy
curl -fsSI https://play.er33t.com/team-voice-capture.js | grep -i content-type
```

The worklet must return JavaScript. In a private scrim with two consenting testers on the same team, hold **V** in one browser and verify speech and the callsign in the other. Release, mute the sender, switch teams and spectate in turn. Verify that each action stops the audio. Test both directions.

Voice v1 shares `/ws` with gameplay. Each held mic sends 50 independently decodable 324-byte frames per second (16 kHz mono, µ-law), about 16 KB/s per listener before transport overhead. The server checks membership for each frame and drops excess bursts and audio for congested sockets. There is no separate media service. Clients connecting to an older server keep voice disabled.

---

## 7. AlexAI `!dp3` Discord Bot `/api/rooms` Integration Contract

AlexAI's `!dp3` command polls **`GET https://play.er33t.com/api/rooms`** (timeout `3s`, `Cache-Control: no-store`) to render live drop-in server cards with one-click join links:

### Response Schema (`GET /api/rooms`)

```json
{
  "ok": true,
  "serverTimeMs": 1766790000000,
  "uptimeSec": 420,
  "tickRate": 64,
  "binaryProtocol": true,
  "totals": {
    "rooms": 1,
    "humans": 2,
    "bots": 6
  },
  "ticker": {
    "targetHz": 64,
    "tickWorkP99Ms": 0.14,
    "jitterP99Ms": 0.62
  },
  "rooms": [
    {
      "id": "room-1",
      "name": "Room #1",
      "mapName": "pbcup",
      "mode": "ctf",
      "humanCount": 2,
      "botCount": 6,
      "maxPlayers": 8,
      "teamColors": { "1": "purple", "2": "blue" },
      "scores": { "1": 3, "2": 2 },
      "joinQuery": "?room=room-1&map=pbcup"
    }
  ]
}
```

### Deep-Link Join URLs & Card Guidelines

- **Primary room join link**: `https://play.er33t.com/${room.joinQuery}` (or `https://play.er33t.com/?room=${room.id}&map=${room.mapName}&mode=${room.mode}`).
- **Quick-drop link**: `https://play.er33t.com/` (auto-places player into the warmest active room, replacing a bot 1-for-1 and auto-spawning overflow rooms at 7/8 capacity).
- **Status badge**: Healthy when `ok === true && tickRate === 64`; display `${totals.humans} players / ${totals.bots} bots across ${totals.rooms} room(s)` + per-room scoreline and clickable join URL.
