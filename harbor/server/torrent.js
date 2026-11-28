// Torrent driver. Data is stored once per infohash and shared between every item that
// references it ("instant" cached downloads); each item keeps its own file selection.
import fs from 'node:fs'
import path from 'node:path'
import WebTorrent from 'webtorrent'
import { get, run, now, DIRS, rmrf, serverSettings, userSettings, log, TORRENT_PORT, TORRENT_DHT } from './core.js'
import { live, getItem, getUser, setItem, parse, finishItem, failItem, ensureQuota } from './state.js'

let wt = null
/** infohash -> { torrent, items:Set<id>, files:[{path,size,done}], selKey, lastUp:Map<id,bytes> } */
const active = new Map()

function client () {
  if (wt) return wt
  const s = serverSettings()
  wt = new WebTorrent({
    dht: TORRENT_DHT,
    lsd: false,
    // url-list web seeds would let a crafted torrent make this server issue HTTP requests to arbitrary hosts
    webSeeds: process.env.HARBOR_TORRENT_WEBSEEDS === '1',
    natUpnp: process.env.HARBOR_TORRENT_UPNP === '1',
    natPmp: process.env.HARBOR_TORRENT_UPNP === '1',
    torrentPort: TORRENT_PORT,
    downloadLimit: s.torrentDownLimit || -1,
    uploadLimit: s.torrentUpLimit || -1
  })
  wt.on('error', err => {
    log('torrent client error:', err.message)
    for (const [, e] of active) for (const id of e.items) failItem(id, err.message)
    active.clear()
    wt = null
  })
  return wt
}
export function applyLimits () {
  if (!wt) return
  const s = serverSettings()
  wt.throttleDownload(s.torrentDownLimit || -1)
  wt.throttleUpload(s.torrentUpLimit || -1)
}

const torrentFile = hash => path.join(DIRS.torrentFiles, hash + '.torrent')
export const cacheRow = hash => {
  const r = get('SELECT * FROM cache WHERE infohash = ?', hash)
  return r ? { ...r, files: parse(r.files, []) } : null
}
function saveCache (hash, name, files) {
  run(`INSERT INTO cache (infohash, name, size, files, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(infohash) DO UPDATE SET files = excluded.files, updated_at = excluded.updated_at`,
  hash, name, files.reduce((a, f) => a + f.size, 0), JSON.stringify(files), now())
}

/**
 * Apply known metadata to an item. Returns false when the item must not proceed
 * (waiting for the user to choose files, or failed the quota check).
 */
function onMeta (item, cache) {
  const o = parse(item.options, {})
  let files = parse(item.files, [])
  const patch = {}
  if (!files.length) {
    files = cache.files.map(f => ({ path: f.path, size: f.size, selected: true, done: f.done }))
    if (!o.customName) patch.name = cache.name
  } else {
    files.forEach((f, i) => { f.done = !!cache.files[i]?.done })
  }
  patch.files = files
  patch.size = files.reduce((a, f) => a + (f.selected ? f.size : 0), 0)
  if (o.selectFirst && !o.selectionConfirmed && files.length > 1) {
    setItem(item.id, { ...patch, status: 'selecting' })
    return false
  }
  try { ensureQuota(item, patch.size) } catch (e) {
    setItem(item.id, patch)
    failItem(item.id, e.message)
    return false
  }
  setItem(item.id, patch)
  return true
}

function ensureEntry (item) {
  const hash = item.infohash
  let e = active.get(hash)
  if (e) return e
  const o = parse(item.options, {})
  const tf = torrentFile(hash)
  const input = fs.existsSync(tf) ? fs.readFileSync(tf) : (item.source.startsWith('magnet:') ? item.source : `magnet:?xt=urn:btih:${hash}`)
  const torrent = client().add(input, {
    path: path.join(DIRS.torrents, hash),
    deselect: true,
    strategy: o.sequential ? 'sequential' : 'rarest',
    announce: Array.isArray(o.trackers) && o.trackers.length ? o.trackers : undefined
  })
  e = { torrent, items: new Set(), files: null, selKey: null, lastUp: new Map() }
  active.set(hash, e)
  torrent.on('error', err => {
    log('torrent error', hash, err.message)
    for (const id of e.items) failItem(id, err.message)
    if (active.get(hash) === e) active.delete(hash)
  })
  torrent.on('ready', () => {
    if (active.get(hash) !== e) return
    try { if (!fs.existsSync(tf) && torrent.torrentFile) fs.writeFileSync(tf, torrent.torrentFile) } catch {}
    e.files = torrent.files.map(f => ({ path: f.path, size: f.length, done: f.length === 0 || f.progress === 1 }))
    saveCache(hash, torrent.name, e.files)
    for (const id of [...e.items]) attach(e, id)
    release(hash)
  })
  return e
}

function attach (e, id) {
  const item = getItem(id)
  if (!item) { e.items.delete(id); return }
  if (item.status !== 'seeding') {
    if (!onMeta(item, { name: e.torrent.name, files: e.files })) { e.items.delete(id); return }
    setItem(id, { status: 'downloading', error: '' })
  }
  applySelection(e)
}

function applySelection (e) {
  const t = e.torrent
  if (!t.ready) return
  const want = new Set()
  for (const id of e.items) {
    const item = getItem(id)
    if (!item || item.status !== 'downloading') continue
    parse(item.files, []).forEach((f, i) => { if (f.selected) want.add(i) })
  }
  const key = [...want].sort((a, b) => a - b).join(',')
  if (key === e.selKey) return
  e.selKey = key
  if (t.pieces.length) t.deselect(0, t.pieces.length - 1)
  t.files.forEach((f, i) => { if (want.has(i)) f.select() })
}

/** Drop the swarm connection once no item needs it (files stay on disk). */
function release (hash, cb) {
  const e = active.get(hash)
  if (!e || e.items.size) return cb?.()
  active.delete(hash)
  try { e.torrent.destroy({ destroyStore: false }, () => cb?.()) } catch { cb?.() }
}

export function start (item) {
  const hash = item.infohash
  const cache = cacheRow(hash)
  if (cache && item.status !== 'seeding') {
    if (!onMeta(item, cache)) return
    item = getItem(item.id)
    const files = parse(item.files, [])
    if (files.every(f => !f.selected || f.done)) {
      // Already on disk: instant completion, nothing to download.
      return finishItem(item.id, { extra: { downloaded: item.size } })
    }
  }
  const e = ensureEntry(item)
  e.items.add(item.id)
  if (e.torrent.ready && e.files) attach(e, item.id)
  else if (item.status !== 'seeding') setItem(item.id, { status: 'metadata', error: '' })
}

export function stop (item, cb) {
  live.delete(item.id)
  const e = active.get(item.infohash)
  if (!e) return cb?.()
  e.items.delete(item.id)
  e.lastUp.delete(item.id)
  if (e.items.size) { applySelection(e); return cb?.() }
  release(item.infohash, cb)
}

/** Re-evaluate the piece selection after an item's file choice changed mid-download. */
export function reselect (item) {
  const e = active.get(item.infohash)
  if (e) { e.selKey = null; applySelection(e) }
}

export function remove (item) {
  stop(item, () => {
    const others = get('SELECT COUNT(*) AS n FROM items WHERE infohash = ? AND id != ?', item.infohash, item.id).n
    if (others || active.has(item.infohash)) return
    rmrf(path.join(DIRS.torrents, item.infohash))
    rmrf(torrentFile(item.infohash))
    run('DELETE FROM cache WHERE infohash = ?', item.infohash)
  })
}

function seedingDone (item, uploaded) {
  const o = parse(item.options, {})
  const s = serverSettings()
  const mins = (now() - (item.completed_at || now())) / 60000
  const ratio = item.size ? uploaded / item.size : Infinity
  if (s.maxSeedMinutes > 0 && mins >= s.maxSeedMinutes) return true
  const byRatio = ratio >= (o.seedRatio ?? 1)
  const byTime = mins >= (o.seedMinutes ?? 60)
  switch (o.seedMode) {
    case 'ratio': return byRatio
    case 'time': return byTime
    case 'either': return byRatio || byTime
    default: return true
  }
}

export function tick () {
  for (const [hash, e] of active) {
    const t = e.torrent
    if (!t.ready || !e.files) {
      for (const id of e.items) live.set(id, { downloaded: 0, uploaded: 0, down: 0, up: 0, peers: t.numPeers, eta: null })
      continue
    }
    let changed = false
    t.files.forEach((f, i) => {
      if (!e.files[i].done && f.progress === 1) { e.files[i].done = true; changed = true }
    })
    if (changed) saveCache(hash, t.name, e.files)
    for (const id of [...e.items]) {
      const item = getItem(id)
      if (!item) { e.items.delete(id); continue }
      const files = parse(item.files, [])
      const prevUp = e.lastUp.get(id) ?? t.uploaded
      e.lastUp.set(id, t.uploaded)
      const prev = live.get(id)
      const uploaded = (prev?.uploaded ?? item.uploaded) + Math.max(0, t.uploaded - prevUp)
      if (item.status === 'downloading') {
        let downloaded = 0
        let allDone = true
        files.forEach((f, i) => {
          if (!f.selected) return
          downloaded += e.files[i].done ? f.size : Math.min(f.size, t.files[i].downloaded)
          if (!e.files[i].done) allDone = false
        })
        const left = item.size - downloaded
        live.set(id, { downloaded, uploaded, down: t.downloadSpeed, up: t.uploadSpeed, peers: t.numPeers, eta: t.downloadSpeed > 0 ? Math.round(left / t.downloadSpeed) : null })
        if (changed || allDone) files.forEach((f, i) => { f.done = e.files[i].done })
        if (allDone) {
          const o = parse(item.options, {})
          const seed = o.seedMode && o.seedMode !== 'none'
          finishItem(id, { seeding: seed, extra: { files, downloaded: item.size, uploaded } })
          if (!seed) { e.items.delete(id); e.lastUp.delete(id) }
          e.selKey = null
          applySelection(e)
        } else if (changed) setItem(id, { files })
      } else if (item.status === 'seeding') {
        live.set(id, { downloaded: item.size, uploaded, down: 0, up: t.uploadSpeed, peers: t.numPeers, eta: null })
        if (seedingDone(item, uploaded)) {
          e.items.delete(id); e.lastUp.delete(id)
          finishItem(id, { extra: { uploaded } })
        }
      } else {
        e.items.delete(id)
      }
    }
    release(hash)
  }
}

/** Which of the given infohashes can complete instantly. Respects per-item privacy. */
export function checkCached (hashes, userId) {
  const shared = serverSettings().sharedCache
  const out = {}
  for (const h of hashes) {
    const c = cacheRow(h)
    const complete = !!c && c.files.length > 0 && c.files.every(f => f.done)
    // Only reveal availability if the caller already owns it or a non-private item references it.
    const visible = complete && !!get(
      `SELECT 1 AS x FROM items WHERE infohash = ? AND (user_id = ? OR (private = 0 AND ? = 1)) LIMIT 1`, h, userId, shared ? 1 : 0)
    out[h] = visible ? { cached: true, name: c.name, size: c.size, files: c.files.length } : { cached: false }
  }
  return out
}

export function stats () {
  return { torrents: active.size, down: wt?.downloadSpeed || 0, up: wt?.uploadSpeed || 0 }
}
export function shutdown () { return new Promise(resolve => wt ? wt.destroy(() => resolve()) : resolve()) }
export { getUser, userSettings }
