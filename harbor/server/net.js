// Outbound HTTP with SSRF protection: every hop is checked, and DNS results are
// pinned through a guarded lookup so a hostname cannot rebind to an internal address.
import http from 'node:http'
import https from 'node:https'
import dns from 'node:dns'
import net from 'node:net'
import { ALLOW_PRIVATE, bad } from './core.js'

const blocked = new net.BlockList()
for (const [a, p] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 4], ['240.0.0.0', 4]]) {
  blocked.addSubnet(a, p, 'ipv4')
}
for (const [a, p] of [['::', 127], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8], ['64:ff9b::', 96]]) blocked.addSubnet(a, p, 'ipv6')

export function isPrivateIp (ip) {
  if (net.isIPv4(ip)) return blocked.check(ip, 'ipv4')
  if (net.isIPv6(ip)) {
    const m = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip)
    if (m) return blocked.check(m[1], 'ipv4')
    return blocked.check(ip, 'ipv6')
  }
  return true
}

export function guardedLookup (allowPrivate) {
  return (hostname, opts, cb) => {
    if (typeof opts === 'function') { cb = opts; opts = {} }
    dns.lookup(hostname, { ...opts, all: true }, (err, addrs) => {
      if (err) return cb(err)
      if (!allowPrivate && addrs.some(a => isPrivateIp(a.address))) {
        return cb(Object.assign(new Error('Destination address is not allowed'), { code: 'EBLOCKED' }))
      }
      if (opts.all) cb(null, addrs)
      else cb(null, addrs[0].address, addrs[0].family)
    })
  }
}

/** Validate a host (name or literal) for outbound connections of any protocol. */
export function assertHostAllowed (host, allowPrivate = ALLOW_PRIVATE) {
  const h = String(host || '').replace(/^\[|\]$/g, '')
  if (!h) throw bad('Missing host')
  if (allowPrivate) return
  if (net.isIP(h) ? isPrivateIp(h) : /^(localhost|.*\.local|.*\.internal|.*\.localhost)$/i.test(h)) {
    throw bad('Destination address is not allowed')
  }
}

export function parseHttpUrl (raw, allowPrivate = ALLOW_PRIVATE) {
  let u
  try { u = new URL(String(raw).trim()) } catch { throw bad('Invalid URL') }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw bad('Only http(s) URLs are supported')
  if (u.username || u.password) {
    // keep credentials out of logs/redirects: convert to a header at the call site instead
    throw bad('Put credentials in an Authorization header instead of the URL')
  }
  assertHostAllowed(u.hostname, allowPrivate)
  return u
}

const FORBIDDEN_HEADERS = new Set(['host', 'content-length', 'connection', 'transfer-encoding', 'upgrade', 'te', 'trailer'])
export function cleanHeaders (h) {
  const out = {}
  if (!h || typeof h !== 'object') return out
  for (const [k, v] of Object.entries(h)) {
    const key = String(k).trim().toLowerCase()
    if (!/^[a-z0-9-]{1,64}$/.test(key) || FORBIDDEN_HEADERS.has(key)) continue
    const val = String(v).replace(/[\r\n]/g, '').slice(0, 4096)
    if (val) out[key] = val
  }
  return out
}

/**
 * Open a GET request, following redirects (each hop re-validated).
 * Resolves { res, url } or { magnet } when a redirect points at a magnet link.
 */
export function openHttp (rawUrl, { headers = {}, allowPrivate = ALLOW_PRIVATE, timeout = 30000, signal, maxRedirects = 6 } = {}) {
  return new Promise((resolve, reject) => {
    let hops = 0
    const go = (raw, hdrs) => {
      let u
      try { u = parseHttpUrl(raw, allowPrivate) } catch (e) { return reject(e) }
      const mod = u.protocol === 'https:' ? https : http
      const req = mod.get(u, {
        headers: { 'user-agent': 'Harbor/1.0', accept: '*/*', ...hdrs },
        lookup: guardedLookup(allowPrivate),
        signal
      }, res => {
        const loc = res.headers.location
        if (res.statusCode >= 300 && res.statusCode < 400 && loc) {
          res.resume()
          if (/^magnet:/i.test(loc)) return resolve({ magnet: loc })
          if (++hops > maxRedirects) return reject(bad('Too many redirects'))
          let next
          try { next = new URL(loc, u) } catch { return reject(bad('Invalid redirect')) }
          const h2 = { ...hdrs }
          if (next.origin !== u.origin) { delete h2.authorization; delete h2.cookie } // never leak credentials cross-origin
          return go(next.href, h2)
        }
        resolve({ res, url: u })
      })
      req.setTimeout(timeout, () => req.destroy(new Error('Connection timed out')))
      req.on('error', reject)
    }
    go(rawUrl, cleanHeaders(headers))
  })
}

/** Fetch a small resource fully into memory. */
export async function fetchBuffer (url, opts = {}) {
  const max = opts.maxBytes || 16 * 1024 * 1024
  const r = await openHttp(url, opts)
  if (r.magnet) return { magnet: r.magnet }
  const { res } = r
  if (res.statusCode < 200 || res.statusCode >= 300) { res.resume(); throw bad(`Remote server responded ${res.statusCode}`, 502) }
  const chunks = []
  let n = 0
  for await (const c of res) {
    n += c.length
    if (n > max) { res.destroy(); throw bad('Response too large', 502) }
    chunks.push(c)
  }
  return { body: Buffer.concat(chunks), type: res.headers['content-type'] || '' }
}

export async function postJson (url, payload, opts = {}) {
  const u = parseHttpUrl(url, opts.allowPrivate)
  const body = Buffer.from(JSON.stringify(payload))
  const mod = u.protocol === 'https:' ? https : http
  return new Promise((resolve, reject) => {
    const req = mod.request(u, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': body.length, 'user-agent': 'Harbor/1.0' },
      lookup: guardedLookup(opts.allowPrivate ?? ALLOW_PRIVATE)
    }, res => { res.resume(); res.on('end', () => resolve(res.statusCode)) })
    req.setTimeout(10000, () => req.destroy(new Error('timeout')))
    req.on('error', reject)
    req.end(body)
  })
}
