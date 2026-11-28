// Read-only WebDAV view of finished downloads, for mounting in media players / rclone.
// Authenticate with HTTP Basic: any username, an API token as the password.
import { all, HttpError } from './core.js'
import { authenticate, clientIp, rateLimit } from './auth.js'
import { parse, itemFilePath } from './state.js'
import { sendFile } from './http.js'

/** Folder name -> { item, files: [{ rel, index, size }] } with a redundant top-level folder stripped. */
export function libraryTree (userId) {
  const out = new Map()
  for (const item of all("SELECT * FROM items WHERE user_id = ? AND status IN ('completed', 'seeding') ORDER BY id", userId)) {
    const files = parse(item.files, []).map((f, index) => ({ rel: f.path.split(/[\\/]+/).filter(Boolean), index, size: f.size, ok: f.done && f.selected })).filter(f => f.ok)
    if (!files.length) continue
    if (files.every(f => f.rel.length > 1 && f.rel[0] === files[0].rel[0])) files.forEach(f => f.rel.shift())
    let name = item.name.replace(/\//g, '_')
    if (out.has(name)) name += ` [${item.id}]`
    out.set(name, { item, files })
  }
  return out
}

const esc = s => String(s).replace(/[<>&"']/g, c => `&#${c.charCodeAt(0)};`)
const href = segs => '/dav/' + segs.map(encodeURIComponent).join('/')
function entry (segs, isDir, size, mtime) {
  return `<D:response><D:href>${esc(href(segs) + (isDir && segs.length ? '/' : ''))}</D:href><D:propstat><D:prop>` +
    `<D:displayname>${esc(segs[segs.length - 1] || 'Harbor')}</D:displayname>` +
    (isDir ? '<D:resourcetype><D:collection/></D:resourcetype>' : `<D:resourcetype/><D:getcontentlength>${size}</D:getcontentlength>`) +
    `<D:getlastmodified>${new Date(mtime).toUTCString()}</D:getlastmodified>` +
    '</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>'
}

export function handleDav (req, res, url) {
  const ip = clientIp(req)
  if (req.method === 'OPTIONS') {
    res.writeHead(200, { DAV: '1', Allow: 'OPTIONS, GET, HEAD, PROPFIND', 'MS-Author-Via': 'DAV' })
    return res.end()
  }
  const m = /^Basic (.+)$/.exec(req.headers.authorization || '')
  const token = m ? Buffer.from(m[1], 'base64').toString('utf8').split(':').slice(1).join(':') : ''
  const auth = token ? authenticate(req, token) : null
  if (!auth) {
    if (token) rateLimit('dav:' + ip, 20, 15 * 60000)
    res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="Harbor", charset="UTF-8"' })
    return res.end()
  }
  if (!['GET', 'HEAD', 'PROPFIND'].includes(req.method)) throw new HttpError(405, 'Read-only')

  let segs
  try { segs = url.pathname.replace(/^\/dav\/?/, '').split('/').filter(Boolean).map(decodeURIComponent) } catch { throw new HttpError(400, 'Bad path') }
  const tree = libraryTree(auth.user.id)
  const depth = req.headers.depth === '0' ? 0 : 1
  const xml = []

  if (!segs.length) {
    if (req.method !== 'PROPFIND') throw new HttpError(405, 'Is a collection')
    xml.push(entry([], true, 0, Date.now()))
    if (depth) for (const [name, { item }] of tree) xml.push(entry([name], true, 0, item.completed_at || item.created_at))
  } else {
    const node = tree.get(segs[0])
    if (!node) throw new HttpError(404, 'Not found')
    const rest = segs.slice(1)
    const mtime = node.item.completed_at || node.item.created_at
    const exact = node.files.find(f => f.rel.length === rest.length && f.rel.every((p, i) => p === rest[i]))
    if (exact) {
      if (req.method !== 'PROPFIND') {
        const { abs } = itemFilePath(node.item, exact.index)
        return sendFile(req, res, abs, { name: rest[rest.length - 1], inline: true })
      }
      xml.push(entry(segs, false, exact.size, mtime))
    } else {
      const under = node.files.filter(f => f.rel.length > rest.length && rest.every((p, i) => f.rel[i] === p))
      if (!under.length) throw new HttpError(404, 'Not found')
      if (req.method !== 'PROPFIND') throw new HttpError(405, 'Is a collection')
      xml.push(entry(segs, true, 0, mtime))
      if (depth) {
        const seen = new Set()
        for (const f of under) {
          const child = f.rel[rest.length]
          if (seen.has(child)) continue
          seen.add(child)
          const isDir = f.rel.length > rest.length + 1
          xml.push(entry([...segs, child], isDir, f.size, mtime))
        }
      }
    }
  }
  const body = Buffer.from(`<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:">${xml.join('')}</D:multistatus>`)
  res.writeHead(207, { 'Content-Type': 'application/xml; charset=utf-8', 'Content-Length': body.length })
  res.end(body)
}
