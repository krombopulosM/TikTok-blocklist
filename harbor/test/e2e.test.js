// End-to-end tests: boots a real server against a temp data dir and exercises
// web, torrent (local tracker + seeder) and usenet (mock NNTP server) downloads.
import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import net from 'node:net'
import http from 'node:http'
import path from 'node:path'
import crypto from 'node:crypto'
import WebTorrent from 'webtorrent'
import { Server as Tracker } from 'bittorrent-tracker'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'harbor-test-'))
const PORT = 18000 + Math.floor(Math.random() * 1000)
const BASE = `http://127.0.0.1:${PORT}`
let proc, fileServer, tracker, seeder, nntp
const blob = crypto.randomBytes(1_500_000)
const sha = b => crypto.createHash('sha256').update(b).digest('hex')
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function client () {
  let cookie = ''
  const call = async (method, url, body, headers = {}) => {
    const res = await fetch(BASE + url, {
      method,
      headers: { 'x-harbor': '1', cookie, ...(body ? { 'content-type': 'application/json' } : {}), ...headers },
      body: body ? JSON.stringify(body) : undefined
    })
    const set = res.headers.get('set-cookie')
    if (set) cookie = set.split(';')[0]
    const type = res.headers.get('content-type') || ''
    return { status: res.status, headers: res.headers, data: type.includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer()) }
  }
  return { call, get cookie () { return cookie } }
}
async function waitFor (c, id, pred, ms = 30000) {
  const end = Date.now() + ms
  let last
  while (Date.now() < end) {
    last = (await c.call('GET', `/api/items/${id}`)).data
    if (pred(last)) return last
    if (last.status === 'error') throw new Error('item failed: ' + last.error)
    await sleep(250)
  }
  throw new Error('timeout waiting for item; last status ' + last?.status)
}

const admin = client()
const bob = client()

before(async () => {
  fileServer = http.createServer((req, res) => {
    if (req.url.startsWith('/feed.xml')) {
      const base = `http://127.0.0.1:${fileServer.address().port}`
      res.writeHead(200, { 'content-type': 'application/rss+xml' })
      return res.end(`<?xml version="1.0"?><rss xmlns:torznab="http://torznab.com/schemas/2015/feed"><channel>
        <item><title>Alpha Release 1080p</title><guid>g1</guid><link>${base}/alpha.bin</link><torznab:attr name="seeders" value="7"/><torznab:attr name="size" value="1500000"/></item>
        <item><title>Beta Release CAM</title><guid>g2</guid><enclosure url="${base}/beta.bin" length="5"/></item></channel></rss>`)
    }
    if (req.url === '/redirect') { res.writeHead(302, { location: '/blob.bin' }); return res.end() }
    const range = /bytes=(\d+)-/.exec(req.headers.range || '')
    const start = range ? Number(range[1]) : 0
    res.writeHead(range ? 206 : 200, { 'content-length': blob.length - start, 'content-disposition': 'attachment; filename="served name.bin"', ...(range ? { 'content-range': `bytes ${start}-${blob.length - 1}/${blob.length}` } : {}) })
    res.end(blob.subarray(start))
  }).listen(0, '127.0.0.1')
  proc = spawn(process.execPath, ['--no-warnings', 'server/index.js'], {
    env: { ...process.env, HARBOR_DATA: path.join(tmp, 'data'), PORT: String(PORT), HARBOR_ALLOW_PRIVATE_URLS: '1', HARBOR_TORRENT_DHT: '0' },
    stdio: ['ignore', 'inherit', 'inherit']
  })
  for (let i = 0; i < 50; i++) { try { await fetch(BASE + '/api/bootstrap'); break } catch { await sleep(100) } }
  let r = await admin.call('POST', '/api/auth/register', { username: 'admin', password: 'a long passphrase' })
  assert.equal(r.data.user.role, 'admin')
  r = await bob.call('POST', '/api/auth/register', { username: 'bob', password: 'another passphrase' })
  assert.equal(r.data.user.role, 'user')
})
after(async () => {
  proc?.kill('SIGTERM')
  fileServer?.close()
  nntp?.close()
  await new Promise(resolve => seeder ? seeder.destroy(resolve) : resolve())
  await new Promise(resolve => tracker ? tracker.close(resolve) : resolve())
  fs.rmSync(tmp, { recursive: true, force: true })
})

test('auth: CSRF header, wrong password, read-only tokens', async () => {
  const res = await fetch(BASE + '/api/items', { method: 'POST', headers: { cookie: admin.cookie, 'content-type': 'application/json' }, body: '{}' })
  assert.equal(res.status, 403)
  assert.equal((await client().call('POST', '/api/auth/login', { username: 'admin', password: 'nope' })).status, 401)
  assert.equal((await client().call('GET', '/api/items')).status, 401)
  const tok = (await admin.call('POST', '/api/account/tokens', { name: 't', scope: 'read', days: 1 })).data.token
  const auth = { authorization: 'Bearer ' + tok }
  assert.equal((await fetch(BASE + '/api/items', { headers: auth })).status, 200)
  assert.equal((await fetch(BASE + '/api/items', { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: '{"source":"http://x/y"}' })).status, 403)
  assert.equal((await fetch(BASE + '/api/account/sessions', { headers: auth })).status, 403, 'tokens cannot reach security endpoints')
  assert.equal((await bob.call('GET', '/api/admin/users')).status, 403)
})

test('web download: redirect, resume-capable, checksum, range, share link limits', async () => {
  const url = `http://127.0.0.1:${fileServer.address().port}/redirect`
  let r = await admin.call('POST', '/api/items', { source: url, options: { sha256: sha(blob), headers: { Cookie: 'secret=1' } } })
  assert.equal(r.status, 200, JSON.stringify(r.data))
  const id = r.data.added[0].id
  assert.deepEqual(r.data.added[0].options.headerNames, ['cookie'])
  assert.equal(r.data.added[0].options.headers, undefined, 'header values never leave the server')
  const it = await waitFor(admin, id, i => i.status === 'completed')
  assert.equal(it.name, 'served name.bin')
  r = await admin.call('GET', `/api/items/${id}/file/0`)
  assert.equal(sha(r.data), sha(blob))
  assert.match(r.headers.get('content-security-policy'), /sandbox/)
  r = await admin.call('GET', `/api/items/${id}/file/0`, null, { range: 'bytes=10-19' })
  assert.equal(r.status, 206)
  assert.deepEqual(r.data, blob.subarray(10, 20))
  assert.equal((await bob.call('GET', `/api/items/${id}`)).status, 404, 'other users cannot see the item')

  const link = (await admin.call('POST', `/api/items/${id}/links`, { file: 0, maxUses: 1 })).data.url
  assert.equal((await fetch(BASE + link)).status, 200)
  assert.equal((await fetch(BASE + link)).status, 404, 'link is dead after its download limit')

  r = await admin.call('POST', '/api/items', { source: url + '?bad', options: { sha256: 'a'.repeat(64) } })
  await assert.rejects(waitFor(admin, r.data.added[0].id, i => i.status === 'completed'), /Checksum mismatch/)
})

test('torrent: choose files first, download from swarm, instant cache for second user, privacy', async () => {
  tracker = new Tracker({ udp: false, ws: false, stats: false })
  await new Promise(resolve => tracker.listen(0, '127.0.0.1', resolve))
  const announce = `http://127.0.0.1:${tracker.http.address().port}/announce`
  const src = path.join(tmp, 'seed', 'Sample Pack')
  fs.mkdirSync(src, { recursive: true })
  const a = crypto.randomBytes(400_000); const b = crypto.randomBytes(900_000)
  fs.writeFileSync(path.join(src, 'a.bin'), a); fs.writeFileSync(path.join(src, 'b.mkv'), b)
  seeder = new WebTorrent({ dht: false, lsd: false, natUpnp: false, natPmp: false })
  const torrent = await new Promise(resolve => seeder.seed(src, { announce: [announce], private: true }, resolve))
  const file = { name: 'sample.torrent', data: Buffer.from(torrent.torrentFile).toString('base64') }

  let r = await admin.call('POST', '/api/cache/check', { hashes: [torrent.infoHash] })
  assert.equal(r.data[torrent.infoHash].cached, false)

  r = await admin.call('POST', '/api/items', { file, private: true, options: { selectFirst: true, seedMode: 'none' } })
  assert.equal(r.status, 200, JSON.stringify(r.data))
  const id = r.data.added[0].id
  let it = await waitFor(admin, id, i => i.status === 'selecting')
  assert.equal(it.files.length, 2)
  assert.equal((await admin.call('POST', '/api/items', { file })).status, 409, 'duplicate rejected')

  r = await admin.call('PATCH', `/api/items/${id}`, { files: [1] })
  assert.equal(r.status, 200, JSON.stringify(r.data))
  it = await waitFor(admin, id, i => i.status === 'completed')
  assert.equal(it.size, b.length)
  assert.equal(it.files[0].selected, false)
  r = await admin.call('GET', `/api/items/${id}/file/1`)
  assert.equal(sha(r.data), sha(b))

  // admin's copy is private, so bob must not learn it exists…
  r = await bob.call('POST', '/api/cache/check', { hashes: [torrent.infoHash] })
  assert.equal(r.data[torrent.infoHash].cached, false)
  // …but admin extends the selection to everything, and makes it public
  await admin.call('PATCH', `/api/items/${id}`, { files: [0, 1], private: false })
  await waitFor(admin, id, i => i.status === 'completed' && i.files.every(f => f.done))
  r = await bob.call('POST', '/api/cache/check', { hashes: [torrent.infoHash] })
  assert.equal(r.data[torrent.infoHash].cached, true)

  // stop the seeder: bob's copy must complete from the server-side cache alone
  await new Promise(resolve => seeder.destroy(resolve)); seeder = null
  r = await bob.call('POST', '/api/items', { source: torrent.infoHash, options: { seedMode: 'none' } })
  const bid = r.data.added[0].id
  it = await waitFor(bob, bid, i => i.status === 'completed', 5000)
  assert.equal(it.name, 'Sample Pack')
  r = await bob.call('GET', `/api/items/${bid}/file/0`)
  assert.equal(sha(r.data), sha(a))

  // zip + WebDAV
  r = await bob.call('GET', `/api/items/${bid}/zip`)
  assert.equal(r.data.subarray(0, 2).toString(), 'PK')
  const tok = (await bob.call('POST', '/api/account/tokens', { name: 'dav', scope: 'read', days: 0 })).data.token
  const basic = { authorization: 'Basic ' + Buffer.from('bob:' + tok).toString('base64') }
  assert.equal((await fetch(BASE + '/dav/', { method: 'PROPFIND' })).status, 401)
  let res = await fetch(BASE + '/dav/', { method: 'PROPFIND', headers: { ...basic, depth: '1' } })
  assert.equal(res.status, 207)
  assert.match(await res.text(), /Sample%20Pack/)
  res = await fetch(BASE + '/dav/Sample%20Pack/b.mkv', { headers: basic })
  assert.equal(sha(Buffer.from(await res.arrayBuffer())), sha(b))

  // deleting one owner keeps the shared data; deleting the last one removes it
  await admin.call('DELETE', `/api/items/${id}`)
  assert.equal((await bob.call('GET', `/api/items/${bid}/file/0`)).status, 200)
  await bob.call('DELETE', `/api/items/${bid}`)
  await sleep(500)
  assert.equal(fs.existsSync(path.join(tmp, 'data', 'torrents', torrent.infoHash)), false)
})

test('usenet: NZB via mock NNTP provider with yEnc + dot-stuffing', async () => {
  const yenc = buf => {
    const out = []
    let line = []
    for (const byte of buf) {
      const c = (byte + 42) & 255
      if (c === 0 || c === 10 || c === 13 || c === 61 || (c === 46 && line.length === 0)) line.push(61, (c + 64) & 255); else line.push(c)
      if (line.length >= 128) { out.push(Buffer.from(line)); line = [] }
    }
    if (line.length) out.push(Buffer.from(line))
    return out
  }
  const payload = crypto.randomBytes(300_000)
  payload[0] = (46 - 42 + 256) & 255 // forces a leading "." on a line to exercise un-stuffing… (escaped by encoder)
  const partSize = 100_000
  const articles = new Map()
  const segs = []
  for (let i = 0, n = 1; i < payload.length; i += partSize, n++) {
    const chunk = payload.subarray(i, i + partSize)
    const id = `part${n}@test`
    const lines = [`=ybegin part=${n} total=3 line=128 size=${payload.length} name=data.bin`, `=ypart begin=${i + 1} end=${i + chunk.length}`,
      ...yenc(chunk).map(l => l.toString('latin1')), `=yend size=${chunk.length} part=${n}`]
    // NNTP dot-stuffing on the wire
    articles.set(id, Buffer.from(lines.map(l => (l.startsWith('.') ? '.' + l : l)).join('\r\n') + '\r\n.\r\n', 'latin1'))
    segs.push(`<segment bytes="${chunk.length}" number="${n}">${id}</segment>`)
  }
  let authed = 0
  nntp = net.createServer(sock => {
    sock.write('200 mock ready\r\n')
    let buf = ''
    sock.on('data', d => {
      buf += d.toString('latin1')
      let i
      while ((i = buf.indexOf('\r\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 2)
        if (line.startsWith('AUTHINFO USER')) sock.write('381 more\r\n')
        else if (line === 'AUTHINFO PASS hunter2') { authed++; sock.write('281 ok\r\n') } else if (line.startsWith('AUTHINFO PASS')) sock.write('481 bad\r\n')
        else if (line.startsWith('BODY ')) {
          const a = articles.get(line.slice(6, -1))
          if (a) { sock.write('222 body follows\r\n'); sock.write(a) } else sock.write('430 no such article\r\n')
        } else sock.write('500 what\r\n')
      }
    })
    sock.on('error', () => {})
  }).listen(0, '127.0.0.1')
  await new Promise(resolve => nntp.once('listening', resolve))

  const nzb = `<?xml version="1.0"?><nzb xmlns="http://www.newzbin.com/DTD/2003/nzb"><file poster="x" date="1" subject="[1/1] - &quot;data.bin&quot; yEnc (1/3)"><groups><group>alt.test</group></groups><segments>${segs.join('')}</segments></file></nzb>`
  const file = { name: 'My Release.nzb', data: Buffer.from(nzb).toString('base64') }
  assert.equal((await admin.call('POST', '/api/items', { file })).status, 400, 'needs a provider first')
  let r = await admin.call('PUT', '/api/account/settings', { usenet: [{ host: '127.0.0.1', port: nntp.address().port, tls: false, user: 'u', pass: 'hunter2', connections: 2 }] })
  assert.equal(r.status, 200, JSON.stringify(r.data))
  assert.equal(r.data.settings.usenet[0].pass, undefined, 'provider password is never returned')
  assert.equal(r.data.settings.usenet[0].hasPass, true)
  r = await admin.call('POST', '/api/items', { file })
  const id = r.data.added[0].id
  assert.equal(r.data.added[0].name, 'My Release')
  await waitFor(admin, id, i => i.status === 'completed')
  assert.ok(authed >= 1)
  r = await admin.call('GET', `/api/items/${id}/file/0`)
  assert.equal(sha(r.data), sha(payload))
})

test('feeds and indexer search', async () => {
  const url = `http://127.0.0.1:${fileServer.address().port}/feed.xml`
  let r = await bob.call('POST', '/api/feeds/preview', { url, include: 'release', exclude: 'cam' })
  assert.deepEqual(r.data.map(e => e.title), ['Alpha Release 1080p'])
  assert.equal((await bob.call('POST', '/api/feeds', { url, include: '(' })).status, 400, 'invalid regex rejected')
  const feed = (await bob.call('POST', '/api/feeds', { url, include: 'release', exclude: 'cam', kind: 'web' })).data
  r = await bob.call('POST', `/api/feeds/${feed.id}/run`, {})
  assert.deepEqual(r.data, { added: 1, matched: 1 })
  r = await bob.call('POST', `/api/feeds/${feed.id}/run`, {})
  assert.equal(r.data.added, 0, 'already-seen entries are not added twice')
  const items = (await bob.call('GET', '/api/items')).data
  assert.ok(items.some(i => i.kind === 'web'))

  await bob.call('PUT', '/api/account/settings', { indexers: [{ name: 'local', url, type: 'torznab', apikey: 'k' }] })
  r = await bob.call('GET', '/api/search?q=release')
  assert.equal(r.data.results.length, 2)
  assert.equal(r.data.results[0].seeders, 7)
})

test('2FA: enable, required at login, replay rejected, recovery code works once', async () => {
  const { totpAt } = await import('../server/auth.js').catch(() => ({}))
  const c = client()
  await c.call('POST', '/api/auth/register', { username: 'carol', password: 'carol passphrase' })
  const setup = (await c.call('POST', '/api/account/totp/setup', {})).data
  assert.match(setup.qr, /^data:image\/png/)
  const code = totpAt(setup.secret, Math.floor(Date.now() / 30000))
  const en = await c.call('POST', '/api/account/totp/enable', { code })
  assert.equal(en.data.recoveryCodes.length, 8)
  const c2 = client()
  let r = await c2.call('POST', '/api/auth/login', { username: 'carol', password: 'carol passphrase' })
  assert.equal(r.status, 401); assert.equal(r.data.twoFactor, true)
  r = await c2.call('POST', '/api/auth/login', { username: 'carol', password: 'carol passphrase', code })
  assert.equal(r.status, 401, 'a used code cannot be replayed')
  r = await c2.call('POST', '/api/auth/login', { username: 'carol', password: 'carol passphrase', code: en.data.recoveryCodes[0] })
  assert.equal(r.status, 200)
  r = await client().call('POST', '/api/auth/login', { username: 'carol', password: 'carol passphrase', code: en.data.recoveryCodes[0] })
  assert.equal(r.status, 401, 'recovery codes are single-use')
})

test('account deletion erases everything', async () => {
  const c = client()
  await c.call('POST', '/api/auth/register', { username: 'dave', password: 'dave passphrase' })
  assert.equal((await c.call('POST', '/api/account/delete', { password: 'wrong' })).status, 403)
  assert.equal((await c.call('POST', '/api/account/delete', { password: 'dave passphrase' })).status, 200)
  assert.equal((await c.call('GET', '/api/me')).status, 401)
})
