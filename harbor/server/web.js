// Direct HTTP(S) download driver: resumable, throttled, checksum-verified.
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { once } from 'node:events'
import { DIRS, rmrf, safeName, unseal } from './core.js'
import { openHttp } from './net.js'
import { live, getItem, setItem, parse, finishItem, failItem, ensureQuota, Meter, Throttle, sleep } from './state.js'

const jobs = new Map() // id -> AbortController
const fatal = msg => Object.assign(new Error(msg), { fatal: true })

function nameFromDisposition (h) {
  if (!h) return ''
  const star = /filename\*\s*=\s*(?:UTF-8'')?([^;]+)/i.exec(h)
  if (star) { try { return decodeURIComponent(star[1].trim().replace(/^"|"$/g, '')) } catch {} }
  const plain = /filename\s*=\s*("([^"]*)"|[^;]+)/i.exec(h)
  return plain ? (plain[2] ?? plain[1]).trim() : ''
}

async function attempt (id, ac) {
  const item = getItem(id)
  const o = parse(item.options, {})
  const dir = path.join(DIRS.web, String(id))
  fs.mkdirSync(dir, { recursive: true })
  let name = parse(item.files, [])[0]?.path
  let offset = 0
  if (name) { try { offset = fs.statSync(path.join(dir, name + '.part')).size } catch {} }
  const headers = parse(unseal(o.headers), {})
  if (offset) headers.range = `bytes=${offset}-`

  const r = await openHttp(item.source, { headers, signal: ac.signal })
  if (r.magnet) throw fatal('This URL redirects to a magnet link — add it as a torrent instead')
  const { res, url } = r
  const code = res.statusCode
  if (code === 416 && offset) { res.resume(); fs.rmSync(path.join(dir, name + '.part'), { force: true }); throw new Error('Resume rejected, restarting') }
  if (code !== 200 && code !== 206) {
    res.resume()
    const e = new Error(`Server responded ${code}`)
    if (code >= 400 && code < 500 && code !== 408 && code !== 429) e.fatal = true
    throw e
  }
  if (code === 200) offset = 0 // server ignored the Range header: start over
  const len = Number(res.headers['content-length'])
  const total = Number.isFinite(len) ? offset + len : 0
  if (!name) {
    let fromUrl = ''
    try { fromUrl = decodeURIComponent(path.posix.basename(url.pathname)) } catch {}
    name = safeName(o.filename || nameFromDisposition(res.headers['content-disposition']) || fromUrl)
  }
  if (total) ensureQuota(item, total)
  setItem(id, {
    ...(o.customName ? {} : { name }),
    size: total,
    files: [{ path: name, size: total, selected: true, done: false }]
  })

  const part = path.join(dir, name + '.part')
  const ws = fs.createWriteStream(part, { flags: offset ? 'a' : 'w' })
  const meter = new Meter()
  const throttle = new Throttle(o.speedLimit)
  let downloaded = offset
  try {
    for await (const chunk of res) {
      if (!ws.write(chunk)) await once(ws, 'drain')
      downloaded += chunk.length
      meter.add(chunk.length)
      const down = meter.value
      live.set(id, { downloaded, uploaded: 0, down, up: 0, peers: 1, eta: total && down ? Math.round((total - downloaded) / down) : null })
      if (!total && downloaded % (64 << 20) < chunk.length) ensureQuota(item, downloaded)
      await throttle.take(chunk.length, ac.signal)
    }
  } finally {
    ws.end()
    await once(ws, 'close').catch(() => {})
    setItem(id, { downloaded })
  }
  if (total && downloaded !== total) throw new Error('Connection closed before the download finished')

  if (o.sha256) {
    const h = crypto.createHash('sha256')
    for await (const c of fs.createReadStream(part)) h.update(c)
    if (h.digest('hex') !== o.sha256) { fs.rmSync(part, { force: true }); throw fatal('Checksum mismatch — file deleted') }
  }
  fs.renameSync(part, path.join(dir, name))
  finishItem(id, { extra: { size: downloaded, downloaded, files: [{ path: name, size: downloaded, selected: true, done: true }] } })
}

export function start (item) {
  const id = item.id
  const ac = new AbortController()
  jobs.set(id, ac)
  setItem(id, { status: 'downloading', error: '' })
  const o = parse(item.options, {})
  const max = o.retries ?? 3
  ;(async () => {
    for (let n = 0; ; n++) {
      try { await attempt(id, ac); return } catch (e) {
        if (ac.signal.aborted) return
        if (e.fatal || n >= max) throw e
        setItem(id, { error: `${e.message} — retry ${n + 1}/${max}` })
        await sleep(Math.min(30000, 2000 * 2 ** n), ac.signal)
      }
    }
  })().catch(e => { if (!ac.signal.aborted) failItem(id, e.message) })
    .finally(() => { if (jobs.get(id) === ac) jobs.delete(id) })
}

export function stop (item) {
  jobs.get(item.id)?.abort()
  jobs.delete(item.id)
  live.delete(item.id)
}
export function remove (item) {
  stop(item)
  setTimeout(() => rmrf(path.join(DIRS.web, String(item.id))), 200)
}
