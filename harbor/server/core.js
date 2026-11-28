// Core: configuration, database, crypto helpers, shared utilities.
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'

export const DATA_DIR = path.resolve(process.env.HARBOR_DATA || './data')
export const PORT = Number(process.env.PORT || 8080)
export const HOST = process.env.HOST || '127.0.0.1'
export const ALLOW_PRIVATE = process.env.HARBOR_ALLOW_PRIVATE_URLS === '1'
export const TRUST_PROXY = process.env.HARBOR_TRUST_PROXY === '1'
export const TORRENT_PORT = Number(process.env.HARBOR_TORRENT_PORT || 0)
export const TORRENT_DHT = process.env.HARBOR_TORRENT_DHT !== '0'

export const DIRS = {
  torrents: path.join(DATA_DIR, 'torrents'),
  torrentFiles: path.join(DATA_DIR, 'torrent-files'),
  web: path.join(DATA_DIR, 'web'),
  usenet: path.join(DATA_DIR, 'usenet'),
  nzb: path.join(DATA_DIR, 'nzb')
}
fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 })
for (const d of Object.values(DIRS)) fs.mkdirSync(d, { recursive: true })

// ---------- errors ----------
export class HttpError extends Error {
  constructor (status, message) { super(message); this.status = status }
}
export const bad = (msg, status = 400) => new HttpError(status, msg)

// ---------- secret key & encryption at rest ----------
function loadKey () {
  if (process.env.HARBOR_SECRET) return crypto.createHash('sha256').update(process.env.HARBOR_SECRET).digest()
  const f = path.join(DATA_DIR, 'secret.key')
  if (!fs.existsSync(f)) fs.writeFileSync(f, crypto.randomBytes(32), { mode: 0o600 })
  return fs.readFileSync(f)
}
const KEY = loadKey()

/** AES-256-GCM encrypt a string; output is "enc:" + base64url(iv|tag|ciphertext). */
export function seal (plain) {
  if (plain == null || plain === '') return ''
  const iv = crypto.randomBytes(12)
  const c = crypto.createCipheriv('aes-256-gcm', KEY, iv)
  const ct = Buffer.concat([c.update(String(plain), 'utf8'), c.final()])
  return 'enc:' + Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64url')
}
export function unseal (sealed) {
  if (!sealed || !sealed.startsWith('enc:')) return ''
  try {
    const b = Buffer.from(sealed.slice(4), 'base64url')
    const d = crypto.createDecipheriv('aes-256-gcm', KEY, b.subarray(0, 12))
    d.setAuthTag(b.subarray(12, 28))
    return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8')
  } catch { return '' }
}
export const sha256 = s => crypto.createHash('sha256').update(s).digest('hex')
export const randomToken = (n = 32) => crypto.randomBytes(n).toString('base64url')
export const hmac = s => crypto.createHmac('sha256', KEY).update(s).digest('hex')
export const now = () => Date.now()

// ---------- database ----------
export const db = new DatabaseSync(path.join(DATA_DIR, 'harbor.db'))
db.exec(`
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY, username TEXT UNIQUE NOT NULL COLLATE NOCASE, pw_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'user', disabled INTEGER NOT NULL DEFAULT 0,
  totp_secret TEXT NOT NULL DEFAULT '', totp_enabled INTEGER NOT NULL DEFAULT 0, totp_last INTEGER NOT NULL DEFAULT 0,
  recovery TEXT NOT NULL DEFAULT '[]',
  quota_bytes INTEGER, max_active INTEGER, settings TEXT NOT NULL DEFAULT '{}', created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT UNIQUE NOT NULL, created_at INTEGER NOT NULL, last_seen INTEGER NOT NULL,
  expires_at INTEGER NOT NULL, ip TEXT, ua TEXT
);
CREATE TABLE IF NOT EXISTS api_tokens (
  id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL, token_hash TEXT UNIQUE NOT NULL, prefix TEXT NOT NULL, scope TEXT NOT NULL,
  expires_at INTEGER, last_used INTEGER, created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS items (
  id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL, name TEXT NOT NULL, status TEXT NOT NULL, source TEXT NOT NULL DEFAULT '',
  infohash TEXT, size INTEGER NOT NULL DEFAULT 0, downloaded INTEGER NOT NULL DEFAULT 0,
  uploaded INTEGER NOT NULL DEFAULT 0, error TEXT NOT NULL DEFAULT '', options TEXT NOT NULL DEFAULT '{}',
  files TEXT NOT NULL DEFAULT '[]', priority INTEGER NOT NULL DEFAULT 0, private INTEGER NOT NULL DEFAULT 0,
  start_at INTEGER, created_at INTEGER NOT NULL, completed_at INTEGER, expires_at INTEGER
);
CREATE INDEX IF NOT EXISTS items_user ON items(user_id);
CREATE INDEX IF NOT EXISTS items_hash ON items(infohash);
CREATE TABLE IF NOT EXISTS cache (
  infohash TEXT PRIMARY KEY, name TEXT NOT NULL, size INTEGER NOT NULL, files TEXT NOT NULL, updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS links (
  id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  item_id INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE, file_index INTEGER,
  token_hash TEXT UNIQUE NOT NULL, label TEXT NOT NULL DEFAULT '', expires_at INTEGER, max_uses INTEGER,
  uses INTEGER NOT NULL DEFAULT 0, ip_lock TEXT, created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS feeds (
  id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL, url TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'torrent', include TEXT NOT NULL DEFAULT '',
  exclude TEXT NOT NULL DEFAULT '', interval_min INTEGER NOT NULL DEFAULT 30, enabled INTEGER NOT NULL DEFAULT 1,
  options TEXT NOT NULL DEFAULT '{}', last_checked INTEGER, last_error TEXT NOT NULL DEFAULT '', matched INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS feed_seen (
  feed_id INTEGER NOT NULL REFERENCES feeds(id) ON DELETE CASCADE, guid TEXT NOT NULL, PRIMARY KEY (feed_id, guid)
);
CREATE TABLE IF NOT EXISTS audit (
  id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  ts INTEGER NOT NULL, action TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '', ip TEXT
);
CREATE INDEX IF NOT EXISTS audit_user ON audit(user_id, ts);
CREATE TABLE IF NOT EXISTS invites (
  code TEXT PRIMARY KEY, created_by INTEGER, created_at INTEGER NOT NULL, used_by INTEGER, used_at INTEGER
);
CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`)

const stmts = new Map()
function prep (sql) {
  let s = stmts.get(sql)
  if (!s) { s = db.prepare(sql); stmts.set(sql, s) }
  return s
}
export const get = (sql, ...a) => prep(sql).get(...a)
export const all = (sql, ...a) => prep(sql).all(...a)
export const run = (sql, ...a) => prep(sql).run(...a)

// ---------- server-wide settings ----------
const SERVER_DEFAULTS = {
  registration: 'open', // open | invite | closed
  defaultQuotaGB: 100,
  defaultMaxActive: 3,
  torrentDownLimit: 0, // bytes/s, 0 = unlimited
  torrentUpLimit: 0,
  maxSeedMinutes: 10080,
  sharedCache: true
}
export function serverSettings () {
  const row = get('SELECT value FROM kv WHERE key = ?', 'server')
  return { ...SERVER_DEFAULTS, ...(row ? JSON.parse(row.value) : {}) }
}
export function saveServerSettings (patch) {
  const next = { ...serverSettings() }
  for (const k of Object.keys(SERVER_DEFAULTS)) if (patch[k] !== undefined) next[k] = patch[k]
  if (!['open', 'invite', 'closed'].includes(next.registration)) throw bad('Invalid registration mode')
  for (const k of ['defaultQuotaGB', 'defaultMaxActive', 'torrentDownLimit', 'torrentUpLimit', 'maxSeedMinutes']) {
    next[k] = Math.max(0, Number(next[k]) || 0)
  }
  next.sharedCache = !!next.sharedCache
  run('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', 'server', JSON.stringify(next))
  return next
}

// ---------- per-user settings ----------
export const USER_DEFAULTS = {
  logIp: false, // privacy by default: never store IP addresses unless the user opts in
  scrubSource: false, // forget magnet/URL once a download finishes
  privateByDefault: false, // exclude downloads from the shared-cache availability check
  retentionDays: 0, // auto-delete finished downloads after N days (0 = keep)
  seedMode: 'ratio', // none | ratio | time | either
  seedRatio: 1,
  seedMinutes: 60,
  sequential: false,
  selectFirst: false,
  webSpeedLimit: 0,
  webhookUrl: '',
  webhookEvents: ['completed', 'error'],
  usenet: [], // [{ host, port, tls, user, pass(sealed), connections }]
  indexers: [] // [{ name, url, apikey(sealed), type }]
}
export function userSettings (user) {
  let s = {}
  try { s = JSON.parse(user.settings || '{}') } catch {}
  return { ...USER_DEFAULTS, ...s }
}
export function userLimits (user) {
  const s = serverSettings()
  return {
    quota: user.quota_bytes ?? s.defaultQuotaGB * 1024 ** 3,
    maxActive: user.max_active ?? s.defaultMaxActive
  }
}

export function audit (user, action, detail = '', ip = null) {
  const keepIp = userSettings(user).logIp
  run('INSERT INTO audit (user_id, ts, action, detail, ip) VALUES (?, ?, ?, ?, ?)', user.id, now(), action, String(detail).slice(0, 300), keepIp ? ip : null)
}

// ---------- misc ----------
export function safeName (name, fallback = 'download') {
  let n = String(name || '').replace(/[\u0000-\u001f\u007f<>:"|?*\\/]+/g, '_').replace(/^\.+/, '').trim().slice(0, 200)
  if (!n || n === '.' || n === '..') n = fallback
  return n
}
/** Resolve rel inside base, refusing anything that escapes base. */
export function insideDir (base, rel) {
  const p = path.resolve(base, rel)
  if (p !== base && !p.startsWith(base + path.sep)) throw bad('Invalid path')
  return p
}
export function rmrf (p) { try { fs.rmSync(p, { recursive: true, force: true }) } catch {} }
export const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, Number(n) || 0))
export function log (...a) { console.log(new Date().toISOString(), ...a) }
