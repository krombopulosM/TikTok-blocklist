# Harbor

A self-hosted cloud download manager. Paste a magnet link, a URL or drop a `.torrent` / `.nzb`
file; Harbor fetches it on the server and you stream or download the result from anywhere.

No build step, no external services, no telemetry, no third-party assets. One Node process and a
SQLite file.

```bash
cd harbor
npm ci
npm start            # http://127.0.0.1:8080 — the first account you create is the administrator
npm test             # unit + end-to-end tests (real torrent swarm, mock Usenet server)
```

Requires Node.js 22.13 or newer. With Docker: `docker compose up -d --build`.

## What it does

| Area | Features |
| --- | --- |
| **Torrents** | Magnet links, info-hashes, `.torrent` files or URLs. Per-file selection (before or during a download), sequential or rarest-first piece order, extra trackers, seeding policy per torrent (off / ratio / time / whichever first). |
| **Usenet** | NZB files or URLs through your own provider. Pooled TLS connections, yEnc decoding, out-of-order segment writes, pause/resume. |
| **Web downloads** | Any http(s) URL. Resume, retries with back-off, per-download speed limit, custom request headers, SHA-256 verification, file-name override. |
| **Instant downloads** | Content is stored once per info-hash. If it is already on the server, adding it completes immediately. A cache-check API and badge show this before you add. |
| **Queue** | Per-user simultaneous-download slots, three priority levels, scheduled start times, force-start, bulk actions. |
| **Streaming & delivery** | In-browser player, HTTP range requests, zip-on-the-fly for whole downloads, read-only WebDAV mount (`/dav/`) for Infuse, VLC, Kodi, rclone. |
| **Share links** | Unguessable links that work without signing in, with expiry, download limits and lock-to-first-device. |
| **Automation** | RSS feeds with include/exclude regex filters and preview; Torznab/Newznab indexer search (Prowlarr, Jackett); webhook notifications. |
| **API** | Everything in the UI is a JSON REST call. Scoped (read-only / read-write) bearer tokens. Live progress over server-sent events. |
| **Admin** | Registration modes (open / invite / closed), storage quotas and slot limits per user, global torrent speed limits, seeding cap, invites. |

## Security and privacy

- **Passwords** are hashed with scrypt (N=32768). Sign-in is rate-limited per account and per address.
- **Two-factor authentication** (TOTP) with replay protection and single-use recovery codes.
- **Sessions** are random 256-bit tokens stored only as SHA-256 hashes, in `HttpOnly; SameSite=Strict`
  cookies. You can see and revoke every session.
- **API tokens** and **share links** are also stored only as hashes — they are shown once.
  Tokens cannot change passwords, 2FA, sessions or settings.
- **CSRF**: cookie-authenticated writes require a custom header that browsers never send cross-site.
- **Strict Content-Security-Policy** (no inline script or style, no third-party origins) plus the usual
  hardening headers. Downloaded files are always served with `CSP: sandbox` and `nosniff`, and only
  passive media types may render inline, so a hostile file cannot run script in Harbor's origin.
- **SSRF protection**: every outbound request (web downloads, feeds, webhooks, torrent-file URLs,
  Usenet hosts) is refused if it targets a loopback, private, link-local or otherwise internal
  address — checked on every redirect hop and again at DNS resolution so a name cannot rebind.
  Torrent web seeds are off by default for the same reason.
- **Secrets at rest** — Usenet passwords, indexer API keys, custom request headers and TOTP seeds —
  are encrypted with AES-256-GCM.
- **No IP logging by default.** IP addresses are stored only if a user opts in, and opting out erases
  what was stored. Device-locked share links keep a keyed hash, never the address.
- **Private downloads** are never revealed to other users through cache checks.
- **Forget the source**: optionally erase the magnet link / URL when a download finishes.
- **Retention**: auto-delete finished downloads after N days, per account or per download.
- **Activity log** visible only to the account owner; **data export**; **account deletion** that
  removes every file immediately.
- Administrators manage accounts and limits but have no UI or API to browse other users' downloads.
  (Whoever operates the machine can of course read its disk.)
- No email address is needed to register.

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` / `HOST` | `8080` / `127.0.0.1` | Listen address. Use `HOST=0.0.0.0` in a container. |
| `HARBOR_DATA` | `./data` | Database, encryption key and downloaded files. |
| `HARBOR_SECRET` | generated file | Derive the at-rest encryption key from this instead of `data/secret.key`. |
| `HARBOR_TRUST_PROXY` | off | Set to `1` behind a reverse proxy that sets `X-Forwarded-For` / `-Proto`. |
| `HARBOR_ALLOW_PRIVATE_URLS` | off | Set to `1` to allow downloads from private/LAN addresses (single-user home setups). |
| `HARBOR_TORRENT_PORT` | random | Fixed incoming BitTorrent port. |
| `HARBOR_TORRENT_DHT` | on | Set to `0` to disable the DHT. |
| `HARBOR_TORRENT_UPNP` | off | Set to `1` to map the torrent port with UPnP/NAT-PMP. |
| `HARBOR_TORRENT_WEBSEEDS` | off | Set to `1` to allow HTTP web seeds listed inside torrents. |

Serve it over HTTPS (a reverse proxy such as Caddy does this in two lines); cookies then get the
`Secure` flag and HSTS is sent automatically.

## Known limits

- Usenet downloads are not par2-repaired or unpacked; an incomplete post is reported as failed.
- Torrent speed limits are global (set by the admin), not per torrent. Web and Usenet limits are per download.
- BitTorrent v2-only torrents are not supported (v1 and hybrid are).
- The in-browser player plays what the browser can decode; for other formats use a share link or WebDAV in a media player.
- File-hoster "premium link" unrestricting is not included — web downloads fetch direct URLs.
- You are responsible for what you download and for complying with the law where you run this.

## Layout

```
server/   core.js (config, db, crypto)  auth.js  net.js (SSRF-guarded HTTP)  http.js (router, file serving)
          engine.js (queue)  torrent.js  web.js  usenet.js  automation.js (feeds, search)  webdav.js  index.js (routes)
public/   index.html  app.css  ui.js  app.js  pages.js      — plain ES modules, no bundler
test/     unit.test.js  e2e.test.js
```
