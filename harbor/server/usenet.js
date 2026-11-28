// Usenet driver: NZB parsing, pooled NNTP connections, yEnc decoding with positional
// writes so segments can arrive in any order. Users bring their own provider.
import fs from 'node:fs'
import net from 'node:net'
import tls from 'node:tls'
import path from 'node:path'
import { XMLParser } from 'fast-xml-parser'
import { DIRS, rmrf, safeName, unseal, userSettings, bad, ALLOW_PRIVATE } from './core.js'
import { assertHostAllowed, guardedLookup } from './net.js'
import { live, getItem, getUser, setItem, parse, finishItem, failItem, ensureQuota, Meter, Throttle } from './state.js'

const jobs = new Map() // id -> AbortController
const doneSegs = new Map() // id -> Set<message-id>, lets a paused job resume

const xml = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '', textNodeName: 'text', isArray: n => n === 'file' || n === 'segment' || n === 'group' })

export function parseNzb (buf) {
  let doc
  try { doc = xml.parse(buf.toString('utf8')) } catch { throw bad('Not a valid NZB file') }
  const list = doc?.nzb?.file
  if (!Array.isArray(list) || !list.length) throw bad('NZB contains no files')
  const used = new Set()
  return list.map((f, i) => {
    const subject = String(f.subject || '')
    let name = safeName((/"([^"]+)"/.exec(subject) || [])[1] || subject.replace(/\s*\(\d+\/\d+\)\s*$/, '').replace(/\s*yEnc.*$/i, ''), `file-${i + 1}`)
    while (used.has(name)) name = `${i + 1}-${name}`
    used.add(name)
    const segments = (f.segments?.segment || [])
      .map(s => ({ id: String(s.text ?? '').trim(), bytes: Number(s.bytes) || 0, number: Number(s.number) || 0 }))
      .filter(s => s.id)
      .sort((a, b) => a.number - b.number)
    return { name, segments, bytes: segments.reduce((a, s) => a + s.bytes, 0) }
  }).filter(f => f.segments.length)
}

export function yDecode (buf) {
  let pos = buf.indexOf('=ybegin ')
  if (pos < 0) throw new Error('Article is not yEnc encoded')
  let eol = buf.indexOf('\r\n', pos)
  const head = buf.toString('latin1', pos, eol)
  pos = eol + 2
  let begin = 1
  if (buf.toString('latin1', pos, pos + 7) === '=ypart ') {
    eol = buf.indexOf('\r\n', pos)
    begin = Number((/begin=(\d+)/.exec(buf.toString('latin1', pos, eol)) || [])[1]) || 1
    pos = eol + 2
  }
  const end = buf.indexOf('\r\n=yend', Math.max(0, pos - 2))
  if (end < 0) throw new Error('Truncated yEnc article')
  const out = Buffer.allocUnsafe(Math.max(0, end - pos))
  let n = 0
  let lineStart = true
  for (let i = pos; i < end; i++) {
    let b = buf[i]
    if (b === 13 || b === 10) { lineStart = true; continue }
    if (lineStart) {
      lineStart = false
      if (b === 46 && buf[i + 1] === 46) continue // NNTP dot-unstuffing
    }
    if (b === 61) b = buf[++i] - 64
    out[n++] = (b - 42) & 255
  }
  return { name: (/ name=(.+)$/.exec(head) || [])[1]?.trim(), offset: begin - 1, data: out.subarray(0, n) }
}

class Nntp {
  constructor (p) { this.p = p; this.buf = Buffer.alloc(0); this.waiter = null; this.err = null }

  connect () {
    const { host, port, tls: useTls } = this.p
    assertHostAllowed(host)
    const opts = { host, port, lookup: guardedLookup(ALLOW_PRIVATE) }
    this.sock = useTls ? tls.connect({ ...opts, servername: net.isIP(host) ? undefined : host }) : net.connect(opts)
    this.sock.setTimeout(60000, () => this.sock.destroy(new Error('NNTP timeout')))
    this.sock.on('data', d => { this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d; this.pump() })
    const fail = e => { this.err = e || new Error('NNTP connection closed'); this.pump() }
    this.sock.on('error', fail)
    this.sock.on('close', () => fail())
    return this.login()
  }

  async login () {
    const hi = await this.line()
    if (!/^20[01]/.test(hi)) throw new Error('NNTP refused: ' + hi)
    if (this.p.user) {
      let r = await this.cmd('AUTHINFO USER ' + this.p.user)
      if (r.startsWith('381')) r = await this.cmd('AUTHINFO PASS ' + this.p.pass)
      if (!r.startsWith('281')) throw Object.assign(new Error('Usenet login failed'), { fatal: true })
    }
  }

  pump () {
    const w = this.waiter
    if (!w) return
    const mark = w.block ? '\r\n.\r\n' : '\r\n'
    const i = this.buf.indexOf(mark, Math.max(0, w.from - mark.length))
    if (i >= 0) {
      this.waiter = null
      const out = this.buf.subarray(0, i + (w.block ? 2 : 0))
      this.buf = this.buf.subarray(i + mark.length)
      return w.resolve(w.block ? out : out.toString('latin1'))
    }
    w.from = this.buf.length
    if (this.err) { this.waiter = null; w.reject(this.err) }
  }

  wait (block) {
    return new Promise((resolve, reject) => { this.waiter = { block, from: 0, resolve, reject }; this.pump() })
  }

  line () { return this.wait(false) }
  cmd (c) { this.sock.write(c + '\r\n'); return this.line() }

  /** Returns the raw article body, or null if the provider does not have it. */
  async body (id) {
    const r = await this.cmd(`BODY <${id.replace(/[<>\r\n]/g, '')}>`)
    if (r.startsWith('222')) return this.wait(true)
    if (r.startsWith('430') || r.startsWith('423') || r.startsWith('451')) return null
    throw new Error('NNTP error: ' + r.slice(0, 80))
  }

  close () { try { this.sock?.destroy() } catch {} }
}

async function runJob (item, ac) {
  const id = item.id
  const user = getUser(item.user_id)
  const o = parse(item.options, {})
  const provider = userSettings(user).usenet[0]
  if (!provider) throw new Error('No Usenet provider configured — add one in Settings')
  const p = { ...provider, pass: unseal(provider.pass) }
  const files = parseNzb(fs.readFileSync(path.join(DIRS.nzb, id + '.nzb')))
  const total = files.reduce((a, f) => a + f.bytes, 0)
  ensureQuota(item, total)
  const dir = path.join(DIRS.usenet, String(id))
  fs.mkdirSync(dir, { recursive: true })
  setItem(id, { size: total, files: files.map(f => ({ path: f.name, size: f.bytes, selected: true, done: false })) })

  const done = doneSegs.get(id) || new Set()
  doneSegs.set(id, done)
  const fds = files.map(f => fs.openSync(path.join(dir, f.name), done.size ? 'r+' : 'w'))
  const tasks = []
  let downloaded = 0
  files.forEach((f, fi) => f.segments.forEach(s => { if (done.has(s.id)) downloaded += s.bytes; else tasks.push({ fi, ...s }) }))
  let missing = 0
  const meter = new Meter()
  const throttle = new Throttle(o.speedLimit)
  const conns = Math.min(Math.max(1, Number(p.connections) || 8), 30, tasks.length || 1)

  const worker = async () => {
    let c = null
    let failures = 0
    try {
      while (tasks.length && !ac.signal.aborted) {
        const t = tasks.pop()
        try {
          if (!c) { c = new Nntp(p); await c.connect() }
          const raw = await c.body(t.id)
          if (raw === null) missing++
          else {
            const part = yDecode(raw)
            fs.writeSync(fds[t.fi], part.data, 0, part.data.length, part.offset)
          }
          done.add(t.id)
          failures = 0
          downloaded += t.bytes
          meter.add(t.bytes)
          const down = meter.value
          live.set(id, { downloaded, uploaded: 0, down, up: 0, peers: conns, eta: down ? Math.round((total - downloaded) / down) : null })
          await throttle.take(t.bytes, ac.signal)
        } catch (e) {
          if (ac.signal.aborted) return
          tasks.push(t)
          c?.close(); c = null
          if (e.fatal || ++failures > 3) throw e
        }
      }
    } finally { c?.close() }
  }
  try {
    await Promise.all(Array.from({ length: conns }, worker))
  } finally {
    for (const fd of fds) try { fs.closeSync(fd) } catch {}
    setItem(id, { downloaded })
  }
  if (ac.signal.aborted) return
  doneSegs.delete(id)
  const out = files.map(f => ({ path: f.name, size: fs.statSync(path.join(dir, f.name)).size, selected: true, done: true }))
  const size = out.reduce((a, f) => a + f.size, 0)
  if (missing) {
    setItem(id, { files: out, size })
    throw new Error(`${missing} article(s) missing on the provider — files may need par2 repair`)
  }
  finishItem(id, { extra: { files: out, size, downloaded: size } })
}

export function start (item) {
  const ac = new AbortController()
  jobs.set(item.id, ac)
  setItem(item.id, { status: 'downloading', error: '' })
  runJob(item, ac)
    .catch(e => { if (!ac.signal.aborted) failItem(item.id, e.message) })
    .finally(() => { if (jobs.get(item.id) === ac) jobs.delete(item.id) })
}
export function stop (item) {
  jobs.get(item.id)?.abort()
  jobs.delete(item.id)
  live.delete(item.id)
}
export function remove (item) {
  stop(item)
  doneSegs.delete(item.id)
  setTimeout(() => { rmrf(path.join(DIRS.usenet, String(item.id))); rmrf(path.join(DIRS.nzb, item.id + '.nzb')) }, 200)
}
