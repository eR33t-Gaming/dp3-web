# Multi-Region NA Server & Hades Bare-Metal Deployment Blueprint

Operator-ready architecture for expanding **DP3-Web** (`play.er33t.com`) from a single Ohio EC2 node into a low-latency North American mesh combining existing Ohio EC2 (`alexai-prod`) with Hades's bare-metal VMs in **Texas**, **Wisconsin**, and upcoming **Virginia** — without leaking AlexAI secrets, breaking 1-click Quick-Drop, or weakening `__Host-dp3` Discord callsign security.

All machine-readable cluster configuration is governed by [`deploy/regions.schema.json`](regions.schema.json) and grounded directly in:
- [`deploy/DEPLOY-PLAY-ER33T.md`](DEPLOY-PLAY-ER33T.md) (single-node EC2 + Apache 2.4 + read-only `pball/` runbook)
- [`deploy/DISCORD-LINK.md`](DISCORD-LINK.md) & [`apps/server/src/playerIdentity.ts`](../apps/server/src/playerIdentity.ts) (`__Host-dp3` + `alexai.sock`)
- [`deploy/play.er33t.com.apache.conf`](play.er33t.com.apache.conf) & [`deploy/dp3-web.service`](dp3-web.service)
- [`apps/server/src/identityApi.ts`](../apps/server/src/identityApi.ts) & [`apps/server/src/index.ts`](../apps/server/src/index.ts)

---

## 1. Regional NA Topology & DNS / TLS Routing

`play.er33t.com` remains the **single control plane & SPA origin** on Ohio EC2 (`alexai-prod`). Regional bare-metal VMs run stateless 64 Hz authoritative game servers behind per-host HTTPS/WSS reverse proxies.

| Region ID | Role | Hostname | Provider / Host | Status | Purpose |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `ohio` | `primary` | `play.er33t.com` (`oh.play.er33t.com` CNAME/A) | Ohio EC2 (`alexai-prod`) | `active` | SPA static bundle, authoritative Discord identity (`players.json`, `alexai.sock`), `regions.json`, primary US-East/Midwest 64 Hz game server |
| `tx-central` | `regional` | `tx.play.er33t.com` | Hades Bare-Metal VM (Texas) | `active` | US-Central / South 64 Hz game server (low RTT for TX/Gulf/West/Mountain) |
| `wi-midwest` | `regional` | `wi.play.er33t.com` | Hades Bare-Metal VM (Wisconsin) | `active` | US-Midwest / Great Lakes / Central Canada 64 Hz game server |
| `va-east` | `regional` | `va.play.er33t.com` | Hades Bare-Metal VM (Virginia) | `planned` | US-East / Mid-Atlantic / EU-transatlantic 64 Hz game server (flip `planned -> active` when provisioned) |

### DNS & Per-Host TLS Invariant (NEVER Ship Wildcard Private Keys)

- Provision individual `A` (and `AAAA` if IPv6 is enabled) DNS records for `oh.play.er33t.com`, `tx.play.er33t.com`, `wi.play.er33t.com`, and `va.play.er33t.com`.
- Each regional VM provisions its **own** Let's Encrypt certificate via HTTP-01 (`certbot certonly --webroot -w /var/www/html -d tx.play.er33t.com`).
- **Hard Rule (`tlsMode: "per-host-cert"`):** NEVER copy a wildcard `*.play.er33t.com` private key onto third-party hosted VMs. Isolating per-host certificates ensures a single compromised node can be revoked and removed from DNS/`regions.json` without threatening `play.er33t.com` or sibling nodes.

### Apache 2.4 / Reverse Proxy Delta on Regional Nodes

Mirror [`deploy/play.er33t.com.apache.conf`](play.er33t.com.apache.conf) with these exact multi-region adjustments:

1. **Primary (`play.er33t.com`) `Content-Security-Policy`:** expand `connect-src` from `'self' wss://play.er33t.com` to the explicit regional allowlist (no wildcard `https://*`):
   ```apache
   Header always set Content-Security-Policy "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self' blob:; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self' https://play.er33t.com https://oh.play.er33t.com https://tx.play.er33t.com https://wi.play.er33t.com https://va.play.er33t.com wss://play.er33t.com wss://oh.play.er33t.com wss://tx.play.er33t.com wss://wi.play.er33t.com wss://va.play.er33t.com; media-src 'self' blob:; font-src 'self' data:; object-src 'none'; base-uri 'self'; frame-ancestors 'self'"
   ```
2. **Regional VMs (`tx|wi|va.play.er33t.com`) CORS & Timing Headers:**
   - `/api/ping`, `/api/health`, `/api/rooms`, `/api/live-status`: set `Access-Control-Allow-Origin: https://play.er33t.com`, `Timing-Allow-Origin: https://play.er33t.com`, `Cache-Control: no-store`.
   - `/api/identity*`: return `404` on regional VMs — regional nodes NEVER expose link/logout endpoints (`allowIdentityRegistry: false`).
   - Keep `Permissions-Policy "camera=(), microphone=(self), geolocation=(), payment=(), usb=()"` and `Cross-Origin-Opener-Policy "same-origin"` / `Cross-Origin-Embedder-Policy "credentialless"` intact so team voice (`team-voice-capture.js`) and WebGPU workers keep working identically if a player opens a direct regional deep link (`https://tx.play.er33t.com/?room=room-1`).
   - Preserve `ProxyPreserveHost On` and original `Origin` header on `/ws -> ws://127.0.0.1:27950/ws`.

---

## 2. Read-Only `pball/` Rsync & `.cache/` Bake Consistency

Retail DP2/DP3-RTX assets NEVER enter git or container layers (`DEPLOY-PLAY-ER33T.md` §1–3). Every regional node must serve **byte-consistent BSP geometry and baked atlases** so clients moving across regions never hit map mismatches or broken PBR manifests.

### Pull-Only Read-Only Sync Workflow (Run on Each Regional VM)

1. On the staging source (or dedicated read-only asset mirror), create a restricted `dp3-sync` SSH key entry in `authorized_keys` pinned with `command="rrsync -ro /home/ubuntu/dp3-data/pball",no-port-forwarding,no-X11-forwarding,no-agent-forwarding,no-pty`. Regional VMs can **only pull** `pball/` and have **zero write or shell access** on Ohio EC2.
2. On each Hades regional VM:
   ```bash
   export PATH="/home/dp3/.nvm/versions/node/v24.24.0/bin:$PATH"
   export DP3_PBALL_DIR=/var/lib/dp3/pball

   # 1. Pull read-only retail corpus (exact served subdirs only)
   sudo chmod -R u+w "$DP3_PBALL_DIR"
   rsync -avz --delete -e "ssh -i /etc/dp3/sync_ed25519 -o IdentitiesOnly=yes" \
     --include='maps/***' --include='materials/***' --include='textures/***' \
     --include='players/***' --include='models/***' --include='env/***' \
     --include='sound/***' --include='pics/***' --exclude='*' \
     dp3-sync@assets-staging.er33t.internal:/ "$DP3_PBALL_DIR/"
   sudo chmod -R a-w "$DP3_PBALL_DIR"

   # 2. Pull clean-room repo pinned to the exact approved release SHA
   cd /opt/dp3-web
   git fetch --tags origin
   git checkout --detach "$DP3_RELEASE_SHA"
   npm ci --no-audit --no-fund

   # 3. Bake gitignored WebP/KTX2 caches locally BEFORE building client/server
   node scripts/bake-char-atlas.mjs --pball "$DP3_PBALL_DIR"
   node scripts/bake-pbr-cache.mjs --pball "$DP3_PBALL_DIR"
   npm run typecheck && npm run build
   git status --short  # Must be empty!
   ```
3. **Asset Parity Digest Check:** after sync + bake, compute a deterministic digest across `maps/*.bsp` + `apps/client/public/.cache/char/manifest.json` + `.cache/pbr/manifest.json`:
   ```bash
   (find "$DP3_PBALL_DIR/maps" -maxdepth 1 -name '*.bsp' -type f | sort | xargs sha256sum; \
    sha256sum /opt/dp3-web/apps/client/public/.cache/char/manifest.json /opt/dp3-web/.cache/pbr/manifest.json) \
    | sha256sum | awk '{print $1}' > /run/dp3/asset-digest.txt
   ```
   Operators (and CI deploy verification) compare the digest across `ohio`, `tx-central`, `wi-midwest`, and `va-east` before marking a node `status: "active"`.

---

## 3. Client RTT Ping-Probe & 1-Click Auto-Region Selector Contract

Quick-Drop (`Play Now`) MUST stay **strictly 1-click** — no region-picker modal blocking the lobby.

### Lightweight `/api/ping` Endpoint Contract
- **Request:** `GET https://<region-host>/api/ping` (CORS `Access-Control-Allow-Origin: https://play.er33t.com`, `Cache-Control: no-store`).
- **Response (`200 OK`, `<= 64 bytes`):**
  ```json
  {"ok":true,"region":"tx-central","t":1767312000000}
  ```
- **Legacy Fallback:** if a node returns `404` on `/api/ping` (e.g., running `ae36415` before the ping route lands), the prober falls back transparently to `GET /api/health`.

### Probing & Auto-Selection Algorithm (Client Lobby Startup)
1. Fetch `GET https://play.er33t.com/regions.json` (cached `max-age=60, stale-while-revalidate=300`). Filter to nodes with `status === "active"`.
2. In parallel (`Promise.allSettled`, `AbortSignal.timeout(1500)`), run `warmupSamples: 1` (establishes TCP + TLS 1.3 connection so handshake latency does not skew RTT) followed by `samples: 2` timed `fetch(url, { cache: 'no-store' })` calls using `performance.now()`. Record `minRttMs` per region.
3. Cache `{ regionId, minRttMs, measuredAtMs }` in `sessionStorage['dp3.regionRtt']` (`cacheTtlMs: 300000` = 5 min).
4. **Selection Rule (Zero Fragmentation on Small Lobbies):**
   - Discard unhealthy nodes (timeout, non-200, or `tickRate !== 64`).
   - Find `bestRtt = min(minRttMs)` across healthy active nodes.
   - **Warm-Lobby Bias (`warmBiasMs: 25`):** if any healthy node with `humans >= 1` has `minRttMs <= bestRtt + 25`, select the warmest such node (highest `humans`, tie-break lowest RTT). Otherwise select the lowest-RTT node.
   - **Explicit Override:** URL query `?region=tx-central` (or manual lobby pill selection) bypasses auto-selection immediately and preserves deep-link room joins (`?region=tx-central&room=room-1&map=pbcup`).
   - **1-Click Play:** if the player clicks **Play Now** before probes finish, default immediately to `ohio` (`play.er33t.com`) or cached `sessionStorage` winner — never block the click waiting on a slow node!

---

## 4. Cross-Region Discord Identity & `!dp3 link` Trust Model

### Critical RFC 6265bis Constraint on Live `__Host-dp3`

Live [`apps/server/src/playerIdentity.ts`](../apps/server/src/playerIdentity.ts) (`SESSION_COOKIE = '__Host-dp3'`) sets:
```http
Set-Cookie: __Host-dp3=<43-char-base64url>; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=2592000
```
Per **RFC 6265bis §4.1.3.2**, a `__Host-` prefixed cookie **MUST NOT** include a `Domain=` attribute — compliant browsers silently drop `Set-Cookie: __Host-dp3=...; Domain=.play.er33t.com`.

Because third-party bare-metal VMs (Hades's TX/WI/VA hosts) sit outside the `alexai-prod` trust boundary, we explicitly evaluate both architectures and mandate **Option A**:

### Option A (RECOMMENDED — Mandatory for Third-Party Hosted Hades VMs): Origin-Locked `__Host-dp3` + Short-Lived Signed Regional Join Tickets

`play.er33t.com` (Ohio EC2) remains the **sole** identity authority. `players.json`, `alexai.sock`, and `__Host-dp3` **never leave Ohio EC2**.

```text
[Discord !dp3 link]
   │ (Unix socket 0600, local only)
   ▼
[play.er33t.com (Ohio EC2)]  <── __Host-dp3 (Strict, origin-locked)
   │  1. POST /api/identity/ticket  { "region": "tx-central" }
   │     (Same-origin CSRF checked via sameSite + Sec-Fetch-Site: same-origin)
   │  2. Returns 60s Ed25519-signed ticket (audience-bound to "tx-central", single-use jti)
   ▼
[Browser Client on https://play.er33t.com/]
   │  3. Opens WSS wss://tx.play.er33t.com/ws
   │  4. Sends ticket inside initial JSON `join` payload (NEVER in URL query string!)
   ▼
[tx.play.er33t.com (Hades TX VM)]
   │  5. Verifies Ed25519 signature against cached public JWKS (zero signing secret on VM!)
   │  6. Verifies aud === "tx-central", exp > now, jti not replayed
   │  7. Enforces guest callsign spoofing protection via public-only `protectedKeys.json`
```

1. **Ticket Claims (Compact JWS / JSON + Ed25519 Signature):**
   ```json
   {
     "v": 1,
     "kid": "dp3-id-2027-01",
     "iss": "https://play.er33t.com",
     "aud": "tx-central",
     "sub": "<64-hex sha256('dp3:discord:' + userId)>",
     "name": "[eR33t]Blitz",
     "aliases": ["[eR33t]Blitz", "Blitz"],
     "iat": 1767312000,
     "exp": 1767312060,
     "jti": "<16-byte random base64url>"
   }
   ```
2. **Why Ed25519 Public-Key Verification Beats Shared HMAC (with HMAC Fallback Documented):**
   - With `mode: "ticket-ed25519"`, regional VMs hold **ONLY the public verification keyset** (`GET https://play.er33t.com/.well-known/dp3-identity-jwks.json`, cached with 5-min refresh). Even a full root compromise of a regional VM **cannot forge** a ticket for `[eR33t]Blitz` or any other Discord user, nor read any 30-day session cookie!
   - If an operator temporarily uses `mode: "ticket-hmac-sha256"`, issue a **unique per-region signing secret** (`DP3_TICKET_HMAC_TX`, `DP3_TICKET_HMAC_WI`, `DP3_TICKET_HMAC_VA` — never one shared key across regions!) so revoking one node never impacts other regions.
3. **Key Rotation Protocol (`keyRotationDays: 30`):**
   - Publish new key (`kid: "dp3-id-2027-02"`) to `jwks.json` alongside active key (`dp3-id-2027-01`) for at least 15 minutes (`> 2×` JWKS cache TTL).
   - Switch Ohio EC2 signer to `dp3-id-2027-02`.
   - Retire `dp3-id-2027-01` after `> ticketTtlSec` (60s) + clock skew (30s).
   - Emergency revocation: remove compromised `kid` from `jwks.json` (and per-region HMAC map) immediately.
4. **Guest Spoofing Protection on Regional Nodes (`protectedCallsignsUrl`):**
   - Ohio EC2 publishes a read-only JSON array of **normalized `callsignKey()` SHA-256 digests** (`https://play.er33t.com/.well-known/dp3-protected-keys.json`, containing ONLY salted hashes of reserved `callsignKey` values — ZERO Discord user IDs, ZERO session hashes, ZERO raw callsigns beyond `[eR33t]Blitz`/`Blitz`).
   - Regional nodes reject guest joins whose `callsignKey(name)` matches any reserved digest unless accompanied by a valid signed ticket carrying that account's `name`/`aliases`.
5. **WebSocket `verifyClient` Origin Update (`apps/server/src/index.ts:464`):**
   - On regional nodes, allow WebSocket `Origin` matching `https://play.er33t.com` (the SPA control plane) OR `self.publicOrigin` (e.g. `https://tx.play.er33t.com`), rejecting all other origins.
   - Regional nodes NEVER log raw tickets, cookies, or `Authorization` headers.

### Option B (Alternative — First-Party Clusters Only): Parent-Domain `__Secure-dp3` Cookie

If every regional VM were strictly first-party owned under the exact same trust boundary as Ohio EC2, `SESSION_COOKIE` in `playerIdentity.ts` could be migrated from `__Host-dp3` to `__Secure-dp3` with `Domain=.play.er33t.com; Path=/; HttpOnly; Secure; SameSite=Lax`, paired with a backend session-introspection HMAC call to Ohio.

**Why Option B is NOT Recommended for Third-Party Hosted Hades VMs:**
- Every browser visiting `tx.play.er33t.com` automatically transmits the user's 30-day `__Secure-dp3` session cookie to that VM.
- A compromised subdomain can harvest live 30-day session cookies for `play.er33t.com` and perform subdomain cookie-tossing across `*.play.er33t.com`.
- **Decision:** Keep `__Host-dp3` origin-locked on `play.er33t.com` and use **Option A (`ticket-ed25519`)** for all Hades bare-metal regional nodes.

---

## 5. AlexAI `!dp3` Multi-Region Aggregated `/api/rooms` Contract

AlexAI extends its existing `GET https://play.er33t.com/api/rooms` integration (`DEPLOY-PLAY-ER33T.md` §7) to fan out cleanly across all `active` regions declared in `regions.json`:

1. **Manifest Allowlist:** AlexAI loads `regions.json` (validated against `deploy/regions.schema.json`) and ONLY polls HTTPS endpoints explicitly listed in `regions[].endpoints.rooms` (prevents SSRF).
2. **Parallel Bounded Poll:** `Promise.allSettled` across all `status === "active"` regions with `timeoutMs: 3000` and `Cache-Control: no-store`.
3. **Graceful Partial Degradation (`degradeGracefully: true`):**
   - If a single regional VM is rebooting or unreachable, mark that region `degraded/offline` in the Discord embed footer while still displaying all healthy regions cleanly — never fail the entire `!dp3` card because one VM timed out!
4. **Aggregated Response Model (Internal AlexAI View):**
   ```json
   {
     "ok": true,
     "aggregatedAtMs": 1767312000000,
     "healthyRegions": 3,
     "degradedRegions": 0,
     "totals": { "rooms": 4, "humans": 9, "bots": 23 },
     "quickDropUrl": "https://play.er33t.com/",
     "regions": [
       {
         "id": "ohio",
         "shortCode": "OH",
         "label": "US-East (Ohio)",
         "ok": true,
         "tickRate": 64,
         "humans": 5,
         "bots": 3,
         "rooms": [
           {
             "id": "room-1",
             "mapName": "castle1",
             "mode": "ctf",
             "humanCount": 5,
             "botCount": 3,
             "scores": { "1": 4, "2": 2 },
             "joinUrl": "https://play.er33t.com/?region=ohio&room=room-1&map=castle1"
           }
         ]
       },
       {
         "id": "tx-central",
         "shortCode": "TX",
         "label": "US-Central (Texas)",
         "ok": true,
         "tickRate": 64,
         "humans": 4,
         "bots": 4,
         "rooms": [
           {
             "id": "room-1",
             "mapName": "blitz",
             "mode": "ctf",
             "humanCount": 4,
             "botCount": 4,
             "scores": { "1": 2, "2": 3 },
             "joinUrl": "https://play.er33t.com/?region=tx-central&room=room-1&map=blitz"
           }
         ]
       }
     ]
   }
   ```
5. **Deep-Link Convention:** Always link through `https://play.er33t.com/?region=<id>&room=<roomId>&map=<mapName>` so the player loads the canonical SPA on `play.er33t.com` (where `__Host-dp3` mints their regional join ticket seamlessly in 1 click) before opening the WebSocket to `<id>.play.er33t.com`.

---

## 6. Security Boundaries & Hardening Checklist for Third-Party Hosted VMs (Hades Bare-Metal)

### Strict Secret Isolation Matrix

| Asset / Credential | Ohio Primary (`alexai-prod`) | Hades Regional VM (`tx` / `wi` / `va`) |
| :--- | :--- | :--- |
| AlexAI `.env` (Discord token, OpenAI/Gemini/Grok API keys) | Present (isolated in AlexAI service) | **FORBIDDEN (`allowAlexAiSecrets: false`)** |
| `players.json` & `alexai.sock` (`DP3_IDENTITY_DIR`) | Present (`0700` / `0600`) | **FORBIDDEN (`allowIdentityRegistry: false`)** |
| Identity Ticket Signing Private Key (Ed25519) | Present (`0600`, Ohio only) | **FORBIDDEN** |
| Identity Ticket Public JWKS (`dp3-identity-jwks.json`) | Published | Public read-only fetch only |
| Wildcard `*.play.er33t.com` TLS key | Not needed | **FORBIDDEN (`per-host-cert` only)** |
| Retail `pball/` directory | Read-only (`a-w`) | Read-only (`a-w`), pull-only forced-command rsync |

### OS, Firewall & Systemd Hardening (Apply on TX, WI, VA VMs)

1. **Dedicated Non-Privileged Service Account:** run DP3-Web under `dp3:dp3` (`/usr/sbin/nologin`, zero sudoers access).
2. **Loopback-Only Game Listener:** set `DP3_HOST=127.0.0.1` and `DP3_PORT=27950` in `/etc/dp3/dp3-web.env` (`0600 dp3:dp3`). Never expose port `27950` directly to the public NIC.
3. **Host Firewall (`ufw` / `nftables`):**
   - Default deny inbound.
   - Allow `443/tcp` (HTTPS + HTTP/2 + WSS) and `80/tcp` (ACME HTTP-01 challenge + 301 redirect only).
   - Reserve `443/udp` for future HTTP/3 WebTransport ingress (closed until enabled).
   - Restrict `22/tcp` (SSH key-only, `PasswordAuthentication no`, `PermitRootLogin no`) to operator admin IP / WireGuard / Tailscale mesh.
4. **Systemd Unit Hardening:** match [`deploy/dp3-web.service`](dp3-web.service) identically:
   - `NoNewPrivileges=true`, `PrivateTmp=true`, `PrivateDevices=true`, `ProtectSystem=strict`, `ProtectHome=read-only`, `ProtectKernelTunables=true`, `ProtectKernelModules=true`, `ProtectControlGroups=true`, `RestrictSUIDSGID=true`, `LockPersonality=true`, `ReadOnlyPaths=/var/lib/dp3/pball /opt/dp3-web`, `MemoryMax=1G`, `LimitNOFILE=65536`.
5. **Log Hygiene & Monitoring:**
   - Never log query strings containing tickets, `Cookie` headers, or `/api/identity` payloads.
   - Poll `GET https://<region>.play.er33t.com/api/health` from Ohio EC2 every 60s; alert in `#dev` if `ok !== true`, `tickRate !== 64`, `ticker.tickWorkP99Ms > 6.0`, or `assetDigest` drifts from Ohio.

---

## 7. Canonical Multi-Region Manifest (`regions.json`)

Validated directly against [`deploy/regions.schema.json`](regions.schema.json) by `tests/multiRegionSchema.test.ts`:

```json
{
  "version": 1,
  "controlPlaneOrigin": "https://play.er33t.com",
  "updatedAt": "2027-01-01T23:55:00Z",
  "identity": {
    "mode": "ticket-ed25519",
    "cookieName": "__Host-dp3",
    "cookieDomain": null,
    "issuerOrigin": "https://play.er33t.com",
    "ticketEndpoint": "/api/identity/ticket",
    "jwksUrl": "https://play.er33t.com/.well-known/dp3-identity-jwks.json",
    "protectedCallsignsUrl": "https://play.er33t.com/.well-known/dp3-protected-keys.json",
    "ticketTtlSec": 60,
    "keyRotationDays": 30,
    "activeKeyId": "dp3-id-2027-01"
  },
  "probe": {
    "endpoint": "/api/ping",
    "fallbackEndpoint": "/api/health",
    "samples": 2,
    "warmupSamples": 1,
    "timeoutMs": 1500,
    "cacheTtlMs": 300000,
    "warmBiasMs": 25
  },
  "aggregation": {
    "roomsEndpoint": "/api/rooms",
    "liveStatusEndpoint": "/api/live-status",
    "timeoutMs": 3000,
    "degradeGracefully": true
  },
  "regions": [
    {
      "id": "ohio",
      "label": "US-East (Ohio)",
      "shortCode": "OH",
      "role": "primary",
      "provider": "ec2-primary",
      "status": "active",
      "location": { "city": "Columbus", "state": "OH", "country": "US", "lat": 39.9612, "lon": -82.9988 },
      "endpoints": {
        "origin": "https://play.er33t.com",
        "ws": "wss://play.er33t.com/ws",
        "ping": "https://play.er33t.com/api/ping",
        "health": "https://play.er33t.com/api/health",
        "rooms": "https://play.er33t.com/api/rooms"
      },
      "assets": {
        "pballSyncMode": "local-staging",
        "readOnlyMount": true,
        "cacheBakedLocally": true
      },
      "capacity": {
        "targetTickRate": 64,
        "maxRooms": 12,
        "maxPlayersPerRoom": 8
      },
      "security": {
        "allowAlexAiSecrets": false,
        "allowIdentityRegistry": true,
        "tlsMode": "per-host-cert",
        "loopbackOnlyGamePort": true,
        "systemdHardened": true
      }
    },
    {
      "id": "tx-central",
      "label": "US-Central (Texas)",
      "shortCode": "TX",
      "role": "regional",
      "provider": "bare-metal-partner",
      "status": "active",
      "location": { "city": "Dallas", "state": "TX", "country": "US", "lat": 32.7767, "lon": -96.797 },
      "endpoints": {
        "origin": "https://tx.play.er33t.com",
        "ws": "wss://tx.play.er33t.com/ws",
        "ping": "https://tx.play.er33t.com/api/ping",
        "health": "https://tx.play.er33t.com/api/health",
        "rooms": "https://tx.play.er33t.com/api/rooms"
      },
      "assets": {
        "pballSyncMode": "rsync-pull-only",
        "readOnlyMount": true,
        "cacheBakedLocally": true
      },
      "capacity": {
        "targetTickRate": 64,
        "maxRooms": 16,
        "maxPlayersPerRoom": 8
      },
      "security": {
        "allowAlexAiSecrets": false,
        "allowIdentityRegistry": false,
        "tlsMode": "per-host-cert",
        "loopbackOnlyGamePort": true,
        "systemdHardened": true
      }
    },
    {
      "id": "wi-midwest",
      "label": "US-Midwest (Wisconsin)",
      "shortCode": "WI",
      "role": "regional",
      "provider": "bare-metal-partner",
      "status": "active",
      "location": { "city": "Milwaukee", "state": "WI", "country": "US", "lat": 43.0389, "lon": -87.9065 },
      "endpoints": {
        "origin": "https://wi.play.er33t.com",
        "ws": "wss://wi.play.er33t.com/ws",
        "ping": "https://wi.play.er33t.com/api/ping",
        "health": "https://wi.play.er33t.com/api/health",
        "rooms": "https://wi.play.er33t.com/api/rooms"
      },
      "assets": {
        "pballSyncMode": "rsync-pull-only",
        "readOnlyMount": true,
        "cacheBakedLocally": true
      },
      "capacity": {
        "targetTickRate": 64,
        "maxRooms": 16,
        "maxPlayersPerRoom": 8
      },
      "security": {
        "allowAlexAiSecrets": false,
        "allowIdentityRegistry": false,
        "tlsMode": "per-host-cert",
        "loopbackOnlyGamePort": true,
        "systemdHardened": true
      }
    },
    {
      "id": "va-east",
      "label": "US-East (Virginia)",
      "shortCode": "VA",
      "role": "regional",
      "provider": "bare-metal-partner",
      "status": "planned",
      "location": { "city": "Ashburn", "state": "VA", "country": "US", "lat": 39.0438, "lon": -77.4874 },
      "endpoints": {
        "origin": "https://va.play.er33t.com",
        "ws": "wss://va.play.er33t.com/ws",
        "ping": "https://va.play.er33t.com/api/ping",
        "health": "https://va.play.er33t.com/api/health",
        "rooms": "https://va.play.er33t.com/api/rooms"
      },
      "assets": {
        "pballSyncMode": "rsync-pull-only",
        "readOnlyMount": true,
        "cacheBakedLocally": true
      },
      "capacity": {
        "targetTickRate": 64,
        "maxRooms": 16,
        "maxPlayersPerRoom": 8
      },
      "security": {
        "allowAlexAiSecrets": false,
        "allowIdentityRegistry": false,
        "tlsMode": "per-host-cert",
        "loopbackOnlyGamePort": true,
        "systemdHardened": true
      }
    }
  ]
}
```
