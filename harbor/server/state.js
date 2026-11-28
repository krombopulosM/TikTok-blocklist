// Shared item state used by the queue and by every download driver.
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { get, run, now, DIRS, insideDir, userSettings, userLimits, bad, log } from './core.js'
import { postJson } from './net.js'

export const bus = new EventEmitter()
bus.setMaxListeners(0)
/** id -> { downloaded, uploaded, down, up, peers, eta } for items that are currently moving. */
export const live = new Map()

export const getItem = id => get('SELECT * FROM items WHERE id = ?', id)
export const getUser = id => get('SELECT * FROM users WHERE id = ?', id)
export const parse = (s, d) => { try { return JSON.parse(s) } catch { return d } }

const COLS = new Set(['name', 'status', 'source', 'infohash', 'size', 'downloaded', 'uploaded', 'error', 'options', 'files', 'priority', 'private', 'start_at', 'completed_at', 'expires_at'])
export function setItem (id, fields) {
  const keys = Object.keys(fields).filter(k => COLS.has(k))
  if (!keys.length) return
  const vals = keys.map(k => (typeof fields[k] === 'object' && fields[k] !== null) ? JSON.stringify(fields[k]) : fields[k])
  run(`UPDATE items SET ${keys.map(k => k + ' = ?').join(', ')} WHERE id = ?`, ...vals, id)
  const row = get('SELECT user_id FROM items WHERE id = ?', id)
  if (row) bus.emit('change', row.user_id)
}

export function itemDir (item) {
  if (item.kind === 'torrent') return path.join(DIRS.torrents, item.infohash)
  return path.join(item.kind === 'web' ? DIRS.web : DIRS.usenet, String(item.id))
}
export function itemFilePath (item, index) {
  const f = parse(item.files, [])[index]
  if (!f) throw bad('No such file', 404)
  return { file: f, abs: insideDir(itemDir(item), f.path) }
}

export function usedBytes (userId, exceptId = 0) {
  return get("SELECT COALESCE(SUM(size), 0) AS n FROM items WHERE user_id = ? AND id != ? AND status != 'error'", userId, exceptId).n
}
/** Throws if `bytes` more would put the item's owner over quota. */
export function ensureQuota (item, bytes) {
  const user = getUser(item.user_id)
  const { quota } = userLimits(user)
  if (quota > 0 && usedBytes(user.id, item.id) + bytes > quota) {
    throw Object.assign(new Error('Storage quota exceeded'), { fatal: true })
  }
}

function notify (item, event) {
  const user = getUser(item.user_id)
  if (!user) return
  const s = userSettings(user)
  if (!s.webhookUrl || !s.webhookEvents.includes(event)) return
  const icon = event === 'completed' ? '✅' : '⚠️'
  postJson(s.webhookUrl, {
    event,
    content: `${icon} ${item.name} — ${event}${item.error ? ': ' + item.error : ''}`,
    item: { id: item.id, kind: item.kind, name: item.name, size: item.size, status: item.status, error: item.error }
  }).catch(e => log('webhook failed:', e.message))
}

/** Mark an item finished. `seeding` keeps it attached to the swarm. */
export function finishItem (id, { seeding = false, extra = {} } = {}) {
  const item = getItem(id)
  if (!item) return
  const user = getUser(item.user_id)
  const s = userSettings(user)
  const o = parse(item.options, {})
  const days = o.expireDays ?? s.retentionDays
  const t = now()
  const fields = {
    status: seeding ? 'seeding' : 'completed',
    error: '',
    completed_at: item.completed_at || t,
    expires_at: days > 0 ? (item.completed_at || t) + days * 86400000 : null,
    ...extra
  }
  if (s.scrubSource) fields.source = ''
  if (!seeding) live.delete(id)
  const first = !item.completed_at
  setItem(id, fields)
  if (first) notify({ ...item, ...fields }, 'completed')
}

export function failItem (id, message) {
  const item = getItem(id)
  if (!item) return
  live.delete(id)
  setItem(id, { status: 'error', error: String(message || 'Unknown error').slice(0, 300) })
  notify({ ...item, status: 'error', error: message }, 'error')
}

// ---------- rate helpers ----------
export class Meter {
  constructor () { this.rate = 0; this.acc = 0; this.t = now() }
  add (n) {
    this.acc += n
    const dt = now() - this.t
    if (dt >= 1000) {
      const inst = this.acc * 1000 / dt
      this.rate = this.rate ? this.rate * 0.6 + inst * 0.4 : inst
      this.acc = 0; this.t = now()
    }
  }
  get value () { return now() - this.t > 3000 ? 0 : Math.round(this.rate) }
}
export const sleep = (ms, signal) => new Promise((resolve, reject) => {
  const t = setTimeout(resolve, ms)
  signal?.addEventListener('abort', () => { clearTimeout(t); reject(new Error('aborted')) }, { once: true })
})
/** Shared byte-rate limiter: await take(n) after transferring n bytes. */
export class Throttle {
  constructor (rate) { this.rate = rate; this.start = now(); this.bytes = 0 }
  async take (n, signal) {
    if (!(this.rate > 0)) return
    this.bytes += n
    const ahead = this.bytes / this.rate * 1000 - (now() - this.start)
    if (ahead > 5) await sleep(Math.min(ahead, 5000), signal)
  }
}
