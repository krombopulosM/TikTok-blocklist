// Secondary pages: search, feeds, links, integrations, settings, security, admin.
import { html, render, $, icon, S, api, attempt, reloadMe, bytes, ago, when, toast, copy, dialog, confirmBox, on } from './ui.js'

const head = (title, sub) => html`<div class="head"><div><h1>${title}</h1>${sub ? html`<p class="muted small">${sub}</p>` : ''}</div></div>`
const opt = (v, l, cur) => html`<option value="${v}" ${String(cur) === String(v) ? 'selected' : ''}>${l}</option>`
const check = (name, on_, title, hint) => html`<label class="check"><input type="checkbox" name="${name}" ${on_ ? 'checked' : ''}><span><b>${title}</b><span class="hint">${hint}</span></span></label>`

// ======================= search =======================
let lastSearch = { q: '', results: null, errors: [] }
function search (main) {
  const ix = S.me.settings.indexers
  render(main, html`
    ${head('Search', 'Searches the Torznab / Newznab indexers you have connected. Queries go only to those indexers.')}
    ${!ix.length ? html`<div class="card"><div class="empty">${icon('search')}<b>No indexers connected</b>
      <span>Connect Jackett, Prowlarr or any Torznab/Newznab endpoint to search from here.</span><a class="btn primary" href="#/settings">Open settings</a></div></div>` : html`
    <form class="toolbar" data-form="search">
      <input type="search" name="q" class="grow" placeholder="Search your indexers…" value="${lastSearch.q}" required minlength="2" autofocus>
      <select name="indexer"><option value="">All indexers</option>${ix.map(i => opt(i.name, i.name, ''))}</select>
      <button class="btn primary" type="submit">${icon('search')}Search</button>
    </form>
    <div id="results"></div>`}`)
  if (lastSearch.results) showResults()
}
function showResults () {
  const el = $('#results')
  if (!el) return
  const { results, errors } = lastSearch
  render(el, html`
    ${errors.map(e => html`<p class="notice warn">${e}</p><br>`)}
    ${!results.length ? html`<div class="card"><div class="empty">${icon('search')}<b>No results</b><span>Try fewer or different words.</span></div></div>` : html`
    <div class="card"><div class="scrollx"><table class="table">
      <thead><tr><th>Title</th><th class="r">Size</th><th class="r">Seeders</th><th>Indexer</th><th></th></tr></thead>
      <tbody>${results.map((r, i) => html`<tr>
        <td class="t">${r.title} ${r.cached ? html`<span class="badge flash" title="Already on the server">${icon('bolt')}instant</span>` : ''}</td>
        <td class="r num">${r.size ? bytes(r.size) : '—'}</td>
        <td class="r num">${r.seeders ?? '—'}</td>
        <td>${r.indexer}</td>
        <td class="r"><button class="btn sm primary" data-act="search-add" data-i="${i}">${icon('plus')}Add</button></td>
      </tr>`)}</tbody></table></div></div>`}`)
}
on('form:search', async d => {
  render($('#results'), html`<p class="muted">Searching…</p>`)
  lastSearch = { q: d.q, results: [], errors: [] }
  try { Object.assign(lastSearch, await api('GET', `/api/search?q=${encodeURIComponent(d.q)}&indexer=${encodeURIComponent(d.indexer)}`)) } catch (e) { lastSearch.errors = [e.message] }
  showResults()
})
on('search-add', async el => {
  const r = lastSearch.results[Number(el.dataset.i)]
  el.disabled = true
  const ok = await attempt(() => api('POST', '/api/items', { source: r.link, kind: r.kind }), `Added "${r.title.slice(0, 60)}"`)
  if (!ok) el.disabled = false
})

// ======================= feeds =======================
async function feeds (main) {
  render(main, html`${head('Feeds', 'Watch RSS feeds and add matching releases automatically.')}<div id="feeds" class="stack"><p class="muted">Loading…</p></div>`)
  const list = await api('GET', '/api/feeds')
  render($('#feeds'), html`
    ${list.map(f => html`<div class="card" data-feed="${f.id}">
      <div class="rowx"><h2 class="grow">${f.name}</h2>
        <span class="badge ${f.enabled ? 'ok' : ''}">${f.enabled ? 'Active' : 'Paused'}</span>
        <button class="btn sm" data-act="feed-run">${icon('retry')}Check now</button>
        <button class="btn sm" data-act="feed-toggle" data-on="${f.enabled}">${f.enabled ? 'Pause' : 'Enable'}</button>
        <button class="btn sm danger" data-act="feed-delete">${icon('trash')}</button></div>
      <p class="muted small mono">${f.url}</p>
      <p class="small">Every ${f.interval_min} min · type ${f.kind} · ${f.include ? html`must match <code>${f.include}</code>` : 'no include filter'}${f.exclude ? html` · must not match <code>${f.exclude}</code>` : ''}</p>
      <p class="muted small">Last checked ${ago(f.last_checked)} · ${f.matched} added so far ${f.last_error ? html`· <span class="err">${f.last_error}</span>` : ''}</p>
    </div>`)}
    <div class="card"><h2>Add a feed</h2><p class="muted small">Filters are case-insensitive regular expressions matched against each title. A feed with no include filter only picks up items published after you add it.</p>
      <form class="form" data-form="feed">
        <div class="cols"><label class="field">Name<input type="text" name="name" maxlength="80" placeholder="Linux ISOs"></label>
          <label class="field">Feed URL<input type="url" name="url" required placeholder="https://example.org/rss"></label></div>
        <div class="cols">
          <label class="field">Must match<input type="text" name="include" class="mono" placeholder="ubuntu.*(lts|server)"></label>
          <label class="field">Must not match<input type="text" name="exclude" class="mono" placeholder="beta|rc\\d"></label>
        </div>
        <div class="cols">
          <label class="field">Treat items as<select name="kind">${opt('auto', 'Detect automatically', 'auto')}${opt('torrent', 'Torrents', '')}${opt('usenet', 'Usenet (NZB)', '')}${opt('web', 'Web downloads', '')}</select></label>
          <label class="field">Check every (minutes)<input type="number" name="intervalMin" min="5" value="30"></label>
        </div>
        <div class="end"><button class="btn" type="button" data-act="feed-preview">Preview matches</button><button class="btn primary" type="submit">${icon('plus')}Add feed</button></div>
        <div id="feed-preview"></div>
      </form></div>`)
}
const feedId = el => el.closest('[data-feed]').dataset.feed
const feedForm = () => Object.fromEntries(new FormData($('form[data-form=feed]')))
on('form:feed', async d => { await api('POST', '/api/feeds', { ...d, intervalMin: Number(d.intervalMin) }); toast('Feed added'); feeds($('#main')) })
on('feed-preview', async () => {
  const d = feedForm()
  const el = $('#feed-preview')
  render(el, html`<p class="muted small">Fetching…</p>`)
  try {
    const hits = await api('POST', '/api/feeds/preview', d)
    render(el, hits.length ? html`<div class="files">${hits.map(h => html`<div class="file"><div class="p">${h.title}</div><span class="sz">${h.size ? bytes(h.size) : ''}</span></div>`)}</div>` : html`<p class="notice warn">The feed loaded, but nothing in it matches these filters right now.</p>`)
  } catch (e) { render(el, html`<p class="err">${e.message}</p>`) }
})
on('feed-run', async el => { const r = await attempt(() => api('POST', `/api/feeds/${feedId(el)}/run`, {})); if (r) { toast(`${r.matched} matched, ${r.added} added`); feeds($('#main')) } })
on('feed-toggle', async el => { await attempt(() => api('PUT', `/api/feeds/${feedId(el)}`, { enabled: el.dataset.on !== '1' })); feeds($('#main')) })
on('feed-delete', async el => { if (await confirmBox('Delete this feed?', 'Downloads it already added are kept.', { ok: 'Delete' })) { await attempt(() => api('DELETE', `/api/feeds/${feedId(el)}`)); feeds($('#main')) } })

// ======================= links =======================
async function links (main) {
  render(main, html`${head('Share links', 'Every link that works without signing in. Revoke any of them instantly.')}<div id="links"><p class="muted">Loading…</p></div>`)
  const list = await api('GET', '/api/links')
  render($('#links'), !list.length ? html`<div class="card"><div class="empty">${icon('link')}<b>No active links</b><span>Open a finished download and use the Share tab to create one.</span></div></div>` : html`
    <div class="card"><div class="scrollx"><table class="table"><thead><tr><th>File</th><th>Expires</th><th class="r">Used</th><th>Lock</th><th></th></tr></thead>
    <tbody>${list.map(l => html`<tr data-link="${l.id}">
      <td class="t">${l.label}${l.file_index === null ? html` <span class="badge">zip</span>` : ''}<div class="muted small">${l.item_name} · created ${ago(l.created_at)}</div></td>
      <td>${l.expires_at ? ago(l.expires_at) : 'Never'}</td><td class="r num">${l.uses}${l.max_uses ? ' / ' + l.max_uses : ''}</td>
      <td>${l.ip_locked ? 'First device' : '—'}</td>
      <td class="r"><button class="btn sm danger" data-act="link-revoke">Revoke</button></td></tr>`)}</tbody></table></div></div>`)
}

// ======================= integrations =======================
async function integrations (main) {
  const s = S.me.settings
  const dav = location.origin + '/dav/'
  render(main, html`${head('Connect', 'Use Harbor from scripts, media players and other apps.')}
    <div class="stack">
    <div class="card"><h2>API tokens</h2><p class="muted small">Tokens act as you over the REST API and WebDAV. Read-only tokens can list and download but never change anything. Tokens cannot touch passwords, 2FA or sessions.</p>
      <div id="tokens"></div><br>
      <form class="rowx" data-form="token">
        <input type="text" name="name" placeholder="Token name, e.g. Kodi" required maxlength="60" class="grow">
        <select name="scope">${opt('read', 'Read-only', 'read')}${opt('write', 'Read & write', '')}</select>
        <select name="days">${opt(30, '30 days', '')}${opt(90, '90 days', 90)}${opt(365, '1 year', '')}${opt(0, 'No expiry', '')}</select>
        <button class="btn primary" type="submit">${icon('plus')}Create</button>
      </form><div id="new-token"></div></div>
    <div class="card"><h2>WebDAV</h2><p class="muted small">Mount finished downloads as a read-only drive in Infuse, VLC, Kodi, rclone, Finder or Explorer.</p>
      <dl class="kv"><dt>Address</dt><dd><code>${dav}</code> <button class="btn sm" data-act="copy" data-v="${dav}">${icon('copy')}Copy</button></dd>
        <dt>Username</dt><dd>anything (e.g. <code>${S.me.user.username}</code>)</dd><dt>Password</dt><dd>an API token (read-only is enough)</dd></dl></div>
    <div class="card"><h2>Webhook notifications</h2><p class="muted small">Harbor POSTs a small JSON message when a download finishes or fails. Works with Discord, Slack-compatible endpoints, ntfy, Home Assistant and similar.</p>
      <form class="form" data-form="webhook">
        <label class="field">Webhook URL<input type="url" name="webhookUrl" value="${s.webhookUrl}" placeholder="https://…"></label>
        <div class="rowx"><label class="check"><input type="checkbox" name="completed" ${s.webhookEvents.includes('completed') ? 'checked' : ''}><span>Completed</span></label>
          <label class="check"><input type="checkbox" name="error" ${s.webhookEvents.includes('error') ? 'checked' : ''}><span>Failed</span></label>
          <span class="grow"></span><button class="btn primary" type="submit">Save</button></div>
      </form></div>
    <div class="card"><h2>REST API quick reference</h2><p class="muted small">Send <code>Authorization: Bearer &lt;token&gt;</code>. All bodies and responses are JSON.</p>
<pre>GET    /api/items                    list downloads
POST   /api/items                    { "source": "magnet:… | https://…", "options": { … } }
                                     { "file": { "name": "x.torrent", "data": "&lt;base64&gt;" } }
GET    /api/items/:id                details + files
PATCH  /api/items/:id                { "files": [0,2], "priority": 1, "options": { "seedMode": "none" } }
POST   /api/items/:id/action         { "action": "pause | resume | force | stopSeeding" }
DELETE /api/items/:id
GET    /api/items/:id/file/:index    download / stream a file (Range supported)
GET    /api/items/:id/zip            everything as one zip
POST   /api/items/:id/links          { "file": 0, "expiresHours": 24, "maxUses": 0, "ipLock": false }
POST   /api/cache/check              { "hashes": ["&lt;40-hex info-hash&gt;", …] }
GET    /api/search?q=…               search connected indexers
GET    /api/events                   server-sent events with live progress</pre></div></div>`)
  loadTokens()
}
async function loadTokens () {
  const list = await api('GET', '/api/account/tokens')
  render($('#tokens'), !list.length ? html`<p class="muted small">No tokens yet.</p>` : html`<div class="files">${list.map(t => html`<div class="file" data-token="${t.id}">
    <div class="p"><b>${t.name}</b> <span class="badge">${t.scope === 'write' ? 'read & write' : 'read-only'}</span>
      <div class="muted small"><span class="mono">${t.prefix}…</span> · last used ${ago(t.last_used)} · ${t.expires_at ? 'expires ' + ago(t.expires_at) : 'no expiry'}</div></div>
    <button class="btn sm danger" data-act="token-revoke">Revoke</button></div>`)}</div>`)
}
on('form:token', async (d, form) => {
  const r = await api('POST', '/api/account/tokens', { name: d.name, scope: d.scope, days: Number(d.days) })
  render($('#new-token'), html`<br><div class="secret"><code class="grow">${r.token}</code><button class="btn sm" data-act="copy" data-v="${r.token}">${icon('copy')}Copy</button></div><p class="hint">Copy it now — only a hash is stored, so it cannot be shown again.</p>`)
  form.reset()
  loadTokens()
})
on('token-revoke', async el => { await attempt(() => api('DELETE', '/api/account/tokens/' + el.closest('[data-token]').dataset.token), 'Token revoked'); loadTokens() })
on('form:webhook', async d => {
  await api('PUT', '/api/account/settings', { webhookUrl: d.webhookUrl, webhookEvents: ['completed', 'error'].filter(k => d[k]) })
  await reloadMe(); toast('Saved')
})

// ======================= settings =======================
function settings (main) {
  const s = S.me.settings
  render(main, html`${head('Settings', 'Defaults for new downloads. Every one of these can be overridden per download.')}
    <div class="stack">
    <form class="card form" data-form="defaults"><h2>Download defaults</h2>
      <h3>Torrents</h3>
      <div class="cols">
        <label class="field">Seeding<select name="seedMode">${opt('none', "Don't seed", s.seedMode)}${opt('ratio', 'Seed to ratio', s.seedMode)}${opt('time', 'Seed for time', s.seedMode)}${opt('either', 'Ratio or time, whichever first', s.seedMode)}</select></label>
        <label class="field">Target ratio<input type="number" name="seedRatio" min="0" max="100" step="0.1" value="${s.seedRatio}"></label>
        <label class="field">Seed time (minutes)<input type="number" name="seedMinutes" min="0" value="${s.seedMinutes}"></label>
      </div>
      ${check('selectFirst', s.selectFirst, 'Always let me choose files first', 'Multi-file torrents wait for your selection before downloading.')}
      ${check('sequential', s.sequential, 'Download pieces in order', 'Slightly slower in sparse swarms, but files become playable sooner.')}
      <h3>Web &amp; Usenet</h3>
      <label class="field">Default speed limit for web downloads (KB/s) <span class="hint">0 = unlimited</span><input type="number" name="webSpeedLimit" min="0" value="${Math.round(s.webSpeedLimit / 1024)}"></label>
      <h3>Retention</h3>
      <label class="field">Auto-delete finished downloads after (days) <span class="hint">0 keeps them until you delete them</span><input type="number" name="retentionDays" min="0" value="${s.retentionDays}"></label>
      <div class="end"><button class="btn primary" type="submit">Save defaults</button></div>
    </form>

    <form class="card form" data-form="privacy"><h2>Privacy</h2>
      ${check('privateByDefault', s.privateByDefault, 'Make new downloads private', 'Other users can never learn from a cache check that your content is on this server.')}
      ${check('scrubSource', s.scrubSource, 'Forget where downloads came from', 'Erase the magnet link or URL from the database as soon as a download finishes.')}
      ${check('logIp', s.logIp, 'Record IP addresses in my sessions and activity log', 'Off by default. Useful for spotting unfamiliar sign-ins; turning it off also erases addresses already stored.')}
      <div class="end"><button class="btn primary" type="submit">Save privacy settings</button></div>
    </form>

    <div class="card"><h2>Usenet provider</h2><p class="muted small">Needed for NZB downloads. Your password is encrypted at rest and never sent back to the browser.</p>
      <form class="form" data-form="usenet">
        <div class="cols"><label class="field">Host<input type="text" name="host" value="${s.usenet[0]?.host || ''}" placeholder="news.example.com"></label>
          <label class="field">Port<input type="number" name="port" value="${s.usenet[0]?.port || 563}" min="1" max="65535"></label>
          <label class="field">Connections<input type="number" name="connections" value="${s.usenet[0]?.connections || 8}" min="1" max="30"></label></div>
        <div class="cols"><label class="field">Username<input type="text" name="user" value="${s.usenet[0]?.user || ''}" autocomplete="off"></label>
          <label class="field">Password<input type="password" name="pass" autocomplete="new-password" placeholder="${s.usenet[0]?.hasPass ? '•••••••• (unchanged)' : ''}"></label></div>
        ${check('tls', s.usenet[0]?.tls !== false, 'Use TLS', 'Strongly recommended — without it your provider login travels in clear text.')}
        <div class="end">${s.usenet.length ? html`<button class="btn danger" type="button" data-act="usenet-remove">Remove</button>` : ''}<button class="btn primary" type="submit">Save provider</button></div>
      </form></div>

    <div class="card"><h2>Search indexers</h2><p class="muted small">Torznab (torrents) or Newznab (Usenet) endpoints, such as those from Prowlarr or Jackett. API keys are encrypted at rest.</p>
      ${s.indexers.length ? html`<div class="files">${s.indexers.map(ix => html`<div class="file" data-ix="${ix.name}"><div class="p"><b>${ix.name}</b> <span class="badge">${ix.type}</span><div class="muted small mono">${ix.url}</div></div>
        <button class="btn sm danger" data-act="indexer-remove">Remove</button></div>`)}</div><br>` : ''}
      <form class="form" data-form="indexer">
        <div class="cols"><label class="field">Name<input type="text" name="name" required maxlength="40"></label>
          <label class="field">Type<select name="type">${opt('torznab', 'Torznab', 'torznab')}${opt('newznab', 'Newznab', '')}</select></label></div>
        <label class="field">API URL<input type="url" name="url" required placeholder="https://prowlarr.example.com/1/api"></label>
        <label class="field">API key<input type="password" name="apikey" autocomplete="off"></label>
        <div class="end"><button class="btn primary" type="submit">${icon('plus')}Add indexer</button></div>
      </form></div>
    </div>`)
}
const saveSettings = async (patch, msg = 'Saved') => { await api('PUT', '/api/account/settings', patch); await reloadMe(); toast(msg) }
const keepSecrets = list => list.map(({ hasKey, hasPass, ...x }) => x)
on('form:defaults', d => saveSettings({
  seedMode: d.seedMode, seedRatio: Number(d.seedRatio), seedMinutes: Number(d.seedMinutes), selectFirst: d.selectFirst, sequential: d.sequential,
  webSpeedLimit: Number(d.webSpeedLimit) * 1024, retentionDays: Number(d.retentionDays)
}))
on('form:privacy', d => saveSettings({ privateByDefault: d.privateByDefault, scrubSource: d.scrubSource, logIp: d.logIp }))
on('form:usenet', async d => {
  if (!d.host) throw new Error('Enter the provider host name')
  await saveSettings({ usenet: [{ host: d.host, port: Number(d.port), connections: Number(d.connections), user: d.user, pass: d.pass, tls: d.tls }] }, 'Provider saved')
  settings($('#main'))
})
on('usenet-remove', async () => { await attempt(() => saveSettings({ usenet: [] }, 'Provider removed')); settings($('#main')) })
on('form:indexer', async d => { await saveSettings({ indexers: [...keepSecrets(S.me.settings.indexers), d] }, 'Indexer added'); settings($('#main')) })
on('indexer-remove', async el => {
  const name = el.closest('[data-ix]').dataset.ix
  await attempt(() => saveSettings({ indexers: keepSecrets(S.me.settings.indexers.filter(i => i.name !== name)) }, 'Indexer removed'))
  settings($('#main'))
})

// ======================= security =======================
async function security (main) {
  const u = S.me.user
  render(main, html`${head('Security', 'Protect your account and see everything that has happened on it.')}
    <div class="stack">
    <div class="grid2">
      <form class="card form" data-form="password"><h2>Password</h2>
        <input type="text" name="username" value="${u.username}" autocomplete="username" class="hide">
        <label class="field">Current password<input type="password" name="current" autocomplete="current-password" required></label>
        <label class="field">New password<input type="password" name="next" autocomplete="new-password" required minlength="10"></label>
        <p class="hint">Changing it signs out every other session.</p>
        <div class="end"><button class="btn primary" type="submit">Change password</button></div>
      </form>
      <div class="card"><h2>Two-factor authentication</h2>
        <div id="totp">${u.totpEnabled ? html`
          <p class="rowx"><span class="badge ok">${icon('shield')}On</span><span class="muted small">A code from your authenticator app is required at sign-in.</span></p><br>
          <button class="btn danger" data-act="totp-disable">Turn off</button>` : html`
          <p class="muted small">Add a second step at sign-in with any authenticator app (Aegis, 2FAS, Google Authenticator, 1Password…).</p><br>
          <button class="btn primary" data-act="totp-setup">${icon('shield')}Set up</button>`}</div>
      </div>
    </div>
    <div class="card"><div class="rowx"><h2 class="grow">Signed-in sessions</h2><button class="btn sm danger" data-act="session-revoke" data-id="others">Sign out all others</button></div><br><div id="sessions"></div></div>
    <div class="card"><div class="rowx"><h2 class="grow">Activity log</h2><button class="btn sm" data-act="audit-clear">Clear log</button></div>
      <p class="muted small">Security-relevant events on your account. Only you can see this.</p><div id="audit"></div></div>
    <div class="card"><h2>Your data</h2><p class="muted small">Download everything Harbor stores about you, or erase your account and all of its files permanently.</p>
      <div class="rowx"><a class="btn" href="/api/account/export">${icon('download')}Export my data</a><button class="btn danger" data-act="account-delete">${icon('trash')}Delete my account</button></div></div>
    </div>`)
  const [sessions, audit] = await Promise.all([api('GET', '/api/account/sessions'), api('GET', '/api/account/audit')])
  render($('#sessions'), html`<div class="files">${sessions.map(s => html`<div class="file">
    <div class="p">${uaLabel(s.ua)} ${s.current ? html`<span class="badge ok">this device</span>` : ''}
      <div class="muted small">signed in ${ago(s.created_at)} · active ${ago(s.last_seen)}${s.ip ? ' · ' + s.ip : ''}</div></div>
    ${s.current ? '' : html`<button class="btn sm danger" data-act="session-revoke" data-id="${s.id}">Sign out</button>`}</div>`)}</div>`)
  render($('#audit'), !audit.length ? html`<p class="muted small">Nothing recorded.</p>` : html`<div class="scrollx"><table class="table"><thead><tr><th>When</th><th>Event</th><th>Detail</th>${S.me.settings.logIp ? html`<th>IP</th>` : ''}</tr></thead>
    <tbody>${audit.map(a => html`<tr><td class="num">${when(a.ts)}</td><td><code>${a.action}</code></td><td class="t">${a.detail}</td>${S.me.settings.logIp ? html`<td class="mono">${a.ip || '—'}</td>` : ''}</tr>`)}</tbody></table></div>`)
}
function uaLabel (ua) {
  if (!ua) return 'Unknown device'
  const b = /Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : ua.split('/')[0].slice(0, 30)
  const os = /Windows/.test(ua) ? 'Windows' : /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iOS' : /Mac OS X/.test(ua) ? 'macOS' : /Linux/.test(ua) ? 'Linux' : ''
  return os ? `${b} on ${os}` : b
}
on('form:password', async (d, form) => { await api('POST', '/api/account/password', { current: d.current, next: d.next }); form.reset(); toast('Password changed'); security($('#main')) })
on('totp-setup', async () => {
  const r = await attempt(() => api('POST', '/api/account/totp/setup', {}))
  if (!r) return
  render($('#totp'), html`<form class="form" data-form="totp-enable">
    <p class="small">Scan this with your authenticator app, or enter the key by hand.</p>
    <img src="${r.qr}" width="180" height="180" alt="QR code for authenticator setup">
    <div class="secret"><code class="grow">${r.secret}</code><button class="btn sm" type="button" data-act="copy" data-v="${r.secret}">${icon('copy')}</button></div>
    <label class="field">Enter the 6-digit code to confirm<input type="text" name="code" inputmode="numeric" autocomplete="one-time-code" required pattern="[0-9 ]{6,7}"></label>
    <div class="end"><button class="btn primary" type="submit">Turn on</button></div></form>`)
})
on('form:totp-enable', async d => {
  const r = await api('POST', '/api/account/totp/enable', { code: d.code })
  await reloadMe()
  dialog(html`<div class="db"><h2>Save your recovery codes</h2>
    <p class="muted">Each code works once if you lose your authenticator. They will not be shown again.</p>
    <div class="codes">${r.recoveryCodes.map(c => html`<code>${c}</code>`)}</div>
    <div class="end"><button class="btn" data-act="copy" data-v="${r.recoveryCodes.join('\n')}">${icon('copy')}Copy all</button><button class="btn primary" data-act="close-dialog">I saved them</button></div></div>`)
  security($('#main'))
})
on('totp-disable', async () => {
  const pw = await confirmBox('Turn off two-factor authentication?', 'Enter your password to confirm.', { ok: 'Turn off', input: { type: 'password', placeholder: 'Password', autocomplete: 'current-password' } })
  if (!pw) return
  if (await attempt(() => api('POST', '/api/account/totp/disable', { password: pw }), 'Two-factor authentication is off')) { await reloadMe(); security($('#main')) }
})
on('session-revoke', async el => { await attempt(() => api('DELETE', '/api/account/sessions/' + el.dataset.id), 'Signed out'); security($('#main')) })
on('audit-clear', async () => { await attempt(() => api('DELETE', '/api/account/audit'), 'Log cleared'); security($('#main')) })
on('account-delete', async () => {
  const pw = await confirmBox('Delete your account?', 'Every download, file, link, feed and token is erased immediately. This cannot be undone. Enter your password to confirm.', { ok: 'Delete everything', input: { type: 'password', placeholder: 'Password', autocomplete: 'current-password' } })
  if (pw && await attempt(() => api('POST', '/api/account/delete', { password: pw }))) location.reload()
})

// ======================= admin =======================
async function admin (main) {
  render(main, html`${head('Admin', 'Server-wide limits and accounts. Administrators cannot browse other users’ downloads.')}<div id="admin" class="stack"><p class="muted">Loading…</p></div>`)
  const [stats, cfg, users, invites] = await Promise.all([api('GET', '/api/admin/stats'), api('GET', '/api/admin/settings'), api('GET', '/api/admin/users'), api('GET', '/api/admin/invites')])
  render($('#admin'), html`
    <div class="stats">
      <div class="stat"><b>${users.length}</b><span>accounts</span></div>
      <div class="stat"><b>${stats.active}</b><span>active downloads</span></div>
      <div class="stat"><b>${bytes(stats.stored)}</b><span>stored</span></div>
      <div class="stat"><b>${bytes(stats.disk.free)}</b><span>free of ${bytes(stats.disk.total)}</span></div>
      <div class="stat"><b>${stats.torrent.torrents}</b><span>torrents in swarm</span></div>
    </div>
    <form class="card form" data-form="server"><h2>Server settings</h2>
      <div class="cols">
        <label class="field">Registration<select name="registration">${opt('open', 'Open to anyone', cfg.registration)}${opt('invite', 'Invite code required', cfg.registration)}${opt('closed', 'Closed', cfg.registration)}</select></label>
        <label class="field">Default storage quota (GB) <span class="hint">0 = unlimited</span><input type="number" name="defaultQuotaGB" min="0" value="${cfg.defaultQuotaGB}"></label>
        <label class="field">Default simultaneous downloads<input type="number" name="defaultMaxActive" min="0" value="${cfg.defaultMaxActive}"></label>
      </div>
      <div class="cols">
        <label class="field">Torrent download limit (KB/s) <span class="hint">all users combined, 0 = unlimited</span><input type="number" name="down" min="0" value="${Math.round(cfg.torrentDownLimit / 1024)}"></label>
        <label class="field">Torrent upload limit (KB/s)<input type="number" name="up" min="0" value="${Math.round(cfg.torrentUpLimit / 1024)}"></label>
        <label class="field">Maximum seeding time (minutes) <span class="hint">hard cap, 0 = none</span><input type="number" name="maxSeedMinutes" min="0" value="${cfg.maxSeedMinutes}"></label>
      </div>
      ${check('sharedCache', cfg.sharedCache, 'Allow cache availability checks across users', 'When off, users only see "instant" for content they already own. Storage is still de-duplicated.')}
      <div class="end"><button class="btn primary" type="submit">Save server settings</button></div>
    </form>
    <div class="card"><h2>Accounts</h2><div class="scrollx"><table class="table">
      <thead><tr><th>User</th><th class="r">Used</th><th>Quota (GB)</th><th>Slots</th><th>Role</th><th></th></tr></thead>
      <tbody>${users.map(u => html`<tr data-user="${u.id}">
        <td class="t"><b>${u.username}</b> ${u.disabled ? html`<span class="badge error">disabled</span>` : ''} ${u.totpEnabled ? html`<span class="badge ok">2FA</span>` : ''}<div class="muted small">${u.items} downloads · joined ${ago(u.createdAt)}</div></td>
        <td class="r num">${bytes(u.used)}</td>
        <td><input type="number" min="0" data-f="quotaGB" value="${u.quotaBytes == null ? '' : +(u.quotaBytes / 1024 ** 3).toFixed(2)}" placeholder="default" aria-label="Quota in GB"></td>
        <td><input type="number" min="0" data-f="maxActive" value="${u.maxActive ?? ''}" placeholder="default" aria-label="Simultaneous downloads"></td>
        <td><select data-f="role" aria-label="Role">${opt('user', 'User', u.role)}${opt('admin', 'Admin', u.role)}</select></td>
        <td class="r"><div class="rowx end">
          <button class="btn sm primary" data-act="user-save">Save</button>
          <button class="btn sm" data-act="user-toggle" data-on="${u.disabled ? 1 : 0}">${u.disabled ? 'Enable' : 'Disable'}</button>
          ${u.totpEnabled ? html`<button class="btn sm" data-act="user-2fa">Reset 2FA</button>` : ''}
          <button class="btn sm danger" data-act="user-delete" data-name="${u.username}" aria-label="Delete ${u.username}">${icon('trash')}</button></div></td>
      </tr>`)}</tbody></table></div></div>
    <div class="card"><div class="rowx"><h2 class="grow">Invite codes</h2><button class="btn sm primary" data-act="invite-new">${icon('plus')}New invite</button></div><br>
      ${!invites.length ? html`<p class="muted small">No invites. They are only needed when registration is set to "Invite code required".</p>` : html`<div class="files">${invites.map(i => html`<div class="file" data-code="${i.code}">
        <div class="p"><code>${i.code}</code><div class="muted small">created ${ago(i.created_at)} · ${i.used_by ? 'used by ' + i.used_by : 'unused'}</div></div>
        ${i.used_at ? '' : html`<button class="btn sm" data-act="copy" data-v="${i.code}">${icon('copy')}Copy</button><button class="btn sm danger" data-act="invite-delete">Delete</button>`}</div>`)}</div>`}</div>`)
}
const userRow = el => el.closest('[data-user]')
const patchUser = async (el, body, msg) => { await attempt(() => api('PATCH', '/api/admin/users/' + userRow(el).dataset.user, body), msg); admin($('#main')) }
on('form:server', async d => {
  await api('PUT', '/api/admin/settings', {
    registration: d.registration, defaultQuotaGB: Number(d.defaultQuotaGB), defaultMaxActive: Number(d.defaultMaxActive),
    torrentDownLimit: Number(d.down) * 1024, torrentUpLimit: Number(d.up) * 1024, maxSeedMinutes: Number(d.maxSeedMinutes), sharedCache: d.sharedCache
  })
  toast('Server settings saved'); reloadMe()
})
on('user-save', el => {
  const row = userRow(el)
  const v = f => $(`[data-f=${f}]`, row).value
  patchUser(el, { quotaGB: v('quotaGB') === '' ? null : Number(v('quotaGB')), maxActive: v('maxActive') === '' ? null : Number(v('maxActive')), role: v('role') }, 'Account updated')
})
on('user-toggle', el => patchUser(el, { disabled: el.dataset.on !== '1' }, 'Account updated'))
on('user-2fa', async el => { if (await confirmBox('Reset two-factor authentication?', 'The user will be able to sign in with just their password.', { ok: 'Reset' })) patchUser(el, { resetTwoFactor: true }, '2FA reset') })
on('user-delete', async el => {
  if (!await confirmBox(`Delete ${el.dataset.name}?`, 'The account and all of its downloads are erased permanently.', { ok: 'Delete account' })) return
  await attempt(() => api('DELETE', '/api/admin/users/' + userRow(el).dataset.user), 'Account deleted'); admin($('#main'))
})
on('invite-new', async () => { await attempt(() => api('POST', '/api/admin/invites', {}), 'Invite created'); admin($('#main')) })
on('invite-delete', async el => { await attempt(() => api('DELETE', '/api/admin/invites/' + encodeURIComponent(el.closest('[data-code]').dataset.code))); admin($('#main')) })

export const pages = { search, feeds, links, integrations, settings, security, admin }
