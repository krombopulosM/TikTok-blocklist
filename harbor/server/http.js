// Minimal HTTP toolkit: router, JSON bodies, hardened file streaming.
import fs from 'node:fs'
import path from 'node:path'
import { HttpError, bad, log } from './core.js'
import { authenticate, clientIp, isSecure } from './auth.js'

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.ico': 'image/x-icon',
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.webm': 'video/webm', '.mkv': 'video/x-matroska', '.mov': 'video/quicktime', '.avi': 'video/x-msvideo', '.ts': 'video/mp2t',
  '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.flac': 'audio/flac', '.ogg': 'audio/ogg', '.opus': 'audio/ogg', '.wav': 'audio/wav', '.aac': 'audio/aac',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.avif': 'image/avif',
  '.vtt': 'text/vtt; charset=utf-8', '.srt': 'text/plain; charset=utf-8', '.txt': 'text/plain; charset=utf-8', '.nfo': 'text/plain; charset=utf-8',
  '.pdf': 'application/pdf', '.zip': 'application/zip'
}
export const mimeOf = name => MIME[path.extname(name).toLowerCase()] || 'application/octet-stream'
// Only passive media may render in the browser from our origin; everything else downloads.
const INLINE_OK = /^(video\/|audio\/|image\/(png|jpeg|gif|webp|avif)|text\/(vtt|plain))/

export const APP_CSP = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; media-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'"

export function securityHeaders (req, res) {
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('Referrer-Policy', 'no-referrer')
  res.setHeader('X-Frame-Options', 'DENY')
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin')
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), interest-cohort=()')
  res.setHeader('Content-Security-Policy', APP_CSP)
  if (isSecure(req)) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains')
}

export function json (res, status, body) {
  const data = Buffer.from(JSON.stringify(body))
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': data.length, 'Cache-Control': 'no-store' })
  res.end(data)
}

export function readBody (req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let n = 0
    req.on('data', c => {
      n += c.length
      if (n > limit) { reject(bad('Request body too large', 413)); req.destroy(); return }
      chunks.push(c)
    })
    req.on('end', () => {
      if (!n) return resolve({})
      try {
        const v = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        resolve(v && typeof v === 'object' ? v : {})
      } catch { reject(bad('Invalid JSON body')) }
    })
    req.on('error', reject)
  })
}

export function contentDisposition (name, inline) {
  const ascii = name.replace(/[^\x20-\x7e]|["\\]/g, '_')
  return `${inline ? 'inline' : 'attachment'}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`
}

/** Stream a file with Range support. Untrusted content never executes in our origin. */
export function sendFile (req, res, abs, { name, inline = false } = {}) {
  let st
  try { st = fs.statSync(abs) } catch { throw bad('File not found', 404) }
  if (!st.isFile()) throw bad('File not found', 404)
  const type = mimeOf(name || abs)
  const size = st.size
  let start = 0
  let end = size - 1
  let status = 200
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '')
  if (m && (m[1] || m[2])) {
    if (m[1]) { start = Number(m[1]); if (m[2]) end = Math.min(end, Number(m[2])) } else start = Math.max(0, size - Number(m[2]))
    if (start > end || start >= size) {
      res.writeHead(416, { 'Content-Range': `bytes */${size}` })
      return res.end()
    }
    status = 206
  }
  const headers = {
    'Content-Type': type,
    'Content-Length': size ? end - start + 1 : 0,
    'Accept-Ranges': 'bytes',
    'Last-Modified': st.mtime.toUTCString(),
    'Cache-Control': 'private, no-store',
    'Content-Disposition': contentDisposition(name || path.basename(abs), inline && INLINE_OK.test(type)),
    'Content-Security-Policy': "default-src 'none'; sandbox",
    'Cross-Origin-Resource-Policy': 'same-origin'
  }
  if (status === 206) headers['Content-Range'] = `bytes ${start}-${end}/${size}`
  res.writeHead(status, headers)
  if (req.method === 'HEAD' || !size) return res.end()
  const rs = fs.createReadStream(abs, { start, end })
  rs.on('error', () => res.destroy())
  res.on('close', () => rs.destroy())
  rs.pipe(res)
}

export class Router {
  constructor () { this.routes = [] }

  /**
   * opts.auth: 'none' | 'user' (default). opts.session: browser session only (no API tokens).
   * opts.admin: admin role. opts.limit: max JSON body bytes. opts.raw: handler manages the response.
   */
  add (method, pattern, opts, handler) {
    if (typeof opts === 'function') { handler = opts; opts = {} }
    const keys = []
    const re = new RegExp('^' + pattern.replace(/:(\w+)(\*)?/g, (_, k, star) => { keys.push(k); return star ? '(.*)' : '([^/]+)' }) + '/?$')
    this.routes.push({ method, re, keys, opts, handler })
  }

  async handle (req, res, url) {
    let allowed = false
    for (const r of this.routes) {
      const m = r.re.exec(url.pathname)
      if (!m) continue
      if (r.method !== req.method && !(r.method === 'GET' && req.method === 'HEAD')) { allowed = true; continue }
      const params = {}
      try { r.keys.forEach((k, i) => { params[k] = decodeURIComponent(m[i + 1]) }) } catch { throw bad('Bad path') }
      const ctx = { req, res, params, query: Object.fromEntries(url.searchParams), ip: clientIp(req), url }
      const mutating = !['GET', 'HEAD'].includes(req.method)
      if (r.opts.auth !== 'none') {
        const a = authenticate(req)
        if (!a) throw new HttpError(401, 'Not signed in')
        if (r.opts.session && a.via !== 'session') throw new HttpError(403, 'This action requires a browser session')
        if (r.opts.admin && a.user.role !== 'admin') throw new HttpError(403, 'Administrator access required')
        if (mutating && a.scope !== 'write' && !r.opts.readOnlyOk) throw new HttpError(403, 'This API token is read-only')
        // CSRF: cookie-authenticated writes must carry a header browsers never add cross-site.
        if (mutating && a.via === 'session' && req.headers['x-harbor'] !== '1') throw new HttpError(403, 'Missing CSRF header')
        ctx.user = a.user
        ctx.auth = a
      } else if (mutating && req.headers['x-harbor'] !== '1' && !r.opts.public) {
        throw new HttpError(403, 'Missing CSRF header')
      }
      if (mutating) ctx.body = await readBody(req, r.opts.limit || 1 << 20)
      const out = await r.handler(ctx)
      if (!r.opts.raw && !res.headersSent) json(res, 200, out ?? { ok: true })
      return true
    }
    if (allowed) throw new HttpError(405, 'Method not allowed')
    return false
  }
}

export function sendError (res, e) {
  const status = e instanceof HttpError ? e.status : (e.status && e.status < 600 ? e.status : 500)
  if (status >= 500) log('request error:', e)
  if (res.headersSent) return res.destroy()
  json(res, status, { error: status >= 500 && !(e instanceof HttpError) ? 'Internal error' : e.message, ...(e.extra || {}) })
}
