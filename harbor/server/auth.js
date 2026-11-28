// Authentication: scrypt passwords, hashed session + API tokens, TOTP 2FA, rate limiting.
import crypto from 'node:crypto'
import { get, run, all, sha256, randomToken, now, bad, seal, unseal, TRUST_PROXY, userSettings } from './core.js'

const SESSION_TTL = 30 * 24 * 3600 * 1000
const SCRYPT = { N: 32768, r: 8, p: 1, maxmem: 128 * 1024 * 1024 }

export function hashPassword (pw) {
  const salt = crypto.randomBytes(16)
  const h = crypto.scryptSync(pw.normalize('NFKC'), salt, 32, SCRYPT)
  return `scrypt$${SCRYPT.N}$${salt.toString('base64url')}$${h.toString('base64url')}`
}
export function verifyPassword (pw, stored) {
  const [alg, N, salt, hash] = String(stored).split('$')
  if (alg !== 'scrypt') return false
  const want = Buffer.from(hash, 'base64url')
  const got = crypto.scryptSync(String(pw).normalize('NFKC'), Buffer.from(salt, 'base64url'), want.length, { ...SCRYPT, N: Number(N) })
  return crypto.timingSafeEqual(want, got)
}
export function checkPasswordStrength (pw) {
  if (typeof pw !== 'string' || pw.length < 10) throw bad('Password must be at least 10 characters')
  if (pw.length > 256) throw bad('Password is too long')
}

// ---------- rate limiting (in-memory, sliding window) ----------
const buckets = new Map()
export function rateLimit (key, max, windowMs) {
  const t = now()
  let b = buckets.get(key)
  if (!b || b.reset < t) { b = { n: 0, reset: t + windowMs }; buckets.set(key, b) }
  if (++b.n > max) throw bad(`Too many attempts. Try again in ${Math.ceil((b.reset - t) / 60000)} min.`, 429)
}
export function rateReset (key) { buckets.delete(key) }
setInterval(() => { const t = now(); for (const [k, b] of buckets) if (b.reset < t) buckets.delete(k) }, 60000).unref()

// ---------- TOTP (RFC 6238, SHA-1, 6 digits, 30 s) ----------
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
export function base32 (buf) {
  let bits = 0; let val = 0; let out = ''
  for (const byte of buf) {
    val = (val << 8) | byte; bits += 8
    while (bits >= 5) { out += B32[(val >>> (bits - 5)) & 31]; bits -= 5 }
  }
  if (bits) out += B32[(val << (5 - bits)) & 31]
  return out
}
function unbase32 (s) {
  let bits = 0; let val = 0; const out = []
  for (const ch of s.replace(/=+$/, '').toUpperCase()) {
    const i = B32.indexOf(ch)
    if (i < 0) continue
    val = (val << 5) | i; bits += 5
    if (bits >= 8) { out.push((val >>> (bits - 8)) & 255); bits -= 8 }
  }
  return Buffer.from(out)
}
export function totpAt (secret, step) {
  const msg = Buffer.alloc(8)
  msg.writeBigUInt64BE(BigInt(step))
  const h = crypto.createHmac('sha1', unbase32(secret)).update(msg).digest()
  const o = h[19] & 15
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1e6).padStart(6, '0')
}
/** Returns the matched time-step (for replay protection) or 0. */
export function totpVerify (secret, code, lastStep = 0) {
  const c = String(code || '').replace(/\s/g, '')
  if (!/^\d{6}$/.test(c)) return 0
  const cur = Math.floor(now() / 30000)
  for (const step of [cur, cur - 1, cur + 1]) {
    if (step > lastStep && crypto.timingSafeEqual(Buffer.from(totpAt(secret, step)), Buffer.from(c))) return step
  }
  return 0
}

/** Verify a second factor (TOTP or one-time recovery code) for a user row. */
export function verifySecondFactor (user, code) {
  const secret = unseal(user.totp_secret)
  const step = totpVerify(secret, code, user.totp_last)
  if (step) { run('UPDATE users SET totp_last = ? WHERE id = ?', step, user.id); return true }
  const rc = sha256(String(code || '').trim().toLowerCase())
  const codes = JSON.parse(user.recovery || '[]')
  const i = codes.indexOf(rc)
  if (i >= 0) {
    codes.splice(i, 1)
    run('UPDATE users SET recovery = ? WHERE id = ?', JSON.stringify(codes), user.id)
    return true
  }
  return false
}
export function newRecoveryCodes () {
  const plain = Array.from({ length: 8 }, () => crypto.randomBytes(5).toString('hex'))
  return { plain, hashed: JSON.stringify(plain.map(sha256)) }
}
export { seal, unseal }

// ---------- request identity ----------
export function clientIp (req) {
  if (TRUST_PROXY) {
    const xf = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim()
    if (xf) return xf
  }
  return (req.socket.remoteAddress || '').replace(/^::ffff:/, '')
}
export function isSecure (req) {
  return !!req.socket.encrypted || (TRUST_PROXY && req.headers['x-forwarded-proto'] === 'https')
}
function cookies (req) {
  const out = {}
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=')
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim()
  }
  return out
}

export function createSession (user, req, res) {
  const token = randomToken()
  const keepIp = userSettings(user).logIp
  const ua = String(req.headers['user-agent'] || '').slice(0, 200)
  run('INSERT INTO sessions (user_id, token_hash, created_at, last_seen, expires_at, ip, ua) VALUES (?, ?, ?, ?, ?, ?, ?)',
    user.id, sha256(token), now(), now(), now() + SESSION_TTL, keepIp ? clientIp(req) : null, ua)
  res.setHeader('Set-Cookie', `sid=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_TTL / 1000}${isSecure(req) ? '; Secure' : ''}`)
}
export function clearSessionCookie (res) {
  res.setHeader('Set-Cookie', 'sid=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0')
}

/**
 * Identify the caller. Returns { user, via: 'session'|'token', scope, sessionId } or null.
 * `basicToken` lets WebDAV pass an API token extracted from HTTP Basic auth.
 */
export function authenticate (req, basicToken) {
  const t = now()
  const hdr = String(req.headers.authorization || '')
  const bearer = basicToken || (hdr.startsWith('Bearer ') ? hdr.slice(7).trim() : '')
  if (bearer) {
    const row = get('SELECT * FROM api_tokens WHERE token_hash = ?', sha256(bearer))
    if (!row || (row.expires_at && row.expires_at < t)) return null
    const user = get('SELECT * FROM users WHERE id = ?', row.user_id)
    if (!user || user.disabled) return null
    if (!row.last_used || t - row.last_used > 60000) run('UPDATE api_tokens SET last_used = ? WHERE id = ?', t, row.id)
    return { user, via: 'token', scope: row.scope }
  }
  const sid = cookies(req).sid
  if (!sid) return null
  const s = get('SELECT * FROM sessions WHERE token_hash = ?', sha256(sid))
  if (!s || s.expires_at < t) return null
  const user = get('SELECT * FROM users WHERE id = ?', s.user_id)
  if (!user || user.disabled) return null
  if (t - s.last_seen > 60000) run('UPDATE sessions SET last_seen = ? WHERE id = ?', t, s.id)
  return { user, via: 'session', scope: 'write', sessionId: s.id }
}

export function createApiToken (user, name, scope, days) {
  if (!['read', 'write'].includes(scope)) throw bad('Scope must be read or write')
  const token = 'hbr_' + randomToken(30)
  const exp = days > 0 ? now() + days * 86400000 : null
  const r = run('INSERT INTO api_tokens (user_id, name, token_hash, prefix, scope, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    user.id, String(name || 'token').slice(0, 60), sha256(token), token.slice(0, 9), scope, exp, now())
  return { id: Number(r.lastInsertRowid), token }
}

setInterval(() => run('DELETE FROM sessions WHERE expires_at < ?', now()), 3600000).unref()
export const listSessions = uid => all('SELECT id, created_at, last_seen, ip, ua FROM sessions WHERE user_id = ? ORDER BY last_seen DESC', uid)
