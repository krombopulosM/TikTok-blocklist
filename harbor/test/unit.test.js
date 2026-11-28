import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'

process.env.HARBOR_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'harbor-unit-'))
delete process.env.HARBOR_ALLOW_PRIVATE_URLS
const net = await import('../server/net.js')
const core = await import('../server/core.js')
const { yDecode } = await import('../server/usenet.js')

test('SSRF guard blocks internal destinations', async () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '192.168.1.1', '169.254.169.254', '172.20.0.1', '::1', 'fe80::1', 'fd00::1', '::ffff:10.0.0.1', '0.0.0.0', '100.64.0.1']) assert.equal(net.isPrivateIp(ip), true, ip)
  for (const ip of ['1.1.1.1', '8.8.8.8', '2606:4700::1111']) assert.equal(net.isPrivateIp(ip), false, ip)
  assert.throws(() => net.parseHttpUrl('http://127.0.0.1/x'))
  assert.throws(() => net.parseHttpUrl('http://[::1]/x'))
  assert.throws(() => net.parseHttpUrl('http://localhost:8080/'))
  assert.throws(() => net.parseHttpUrl('file:///etc/passwd'))
  assert.throws(() => net.parseHttpUrl('http://user:pw@example.com/'))
  assert.equal(net.parseHttpUrl('https://example.com/a').hostname, 'example.com')
  await assert.rejects(net.openHttp('http://localhost.localdomain.invalid./'), /./)
  // a public-looking name that resolves to loopback must be refused at connect time
  await assert.rejects(new Promise((resolve, reject) => net.guardedLookup(false)('localhost', {}, e => e ? reject(e) : resolve())), /not allowed/)
})

test('header sanitising', () => {
  assert.deepEqual(net.cleanHeaders({ Host: 'evil', 'X-A': 'b\r\nInjected: 1', 'bad name': 'x', Cookie: 'a=1' }), { 'x-a': 'bInjected: 1', cookie: 'a=1' })
})

test('secrets are sealed with authenticated encryption', () => {
  const s = core.seal('hunter2')
  assert.notEqual(s, 'hunter2'); assert.ok(!s.includes('hunter2'))
  assert.equal(core.unseal(s), 'hunter2')
  assert.equal(core.unseal(s.slice(0, -2) + 'AA'), '', 'tampered ciphertext is rejected')
})

test('path helpers refuse traversal', () => {
  assert.throws(() => core.insideDir('/data/x', '../y'))
  assert.throws(() => core.insideDir('/data/x', '/etc/passwd'))
  assert.equal(core.insideDir('/data/x', 'a/b'), '/data/x/a/b')
  assert.ok(!/[\\/]/.test(core.safeName('../../etc/passwd')))
  assert.equal(core.safeName('..'), 'download')
})

test('yEnc decode', () => {
  const raw = Buffer.from('=ybegin line=128 size=3 name=t.bin\r\n' + String.fromCharCode(0x41 + 42, 61, (13 + 42 + 64) & 255, 0x42 + 42) + '\r\n=yend size=3\r\n', 'latin1')
  const d = yDecode(raw)
  assert.deepEqual([...d.data], [0x41, 13, 0x42])
  assert.equal(d.offset, 0); assert.equal(d.name, 't.bin')
})
