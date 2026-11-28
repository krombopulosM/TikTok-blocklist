// Harbor server entry point: HTTP API, static UI, share links, SSE, WebDAV.
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ZipArchive } from 'archiver'
import QRCode from 'qrcode'
import {
  PORT, HOST, DATA_DIR, get, all, run, now, bad, HttpError, sha256, randomToken, seal, clamp, log,
  serverSettings, saveServerSettings, userSettings, userLimits, audit, safeName
} from './core.js'
import * as A from './auth.js'
import { Router, json, sendFile, sendError, securityHeaders, mimeOf, contentDisposition } from './http.js'
import { parseHttpUrl } from './net.js'
import { live, bus, getItem, parse, itemFilePath, usedBytes } from './state.js'
import * as engine from './engine.js'
import { runFeed, startFeeds, search, validatePattern } from './automation.js'
import { handleDav, libraryTree } from './webdav.js'

const PUBLIC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public')
const r = new Router()
const DUMMY_HASH = A.hashPassword('harbor-timing-equaliser')

// ---------- helpers ----------
function ownItem (ctx) {
  const item = getItem(Number(ctx.params.id))
  if (!item || item.user_id !== ctx.user.id) throw bad('Download not found', 404)
  return item
}
function publicSettings (user) {
  const s = userSettings(user)
  return {
    ...s,
    usenet: s.usenet.map(({ pass, ...p }) => ({ ...p, hasPass: !!pass })),
    indexers: s.indexers.map(({ apikey, ...p }) => ({ ...p, hasKey: !!apikey }))
  }
}
function me (user) {
  const limits = userLimits(user)
  return {
    user: { id: user.id, username: user.username, role: user.role, totpEnabled: !!user.totp_enabled, createdAt: user.created_at },
    settings: publicSettings(user),
    limits: { ...limits, used: usedBytes(user.id) },
    server: { registration: serverSettings().registration }
  }
}
function requirePassword (user, pw) {
  A.rateLimit('pw:' + user.id, 10, 15 * 60000)
  if (!A.verifyPassword(String(pw || ''), user.pw_hash)) throw bad('Password is incorrect', 403)
}
function deleteUserData (user) {
  for (const item of all('SELECT * FROM items WHERE user_id = ?', user.id)) engine.removeItem(item)
  run('DELETE FROM users WHERE id = ?', user.id)
}

// ---------- auth ----------
r.add('GET', '/api/bootstrap', { auth: 'none' }, () => ({
  registration: serverSettings().registration,
  firstRun: !get('SELECT 1 AS x FROM users LIMIT 1')
}))

r.add('POST', '/api/auth/register', { auth: 'none' }, ctx => {
  const { username, password, invite } = ctx.body
  A.rateLimit('reg:' + ctx.ip, 10, 3600000)
  const first = !get('SELECT 1 AS x FROM users LIMIT 1')
  const mode = serverSettings().registration
  if (!first && mode === 'closed') throw bad('Registration is closed', 403)
  if (!/^[a-zA-Z0-9_.-]{3,32}$/.test(String(username || ''))) throw bad('Username must be 3–32 letters, digits, dot, dash or underscore')
  A.checkPasswordStrength(password)
  let inv = null
  if (!first && mode === 'invite') {
    inv = get('SELECT * FROM invites WHERE code = ? AND used_by IS NULL', String(invite || ''))
    if (!inv) throw bad('A valid invite code is required', 403)
  }
  if (get('SELECT 1 AS x FROM users WHERE username = ?', username)) throw bad('That username is taken', 409)
  const res = run('INSERT INTO users (username, pw_hash, role, created_at) VALUES (?, ?, ?, ?)', username, A.hashPassword(password), first ? 'admin' : 'user', now())
  const user = get('SELECT * FROM users WHERE id = ?', Number(res.lastInsertRowid))
  if (inv) run('UPDATE invites SET used_by = ?, used_at = ? WHERE code = ?', user.id, now(), inv.code)
  A.createSession(user, ctx.req, ctx.res)
  audit(user, 'account.created', '', ctx.ip)
  return me(user)
})

r.add('POST', '/api/auth/login', { auth: 'none' }, ctx => {
  const username = String(ctx.body.username || '')
  A.rateLimit('login-ip:' + ctx.ip, 30, 15 * 60000)
  A.rateLimit('login-user:' + username.toLowerCase(), 10, 15 * 60000)
  const user = get('SELECT * FROM users WHERE username = ?', username)
  const ok = A.verifyPassword(String(ctx.body.password || ''), user ? user.pw_hash : DUMMY_HASH)
  if (!user || !ok || user.disabled) throw bad('Incorrect username or password', 401)
  if (user.totp_enabled) {
    if (!ctx.body.code) throw Object.assign(bad('Two-factor code required', 401), { extra: { twoFactor: true } })
    if (!A.verifySecondFactor(user, ctx.body.code)) {
      audit(user, 'login.2fa_failed', '', ctx.ip)
      throw Object.assign(bad('Invalid two-factor code', 401), { extra: { twoFactor: true } })
    }
  }
  A.rateReset('login-user:' + username.toLowerCase())
  A.createSession(user, ctx.req, ctx.res)
  audit(user, 'login', String(ctx.req.headers['user-agent'] || '').slice(0, 80), ctx.ip)
  return me(user)
})

r.add('POST', '/api/auth/logout', { session: true }, ctx => {
  run('DELETE FROM sessions WHERE id = ?', ctx.auth.sessionId)
  A.clearSessionCookie(ctx.res)
})
r.add('GET', '/api/me', ctx => me(ctx.user))

// ---------- account & security (browser session only) ----------
r.add('POST', '/api/account/password', { session: true }, ctx => {
  requirePassword(ctx.user, ctx.body.current)
  A.checkPasswordStrength(ctx.body.next)
  run('UPDATE users SET pw_hash = ? WHERE id = ?', A.hashPassword(ctx.body.next), ctx.user.id)
  run('DELETE FROM sessions WHERE user_id = ? AND id != ?', ctx.user.id, ctx.auth.sessionId)
  audit(ctx.user, 'password.changed', 'other sessions signed out', ctx.ip)
})

r.add('POST', '/api/account/totp/setup', { session: true }, async ctx => {
  if (ctx.user.totp_enabled) throw bad('Two-factor authentication is already on')
  const secret = A.base32(Buffer.from(randomToken(20), 'base64url').subarray(0, 20))
  run('UPDATE users SET totp_secret = ? WHERE id = ?', seal(secret), ctx.user.id)
  const uri = `otpauth://totp/Harbor:${encodeURIComponent(ctx.user.username)}?secret=${secret}&issuer=Harbor`
  return { secret, uri, qr: await QRCode.toDataURL(uri, { margin: 1, width: 220 }) }
})
r.add('POST', '/api/account/totp/enable', { session: true }, ctx => {
  const user = ctx.user
  if (user.totp_enabled || !user.totp_secret) throw bad('Start setup first')
  const step = A.totpVerify(A.unseal(user.totp_secret), ctx.body.code)
  if (!step) throw bad('That code is not valid — check your device clock and try again')
  const rc = A.newRecoveryCodes()
  run('UPDATE users SET totp_enabled = 1, totp_last = ?, recovery = ? WHERE id = ?', step, rc.hashed, user.id)
  audit(user, '2fa.enabled', '', ctx.ip)
  return { recoveryCodes: rc.plain }
})
r.add('POST', '/api/account/totp/disable', { session: true }, ctx => {
  requirePassword(ctx.user, ctx.body.password)
  run("UPDATE users SET totp_enabled = 0, totp_secret = '', recovery = '[]' WHERE id = ?", ctx.user.id)
  audit(ctx.user, '2fa.disabled', '', ctx.ip)
})

r.add('GET', '/api/account/sessions', { session: true }, ctx =>
  A.listSessions(ctx.user.id).map(s => ({ ...s, current: s.id === ctx.auth.sessionId })))
r.add('DELETE', '/api/account/sessions/:id', { session: true }, ctx => {
  if (ctx.params.id === 'others') run('DELETE FROM sessions WHERE user_id = ? AND id != ?', ctx.user.id, ctx.auth.sessionId)
  else run('DELETE FROM sessions WHERE user_id = ? AND id = ?', ctx.user.id, Number(ctx.params.id))
  audit(ctx.user, 'session.revoked', ctx.params.id, ctx.ip)
})

r.add('GET', '/api/account/tokens', { session: true }, ctx =>
  all('SELECT id, name, prefix, scope, expires_at, last_used, created_at FROM api_tokens WHERE user_id = ? ORDER BY id DESC', ctx.user.id))
r.add('POST', '/api/account/tokens', { session: true }, ctx => {
  const t = A.createApiToken(ctx.user, ctx.body.name, ctx.body.scope, clamp(ctx.body.days, 0, 3650))
  audit(ctx.user, 'token.created', `${ctx.body.name} (${ctx.body.scope})`, ctx.ip)
  return t
})
r.add('DELETE', '/api/account/tokens/:id', { session: true }, ctx => {
  run('DELETE FROM api_tokens WHERE user_id = ? AND id = ?', ctx.user.id, Number(ctx.params.id))
  audit(ctx.user, 'token.revoked', ctx.params.id, ctx.ip)
})

r.add('PUT', '/api/account/settings', { session: true }, ctx => {
  const cur = userSettings(ctx.user)
  const b = ctx.body
  const s = { ...cur }
  for (const k of ['logIp', 'scrubSource', 'privateByDefault', 'sequential', 'selectFirst']) if (b[k] !== undefined) s[k] = !!b[k]
  if (b.retentionDays !== undefined) s.retentionDays = clamp(b.retentionDays, 0, 3650)
  if (b.seedMode !== undefined) { if (!['none', 'ratio', 'time', 'either'].includes(b.seedMode)) throw bad('Invalid seed mode'); s.seedMode = b.seedMode }
  if (b.seedRatio !== undefined) s.seedRatio = clamp(b.seedRatio, 0, 100)
  if (b.seedMinutes !== undefined) s.seedMinutes = clamp(b.seedMinutes, 0, 525600)
  if (b.webSpeedLimit !== undefined) s.webSpeedLimit = clamp(b.webSpeedLimit, 0, 1e10)
  if (b.webhookUrl !== undefined) s.webhookUrl = b.webhookUrl ? parseHttpUrl(b.webhookUrl).href : ''
  if (Array.isArray(b.webhookEvents)) s.webhookEvents = b.webhookEvents.filter(e => ['completed', 'error'].includes(e))
  if (Array.isArray(b.usenet)) {
    s.usenet = b.usenet.slice(0, 5).map(p => {
      const host = String(p.host || '').trim().toLowerCase()
      if (!/^[a-z0-9.-]{1,253}$/.test(host)) throw bad('Invalid Usenet host')
      const user = String(p.user || '').slice(0, 200)
      const old = cur.usenet.find(o => o.host === host && o.user === user)
      return {
        host, user, port: clamp(p.port || (p.tls === false ? 119 : 563), 1, 65535), tls: p.tls !== false,
        connections: clamp(p.connections || 8, 1, 30), pass: p.pass ? seal(String(p.pass).slice(0, 500)) : (old?.pass || '')
      }
    })
  }
  if (Array.isArray(b.indexers)) {
    s.indexers = b.indexers.slice(0, 20).map(ix => {
      const name = String(ix.name || '').trim().slice(0, 40)
      if (!name) throw bad('Indexer name is required')
      const url = parseHttpUrl(ix.url, true).href // reachability is enforced when the search runs
      const old = cur.indexers.find(o => o.name === name)
      return { name, url, type: ix.type === 'newznab' ? 'newznab' : 'torznab', apikey: ix.apikey ? seal(String(ix.apikey).slice(0, 500)) : (old?.apikey || '') }
    })
  }
  run('UPDATE users SET settings = ? WHERE id = ?', JSON.stringify(s), ctx.user.id)
  if (cur.logIp && !s.logIp) {
    // Turning IP logging off also erases what was already stored.
    run('UPDATE sessions SET ip = NULL WHERE user_id = ?', ctx.user.id)
    run('UPDATE audit SET ip = NULL WHERE user_id = ?', ctx.user.id)
  }
  return me(get('SELECT * FROM users WHERE id = ?', ctx.user.id))
})

r.add('GET', '/api/account/audit', { session: true }, ctx =>
  all('SELECT id, ts, action, detail, ip FROM audit WHERE user_id = ? ORDER BY id DESC LIMIT 200', ctx.user.id))
r.add('DELETE', '/api/account/audit', { session: true }, ctx => { run('DELETE FROM audit WHERE user_id = ?', ctx.user.id) })

r.add('GET', '/api/account/export', { session: true, raw: true }, ctx => {
  const u = ctx.user
  const data = Buffer.from(JSON.stringify({
    exportedAt: new Date().toISOString(),
    account: { username: u.username, role: u.role, createdAt: u.created_at, twoFactor: !!u.totp_enabled },
    settings: publicSettings(u),
    downloads: all('SELECT * FROM items WHERE user_id = ?', u.id).map(i => engine.itemView(i, true)),
    feeds: all('SELECT id, name, url, kind, include, exclude, interval_min, enabled FROM feeds WHERE user_id = ?', u.id),
    links: all('SELECT id, item_id, file_index, label, expires_at, max_uses, uses, created_at FROM links WHERE user_id = ?', u.id),
    sessions: A.listSessions(u.id),
    apiTokens: all('SELECT name, prefix, scope, expires_at, last_used, created_at FROM api_tokens WHERE user_id = ?', u.id),
    activity: all('SELECT ts, action, detail, ip FROM audit WHERE user_id = ? ORDER BY id', u.id)
  }, null, 2))
  ctx.res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': data.length, 'Content-Disposition': contentDisposition(`harbor-export-${u.username}.json`) })
  ctx.res.end(data)
})

r.add('POST', '/api/account/delete', { session: true }, ctx => {
  requirePassword(ctx.user, ctx.body.password)
  if (ctx.user.role === 'admin' && get("SELECT COUNT(*) AS n FROM users WHERE role = 'admin'").n === 1 && get('SELECT COUNT(*) AS n FROM users').n > 1) {
    throw bad('Promote another administrator before deleting this account')
  }
  deleteUserData(ctx.user)
  A.clearSessionCookie(ctx.res)
})

// ---------- downloads ----------
r.add('GET', '/api/items', ctx =>
  all('SELECT * FROM items WHERE user_id = ? ORDER BY id DESC', ctx.user.id).map(i => engine.itemView(i)))

r.add('POST', '/api/items', { limit: 96 << 20 }, async ctx => {
  const b = ctx.body
  const specs = []
  const shared = { kind: b.kind, options: b.options, priority: b.priority, private: b.private, startAt: b.startAt }
  const sources = Array.isArray(b.sources) ? b.sources : (b.source ? String(b.source).split(/\r?\n/) : [])
  for (const s of sources.map(s => String(s).trim()).filter(Boolean).slice(0, 100)) specs.push({ ...shared, source: s })
  for (const f of (Array.isArray(b.files) ? b.files : (b.file ? [b.file] : [])).slice(0, 50)) specs.push({ ...shared, file: f })
  if (!specs.length) throw bad('Nothing to add')
  if (specs.length === 1) specs[0].name = b.name
  const added = []
  const errors = []
  for (const spec of specs) {
    try { added.push(await engine.addItem(ctx.user, spec)) } catch (e) {
      if (!(e instanceof HttpError)) log('add failed:', e)
      errors.push({ source: spec.source ? spec.source.slice(0, 80) : spec.file?.name, error: e instanceof HttpError ? e.message : 'Could not add this source', status: e instanceof HttpError ? e.status : 500 })
    }
  }
  if (!added.length && errors.length === 1) throw bad(errors[0].error, errors[0].status)
  return { added, errors }
})

r.add('GET', '/api/items/:id', ctx => engine.itemView(ownItem(ctx), true))
r.add('PATCH', '/api/items/:id', ctx => engine.patchItem(ctx.user, ownItem(ctx), ctx.body))
r.add('DELETE', '/api/items/:id', ctx => { engine.removeItem(ownItem(ctx)) })
r.add('POST', '/api/items/:id/action', ctx => {
  engine.itemAction(ownItem(ctx), ctx.body.action)
  return engine.itemView(getItem(Number(ctx.params.id)), true)
})
r.add('POST', '/api/bulk', ctx => {
  const ids = (Array.isArray(ctx.body.ids) ? ctx.body.ids : []).map(Number).slice(0, 1000)
  let done = 0
  for (const id of ids) {
    const item = getItem(id)
    if (!item || item.user_id !== ctx.user.id) continue
    try {
      if (ctx.body.action === 'delete') engine.removeItem(item)
      else if (ctx.body.action === 'priority') engine.patchItem(ctx.user, item, { priority: ctx.body.priority })
      else engine.itemAction(item, ctx.body.action)
      done++
    } catch {}
  }
  return { done }
})

// POST keeps hashes out of URLs and logs; it changes nothing, so read-only tokens may call it.
r.add('POST', '/api/cache/check', { readOnlyOk: true }, ctx => {
  const hashes = (Array.isArray(ctx.body.hashes) ? ctx.body.hashes : []).map(h => String(h).toLowerCase()).filter(h => /^[a-f0-9]{40}$/.test(h)).slice(0, 200)
  return engine.torrent.checkCached(hashes, ctx.user.id)
})

function serveItemFile (req, res, item, index, inline) {
  const { file, abs } = itemFilePath(item, index)
  if (!file.done) throw bad('That file has not finished downloading', 409)
  sendFile(req, res, abs, { name: path.basename(file.path), inline })
}
function serveItemZip (res, item) {
  const node = [...libraryTree(item.user_id).values()].find(n => n.item.id === item.id)
  if (!node) throw bad('Nothing to download yet', 409)
  res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Disposition': contentDisposition(safeName(item.name) + '.zip'), 'Cache-Control': 'no-store' })
  const zip = new ZipArchive({ store: true, forceZip64: node.files.reduce((a, f) => a + f.size, 0) > 0xfff00000 })
  zip.on('error', () => res.destroy())
  res.on('close', () => zip.abort())
  zip.pipe(res)
  for (const f of node.files) zip.file(itemFilePath(item, f.index).abs, { name: f.rel.join('/') })
  zip.finalize()
}
r.add('GET', '/api/items/:id/file/:index', { raw: true }, ctx => serveItemFile(ctx.req, ctx.res, ownItem(ctx), Number(ctx.params.index), ctx.query.inline === '1'))
r.add('GET', '/api/items/:id/zip', { raw: true }, ctx => serveItemZip(ctx.res, ownItem(ctx)))

// ---------- share links ----------
r.add('GET', '/api/links', ctx =>
  all(`SELECT l.id, l.item_id, l.file_index, l.label, l.expires_at, l.max_uses, l.uses, l.ip_lock IS NOT NULL AS ip_locked, l.created_at, i.name AS item_name
       FROM links l JOIN items i ON i.id = l.item_id WHERE l.user_id = ? ORDER BY l.id DESC`, ctx.user.id))
r.add('POST', '/api/items/:id/links', ctx => {
  const item = ownItem(ctx)
  const b = ctx.body
  const index = b.file === null || b.file === undefined ? null : Number(b.file)
  let label = item.name
  if (index !== null) label = path.basename(itemFilePath(item, index).file.path)
  const token = randomToken(24)
  const hours = clamp(b.expiresHours ?? 24, 0, 24 * 365)
  // Lock-to-first-IP stores only a keyed hash of the address, never the address itself.
  run('INSERT INTO links (user_id, item_id, file_index, token_hash, label, expires_at, max_uses, ip_lock, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ctx.user.id, item.id, index, sha256(token), label, hours ? now() + hours * 3600000 : null, clamp(b.maxUses, 0, 1e6) || null, b.ipLock ? 'pending' : null, now())
  audit(ctx.user, 'link.created', label, ctx.ip)
  return { url: `/dl/${token}/${encodeURIComponent(index === null ? safeName(item.name) + '.zip' : label)}` }
})
r.add('DELETE', '/api/links/:id', ctx => { run('DELETE FROM links WHERE user_id = ? AND id = ?', ctx.user.id, Number(ctx.params.id)) })

r.add('GET', '/dl/:token/:name*', { auth: 'none', raw: true }, ctx => servePublicLink(ctx))
r.add('GET', '/dl/:token', { auth: 'none', raw: true }, ctx => servePublicLink(ctx))
function servePublicLink (ctx) {
  A.rateLimit('dl:' + ctx.ip, 600, 60000)
  const link = get('SELECT * FROM links WHERE token_hash = ?', sha256(ctx.params.token))
  const gone = bad('This link is invalid or has expired', 404)
  if (!link || (link.expires_at && link.expires_at < now())) throw gone
  const ipTag = sha256('link-ip:' + link.id + ':' + ctx.ip)
  if (link.ip_lock && link.ip_lock !== 'pending' && link.ip_lock !== ipTag) throw gone
  // A "use" is a fresh request, not each Range request a media player makes while seeking.
  const fresh = ctx.req.method === 'GET' && !/^bytes=[1-9]/.test(ctx.req.headers.range || '')
  if (link.max_uses && fresh && link.uses >= link.max_uses) throw gone
  const item = getItem(link.item_id)
  if (!item) throw gone
  if (link.ip_lock === 'pending') run('UPDATE links SET ip_lock = ? WHERE id = ?', ipTag, link.id)
  if (fresh) run('UPDATE links SET uses = uses + 1 WHERE id = ?', link.id)
  ctx.res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin')
  ctx.res.setHeader('X-Robots-Tag', 'noindex, nofollow')
  if (link.file_index === null) return serveItemZip(ctx.res, item)
  serveItemFile(ctx.req, ctx.res, item, link.file_index, ctx.query.inline === '1')
}

// ---------- live updates ----------
r.add('GET', '/api/events', { raw: true }, ctx => {
  const { res, user } = ctx
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no', Connection: 'keep-alive' })
  res.write('retry: 2000\n\n')
  let dirty = false
  const onChange = uid => { if (uid === user.id) dirty = true }
  bus.on('change', onChange)
  const timer = setInterval(() => {
    if (dirty) { dirty = false; res.write('event: refresh\ndata: {}\n\n') }
    const out = {}
    for (const { id } of all("SELECT id FROM items WHERE user_id = ? AND status IN ('metadata', 'downloading', 'seeding')", user.id)) {
      const l = live.get(id)
      if (l) out[id] = [Math.round(l.downloaded || 0), Math.round(l.down || 0), Math.round(l.up || 0), l.peers || 0, l.eta, Math.round(l.uploaded || 0)]
    }
    res.write(`event: live\ndata: ${JSON.stringify(out)}\n\n`)
  }, 1000)
  res.on('close', () => { clearInterval(timer); bus.off('change', onChange) })
})

// ---------- feeds & search ----------
function feedInput (b, user) {
  const url = parseHttpUrl(b.url).href
  return {
    name: String(b.name || '').trim().slice(0, 80) || new URL(url).hostname,
    url,
    kind: ['torrent', 'usenet', 'web', 'auto'].includes(b.kind) ? b.kind : 'auto',
    include: validatePattern(b.include),
    exclude: validatePattern(b.exclude),
    interval_min: clamp(b.intervalMin ?? 30, 5, 10080),
    enabled: b.enabled === false ? 0 : 1
  }
}
r.add('GET', '/api/feeds', ctx => all('SELECT * FROM feeds WHERE user_id = ? ORDER BY id DESC', ctx.user.id))
r.add('POST', '/api/feeds', ctx => {
  if (get('SELECT COUNT(*) AS n FROM feeds WHERE user_id = ?', ctx.user.id).n >= 50) throw bad('Feed limit reached')
  const f = feedInput(ctx.body, ctx.user)
  const res = run('INSERT INTO feeds (user_id, name, url, kind, include, exclude, interval_min, enabled) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ctx.user.id, f.name, f.url, f.kind, f.include, f.exclude, f.interval_min, f.enabled)
  return get('SELECT * FROM feeds WHERE id = ?', Number(res.lastInsertRowid))
})
const ownFeed = ctx => {
  const f = get('SELECT * FROM feeds WHERE id = ? AND user_id = ?', Number(ctx.params.id), ctx.user.id)
  if (!f) throw bad('Feed not found', 404)
  return f
}
r.add('PUT', '/api/feeds/:id', ctx => {
  const old = ownFeed(ctx)
  const f = feedInput({ name: old.name, url: old.url, kind: old.kind, include: old.include, exclude: old.exclude, intervalMin: old.interval_min, enabled: !!old.enabled, ...ctx.body }, ctx.user)
  run('UPDATE feeds SET name = ?, url = ?, kind = ?, include = ?, exclude = ?, interval_min = ?, enabled = ? WHERE id = ?',
    f.name, f.url, f.kind, f.include, f.exclude, f.interval_min, f.enabled, old.id)
  return get('SELECT * FROM feeds WHERE id = ?', old.id)
})
r.add('DELETE', '/api/feeds/:id', ctx => { run('DELETE FROM feeds WHERE id = ?', ownFeed(ctx).id) })
r.add('POST', '/api/feeds/:id/run', async ctx => runFeed(ownFeed(ctx)))
r.add('POST', '/api/feeds/preview', async ctx => {
  const f = feedInput(ctx.body, ctx.user)
  return (await runFeed(f, { dry: true })).slice(0, 50)
})
r.add('GET', '/api/search', async ctx => {
  const q = String(ctx.query.q || '').trim().slice(0, 200)
  if (q.length < 2) throw bad('Enter at least 2 characters')
  A.rateLimit('search:' + ctx.user.id, 30, 60000)
  return search(ctx.user, q, ctx.query.indexer)
})

// ---------- admin ----------
r.add('GET', '/api/admin/users', { session: true, admin: true }, () =>
  all('SELECT * FROM users ORDER BY id').map(u => ({
    id: u.id, username: u.username, role: u.role, disabled: !!u.disabled, totpEnabled: !!u.totp_enabled, createdAt: u.created_at,
    quotaBytes: u.quota_bytes, maxActive: u.max_active, used: usedBytes(u.id),
    items: get('SELECT COUNT(*) AS n FROM items WHERE user_id = ?', u.id).n
  })))
r.add('PATCH', '/api/admin/users/:id', { session: true, admin: true }, ctx => {
  const u = get('SELECT * FROM users WHERE id = ?', Number(ctx.params.id))
  if (!u) throw bad('User not found', 404)
  const b = ctx.body
  if (u.id === ctx.user.id && (b.disabled || (b.role && b.role !== 'admin'))) throw bad('You cannot demote or disable yourself')
  if (b.role !== undefined) { if (!['admin', 'user'].includes(b.role)) throw bad('Invalid role'); run('UPDATE users SET role = ? WHERE id = ?', b.role, u.id) }
  if (b.disabled !== undefined) {
    run('UPDATE users SET disabled = ? WHERE id = ?', b.disabled ? 1 : 0, u.id)
    if (b.disabled) run('DELETE FROM sessions WHERE user_id = ?', u.id)
  }
  if (b.quotaGB !== undefined) run('UPDATE users SET quota_bytes = ? WHERE id = ?', b.quotaGB === null || b.quotaGB === '' ? null : Math.round(clamp(b.quotaGB, 0, 1e6) * 1024 ** 3), u.id)
  if (b.maxActive !== undefined) run('UPDATE users SET max_active = ? WHERE id = ?', b.maxActive === null || b.maxActive === '' ? null : clamp(b.maxActive, 0, 100), u.id)
  if (b.resetTwoFactor) run("UPDATE users SET totp_enabled = 0, totp_secret = '', recovery = '[]' WHERE id = ?", u.id)
  audit(ctx.user, 'admin.user_updated', u.username, ctx.ip)
  engine.schedule()
})
r.add('DELETE', '/api/admin/users/:id', { session: true, admin: true }, ctx => {
  const u = get('SELECT * FROM users WHERE id = ?', Number(ctx.params.id))
  if (!u) throw bad('User not found', 404)
  if (u.id === ctx.user.id) throw bad('Delete your own account from Security settings')
  deleteUserData(u)
  audit(ctx.user, 'admin.user_deleted', u.username, ctx.ip)
})
r.add('GET', '/api/admin/settings', { session: true, admin: true }, () => serverSettings())
r.add('PUT', '/api/admin/settings', { session: true, admin: true }, ctx => {
  const s = saveServerSettings(ctx.body)
  engine.torrent.applyLimits()
  engine.schedule()
  audit(ctx.user, 'admin.settings_updated', '', ctx.ip)
  return s
})
r.add('GET', '/api/admin/invites', { session: true, admin: true }, () =>
  all('SELECT i.code, i.created_at, i.used_at, u.username AS used_by FROM invites i LEFT JOIN users u ON u.id = i.used_by ORDER BY i.created_at DESC'))
r.add('POST', '/api/admin/invites', { session: true, admin: true }, ctx => {
  const code = randomToken(9)
  run('INSERT INTO invites (code, created_by, created_at) VALUES (?, ?, ?)', code, ctx.user.id, now())
  return { code }
})
r.add('DELETE', '/api/admin/invites/:code', { session: true, admin: true }, ctx => { run('DELETE FROM invites WHERE code = ? AND used_by IS NULL', ctx.params.code) })
r.add('GET', '/api/admin/stats', { session: true, admin: true }, () => {
  const d = fs.statfsSync(DATA_DIR)
  return {
    disk: { free: d.bavail * d.bsize, total: d.blocks * d.bsize },
    users: get('SELECT COUNT(*) AS n FROM users').n,
    items: get('SELECT COUNT(*) AS n FROM items').n,
    active: get("SELECT COUNT(*) AS n FROM items WHERE status IN ('metadata', 'downloading')").n,
    stored: get("SELECT COALESCE(SUM(size), 0) AS n FROM items WHERE status IN ('completed', 'seeding')").n,
    torrent: engine.torrent.stats(),
    version: '1.0.0'
  }
})

// ---------- static UI ----------
function serveStatic (req, res, url) {
  let rel = decodeURIComponent(url.pathname)
  if (rel === '/' || !path.extname(rel)) rel = '/index.html' // SPA fallback
  const abs = path.join(PUBLIC, path.normalize(rel))
  if (!abs.startsWith(PUBLIC + path.sep) || !fs.existsSync(abs)) { res.writeHead(404); return res.end('Not found') }
  const st = fs.statSync(abs)
  const etag = `"${st.size}-${Math.round(st.mtimeMs)}"`
  if (req.headers['if-none-match'] === etag) { res.writeHead(304); return res.end() }
  res.writeHead(200, { 'Content-Type': mimeOf(abs), 'Content-Length': st.size, ETag: etag, 'Cache-Control': 'no-cache' })
  if (req.method === 'HEAD') return res.end()
  fs.createReadStream(abs).pipe(res)
}

const server = http.createServer(async (req, res) => {
  try {
    securityHeaders(req, res)
    const url = new URL(req.url, 'http://x')
    if (url.pathname === '/dav' || url.pathname.startsWith('/dav/')) return handleDav(req, res, url)
    if (await r.handle(req, res, url)) return
    if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/dl/')) return json(res, 404, { error: 'Not found' })
    if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, { error: 'Method not allowed' })
    serveStatic(req, res, url)
  } catch (e) { sendError(res, e) }
})
server.requestTimeout = 0 // long downloads and uploads
server.headersTimeout = 30000

engine.boot()
startFeeds()
server.listen(PORT, HOST, () => log(`Harbor listening on http://${HOST}:${server.address().port}  (data: ${DATA_DIR})`))

let closing = false
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, async () => {
    if (closing) return
    closing = true
    log('shutting down…')
    server.close()
    server.closeAllConnections?.()
    await Promise.race([engine.shutdown(), new Promise(resolve => setTimeout(resolve, 5000))])
    process.exit(0)
  })
}
process.on('unhandledRejection', e => log('unhandled rejection:', e))
process.on('uncaughtException', e => log('uncaught exception:', e))
