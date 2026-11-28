// Queue manager: creates items, enforces per-user slots, schedules, retention.
import fs from 'node:fs'
import path from 'node:path'
import parseTorrent, { toMagnetURI } from 'parse-torrent'
import { get, all, run, now, DIRS, bad, clamp, safeName, seal, userSettings, userLimits, log } from './core.js'
import { parseHttpUrl, fetchBuffer, cleanHeaders } from './net.js'
import { live, bus, getItem, getUser, setItem, parse, failItem, ensureQuota } from './state.js'
import * as torrent from './torrent.js'
import * as web from './web.js'
import * as usenet from './usenet.js'

const drivers = { torrent, web, usenet }
const ACTIVE = ['metadata', 'downloading']
const SEED_MODES = ['none', 'ratio', 'time', 'either']

// ---------- views ----------
export function itemView (row, detail = false) {
  const l = live.get(row.id)
  const o = parse(row.options, {})
  const files = parse(row.files, [])
  const downloaded = l?.downloaded ?? row.downloaded
  const { headers, ...opts } = o
  const v = {
    id: row.id,
    kind: row.kind,
    name: row.name,
    status: row.status,
    size: row.size,
    downloaded,
    uploaded: l?.uploaded ?? row.uploaded,
    progress: row.status === 'completed' || row.status === 'seeding' ? 1 : (row.size ? Math.min(1, downloaded / row.size) : 0),
    down: l?.down || 0,
    up: l?.up || 0,
    peers: l?.peers || 0,
    eta: l?.eta ?? null,
    error: row.error,
    priority: row.priority,
    private: !!row.private,
    infohash: row.infohash,
    startAt: row.start_at,
    createdAt: row.created_at,
    completedAt: row.completed_at,
    expiresAt: row.expires_at,
    fileCount: files.length,
    options: opts
  }
  if (detail) { v.source = row.source; v.files = files.map((f, i) => ({ index: i, ...f })) }
  return v
}

// ---------- creation ----------
function normOptions (kind, o = {}, s, base = {}) {
  const out = { ...base }
  if (o.expireDays !== undefined && o.expireDays !== null && o.expireDays !== '') out.expireDays = clamp(o.expireDays, 0, 3650)
  if (kind === 'torrent') {
    const mode = o.seedMode ?? out.seedMode ?? s.seedMode
    out.seedMode = SEED_MODES.includes(mode) ? mode : 'ratio'
    out.seedRatio = clamp(o.seedRatio ?? out.seedRatio ?? s.seedRatio, 0, 100)
    out.seedMinutes = clamp(o.seedMinutes ?? out.seedMinutes ?? s.seedMinutes, 0, 525600)
    out.sequential = !!(o.sequential ?? out.sequential ?? s.sequential)
    out.selectFirst = !!(o.selectFirst ?? out.selectFirst ?? s.selectFirst)
    if (o.trackers !== undefined) {
      out.trackers = (Array.isArray(o.trackers) ? o.trackers : String(o.trackers).split(/\s+/))
        .map(t => String(t).trim()).filter(t => /^(udp|https?|wss?):\/\/[^\s]+$/i.test(t)).slice(0, 20)
    }
  } else {
    out.speedLimit = clamp(o.speedLimit ?? out.speedLimit ?? (kind === 'web' ? s.webSpeedLimit : 0), 0, 1e10)
  }
  if (kind === 'web') {
    out.retries = clamp(o.retries ?? out.retries ?? 3, 0, 10)
    if (o.filename) out.filename = safeName(o.filename)
    if (o.sha256) {
      const h = String(o.sha256).trim().toLowerCase()
      if (!/^[a-f0-9]{64}$/.test(h)) throw bad('SHA-256 checksum must be 64 hex characters')
      out.sha256 = h
    }
    if (o.headers !== undefined) {
      const h = cleanHeaders(o.headers)
      out.headers = Object.keys(h).length ? seal(JSON.stringify(h)) : '' // credentials encrypted at rest
      out.headerNames = Object.keys(h)
    }
  }
  return out
}

function detectKind (src, buf, fname) {
  if (buf) {
    if (/\.nzb$/i.test(fname) || buf.subarray(0, 2048).includes('<nzb')) return 'usenet'
    return 'torrent'
  }
  if (/^magnet:/i.test(src) || /^[a-f0-9]{40}$/i.test(src)) return 'torrent'
  if (/^https?:/i.test(src)) {
    const p = src.split(/[?#]/)[0]
    if (/\.torrent$/i.test(p)) return 'torrent'
    if (/\.nzb$/i.test(p)) return 'usenet'
    return 'web'
  }
  throw bad('Unrecognised source — expected a magnet link, info-hash, URL, .torrent or .nzb')
}

export async function addItem (user, spec) {
  const s = userSettings(user)
  let src = String(spec.source || '').trim()
  let buf = spec.file?.data ? Buffer.from(String(spec.file.data), 'base64') : null
  const fname = String(spec.file?.name || '')
  if (!src && !buf) throw bad('Nothing to add')
  const kind = ['torrent', 'web', 'usenet'].includes(spec.kind) ? spec.kind : detectKind(src, buf, fname)
  const customName = !!spec.name
  const options = normOptions(kind, spec.options, s, { customName })
  let name = spec.name ? safeName(spec.name) : ''
  let infohash = null
  let nzb = null

  if (kind === 'torrent') {
    if (!buf && /^https?:/i.test(src)) {
      const r = await fetchBuffer(src, { maxBytes: 10 << 20 })
      if (r.magnet) src = r.magnet; else buf = r.body
    }
    let parsed
    try { parsed = await parseTorrent(buf || src) } catch { throw bad('Not a valid torrent or magnet link') }
    infohash = parsed.infoHash
    if (!infohash) throw bad('Only v1/hybrid torrents are supported')
    if (get('SELECT 1 AS x FROM items WHERE user_id = ? AND infohash = ?', user.id, infohash)) throw bad('This torrent is already in your list', 409)
    if (buf) {
      const tf = path.join(DIRS.torrentFiles, infohash + '.torrent')
      if (!fs.existsSync(tf)) fs.writeFileSync(tf, buf)
    }
    try { src = toMagnetURI({ infoHash: infohash, name: parsed.name, announce: parsed.announce }) } catch { src = `magnet:?xt=urn:btih:${infohash}` }
    name ||= safeName(parsed.name, infohash)
  } else if (kind === 'usenet') {
    if (!s.usenet.length) throw bad('Add a Usenet provider in Settings before adding NZBs')
    if (!buf) {
      const r = await fetchBuffer(src, { maxBytes: 64 << 20 })
      if (!r.body) throw bad('Could not fetch NZB')
      buf = r.body
    }
    const files = usenet.parseNzb(buf)
    nzb = buf
    let fromUrl = ''
    if (!fname && src) { try { fromUrl = decodeURIComponent(path.posix.basename(new URL(src).pathname)) } catch {} }
    name ||= safeName((fname || fromUrl).replace(/\.nzb$/i, '') || files[0].name)
  } else {
    const u = parseHttpUrl(src)
    src = u.href
    let base = ''
    try { base = decodeURIComponent(path.posix.basename(u.pathname)) } catch {}
    name ||= safeName(options.filename || base || u.hostname)
  }

  const startAt = Number(spec.startAt) > now() ? Number(spec.startAt) : null
  const r = run(`INSERT INTO items (user_id, kind, name, status, source, infohash, options, priority, private, start_at, created_at)
                 VALUES (?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?)`,
  user.id, kind, name, src, infohash, JSON.stringify(options), clamp(spec.priority, -1, 1),
  (spec.private ?? s.privateByDefault) ? 1 : 0, startAt, now())
  const id = Number(r.lastInsertRowid)
  if (nzb) fs.writeFileSync(path.join(DIRS.nzb, id + '.nzb'), nzb)
  bus.emit('change', user.id)
  schedule()
  return itemView(getItem(id), true)
}

// ---------- mutation ----------
function startItem (item) {
  try { drivers[item.kind].start(item) } catch (e) { log('start failed', item.id, e); failItem(item.id, e.message) }
}
function stopItem (item) {
  try { drivers[item.kind].stop(item) } catch (e) { log('stop failed', item.id, e.message) }
}

export function itemAction (item, action) {
  const st = item.status
  switch (action) {
    case 'pause':
      if (!['queued', 'metadata', 'downloading', 'seeding', 'selecting'].includes(st)) throw bad('Nothing to pause')
      stopItem(item)
      setItem(item.id, { status: 'paused', downloaded: live.get(item.id)?.downloaded ?? item.downloaded })
      break
    case 'resume':
    case 'retry':
      if (!['paused', 'error'].includes(st)) throw bad('Item is not paused')
      setItem(item.id, { status: 'queued', error: '', start_at: null })
      break
    case 'force':
      if (!['queued', 'paused', 'error'].includes(st)) throw bad('Item is already running')
      setItem(item.id, { status: 'queued', error: '', start_at: null })
      startItem(getItem(item.id))
      break
    case 'stopSeeding':
      if (st !== 'seeding') throw bad('Item is not seeding')
      stopItem(item)
      setItem(item.id, { status: 'completed' })
      break
    default: throw bad('Unknown action')
  }
  schedule()
}

export function removeItem (item) {
  try { drivers[item.kind].remove(item) } catch (e) { log('remove failed', item.id, e.message) }
  live.delete(item.id)
  run('DELETE FROM items WHERE id = ?', item.id)
  bus.emit('change', item.user_id)
}

export function patchItem (user, item, body) {
  const s = userSettings(user)
  const fields = {}
  let o = parse(item.options, {})
  if (body.name !== undefined) { fields.name = safeName(body.name); o.customName = true }
  if (body.priority !== undefined) fields.priority = clamp(body.priority, -1, 1)
  if (body.private !== undefined) fields.private = body.private ? 1 : 0
  if (body.startAt !== undefined) fields.start_at = Number(body.startAt) > now() ? Number(body.startAt) : null
  if (body.options) {
    const { headers, ...rest } = body.options
    o = normOptions(item.kind, headers === undefined ? rest : body.options, s, o)
    if (item.completed_at && o.expireDays !== undefined) {
      fields.expires_at = o.expireDays > 0 ? item.completed_at + o.expireDays * 86400000 : null
    }
  }
  let requeue = false
  let reselect = false
  if (Array.isArray(body.files)) {
    if (item.kind !== 'torrent') throw bad('File selection is only available for torrents')
    const files = parse(item.files, [])
    if (!files.length) throw bad('File list is not available yet')
    const sel = new Set(body.files.map(Number))
    files.forEach((f, i) => { f.selected = sel.has(i) })
    if (!files.some(f => f.selected)) throw bad('Select at least one file')
    const size = files.reduce((a, f) => a + (f.selected ? f.size : 0), 0)
    try { ensureQuota(item, size) } catch (e) { throw bad(e.message) }
    fields.files = files
    fields.size = size
    o.selectionConfirmed = true
    const needs = files.some(f => f.selected && !f.done)
    if (item.status === 'selecting') requeue = true
    else if (item.status === 'downloading') reselect = true
    else if (['completed', 'seeding'].includes(item.status) && needs) { stopItem(item); requeue = true }
  }
  fields.options = o
  if (requeue) fields.status = 'queued'
  setItem(item.id, fields)
  if (reselect) torrent.reselect(getItem(item.id))
  schedule()
  return itemView(getItem(item.id), true)
}

// ---------- scheduling ----------
let scheduled = false
export function schedule () {
  if (scheduled) return
  scheduled = true
  setImmediate(() => { scheduled = false; try { fillSlots() } catch (e) { log('queue error', e) } })
}

function fillSlots () {
  const queued = all("SELECT * FROM items WHERE status = 'queued' AND (start_at IS NULL OR start_at <= ?) ORDER BY priority DESC, id", now())
  const slots = new Map()
  for (const item of queued) {
    if (!slots.has(item.user_id)) {
      const user = getUser(item.user_id)
      const used = get(`SELECT COUNT(*) AS n FROM items WHERE user_id = ? AND status IN ('metadata', 'downloading')`, item.user_id).n
      slots.set(item.user_id, user.disabled ? 0 : userLimits(user).maxActive - used)
    }
    const free = slots.get(item.user_id)
    if (free <= 0) continue
    slots.set(item.user_id, free - 1)
    startItem(item)
  }
}

let ticks = 0
function tick () {
  try {
    torrent.tick()
    fillSlots()
    if (++ticks % 5 === 0) {
      for (const [id, l] of live) run('UPDATE items SET downloaded = ?, uploaded = ? WHERE id = ?', Math.round(l.downloaded || 0), Math.round(l.uploaded || 0), id)
    }
    if (ticks % 300 === 0) sweep()
  } catch (e) { log('tick error', e) }
}

/** Retention: delete finished items whose expiry has passed, and expired share links. */
function sweep () {
  for (const item of all('SELECT * FROM items WHERE expires_at IS NOT NULL AND expires_at < ?', now())) removeItem(item)
  run('DELETE FROM links WHERE expires_at IS NOT NULL AND expires_at < ?', now())
}

export function boot () {
  // Anything that was moving when the process stopped goes back through the queue.
  run(`UPDATE items SET status = 'queued' WHERE status IN (${ACTIVE.map(() => '?').join(',')})`, ...ACTIVE)
  for (const item of all("SELECT * FROM items WHERE status = 'seeding'")) startItem(item)
  sweep()
  setInterval(tick, 1000)
}

export async function shutdown () {
  for (const [id, l] of live) run('UPDATE items SET downloaded = ?, uploaded = ? WHERE id = ?', Math.round(l.downloaded || 0), Math.round(l.uploaded || 0), id)
  await torrent.shutdown()
}
export { torrent }
