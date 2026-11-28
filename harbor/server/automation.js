// RSS automation and Torznab/Newznab indexer search.
import vm from 'node:vm'
import { XMLParser } from 'fast-xml-parser'
import { get, all, run, now, bad, unseal, userSettings, log, ALLOW_PRIVATE } from './core.js'
import { fetchBuffer } from './net.js'
import { getUser, parse } from './state.js'
import { addItem, torrent } from './engine.js'

const xml = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '', textNodeName: 'text', isArray: n => ['item', 'entry', 'torznab:attr', 'newznab:attr'].includes(n) })
const text = v => (v == null ? '' : typeof v === 'object' ? String(v.text ?? '') : String(v)).trim()

export function parseFeed (buf) {
  let doc
  try { doc = xml.parse(buf.toString('utf8')) } catch { throw bad('Feed is not valid XML', 502) }
  const items = doc?.rss?.channel?.item || doc?.feed?.entry || doc?.['rdf:RDF']?.item
  if (!Array.isArray(items)) {
    if (doc?.error) throw bad('Indexer error: ' + (doc.error.description || doc.error.code || 'unknown'), 502)
    return []
  }
  return items.map(it => {
    const attrs = {}
    for (const a of [...(it['torznab:attr'] || []), ...(it['newznab:attr'] || [])]) attrs[String(a.name).toLowerCase()] = String(a.value)
    let link = attrs.magneturl || it.enclosure?.url || ''
    if (!link) {
      const l = it.link
      link = Array.isArray(l) ? (l.find(x => x.rel === 'enclosure') || l[0])?.href || '' : (typeof l === 'object' && l ? l.href || text(l) : text(l))
    }
    return {
      title: text(it.title).slice(0, 300),
      link: String(link).trim(),
      guid: (text(it.guid) || text(it.id) || String(link)).slice(0, 500),
      size: Number(attrs.size || it.enclosure?.length || it.size) || 0,
      seeders: attrs.seeders !== undefined ? Number(attrs.seeders) : null,
      infohash: (attrs.infohash || (/btih:([a-f0-9]{40})/i.exec(link) || [])[1] || '').toLowerCase() || null,
      date: Date.parse(text(it.pubDate) || text(it.updated)) || null
    }
  }).filter(e => e.title && e.link)
}

/** Run a user-supplied regex in an isolated context with a hard time limit (no ReDoS). */
function safeTest (pattern, str) {
  if (!pattern) return null
  try { return !!vm.runInNewContext('new RegExp(p, "i").test(t)', { p: pattern, t: str }, { timeout: 50 }) } catch { return false }
}
export function validatePattern (p) {
  const s = String(p || '').slice(0, 300)
  if (s) { try { new RegExp(s) } catch { throw bad('Invalid filter expression: ' + s) } } // eslint-disable-line no-new
  return s
}
const matches = (feed, title) => safeTest(feed.include, title) !== false && safeTest(feed.exclude, title) !== true

export async function runFeed (feed, { dry = false } = {}) {
  const r = await fetchBuffer(feed.url, { maxBytes: 8 << 20 })
  if (!r.body) throw bad('Feed did not return a document', 502)
  const hits = parseFeed(r.body).filter(e => matches(feed, e.title))
  if (dry) return hits
  const user = getUser(feed.user_id)
  const first = !feed.last_checked
  let added = 0
  for (const e of hits) {
    if (get('SELECT 1 AS x FROM feed_seen WHERE feed_id = ? AND guid = ?', feed.id, e.guid)) continue
    run('INSERT OR IGNORE INTO feed_seen (feed_id, guid) VALUES (?, ?)', feed.id, e.guid)
    // An unfiltered feed would otherwise dump its whole backlog on first run.
    if (first && !feed.include) continue
    try {
      await addItem(user, { kind: feed.kind === 'auto' ? undefined : feed.kind, source: e.link, options: parse(feed.options, {}) })
      added++
    } catch (err) { if (err.status !== 409) log(`feed ${feed.id}: could not add "${e.title}": ${err.message}`) }
  }
  run('UPDATE feeds SET last_checked = ?, last_error = ?, matched = matched + ? WHERE id = ?', now(), '', added, feed.id)
  return { added, matched: hits.length }
}

export function startFeeds () {
  let busy = false
  setInterval(async () => {
    if (busy) return
    busy = true
    try {
      const due = all('SELECT * FROM feeds WHERE enabled = 1 AND (last_checked IS NULL OR last_checked + interval_min * 60000 <= ?)', now())
      for (const f of due) {
        try { await runFeed(f) } catch (e) {
          run('UPDATE feeds SET last_checked = ?, last_error = ? WHERE id = ?', now(), String(e.message).slice(0, 200), f.id)
        }
      }
    } finally { busy = false }
  }, 30000).unref()
}

export async function search (user, q, only) {
  const indexers = userSettings(user).indexers.filter(ix => !only || ix.name === only)
  if (!indexers.length) throw bad('No indexers configured — add a Torznab or Newznab indexer in Settings')
  const errors = []
  const lists = await Promise.all(indexers.map(async ix => {
    try {
      const u = new URL(ix.url)
      u.searchParams.set('t', 'search')
      u.searchParams.set('q', q)
      const key = unseal(ix.apikey)
      if (key) u.searchParams.set('apikey', key)
      // Indexers such as Jackett/Prowlarr normally live on a private network; admins may reach them.
      const r = await fetchBuffer(u.href, { maxBytes: 8 << 20, timeout: 20000, allowPrivate: ALLOW_PRIVATE || user.role === 'admin' })
      return parseFeed(r.body || Buffer.alloc(0)).map(e => ({ ...e, indexer: ix.name, kind: ix.type === 'newznab' ? 'usenet' : 'torrent' }))
    } catch (e) { errors.push(`${ix.name}: ${e.message}`); return [] }
  }))
  const results = lists.flat().sort((a, b) => (b.seeders ?? -1) - (a.seeders ?? -1) || b.size - a.size).slice(0, 300)
  const cached = torrent.checkCached([...new Set(results.map(r => r.infohash).filter(Boolean))], user.id)
  for (const r of results) r.cached = !!(r.infohash && cached[r.infohash]?.cached)
  return { results, errors }
}
