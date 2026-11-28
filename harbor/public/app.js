// Harbor web app: shell, authentication, downloads list, detail drawer, add dialog.
import { html, render, widths, $, $$, icon, S, api, attempt, reloadMe, bytes, speed, eta, ago, when, toast, copy, dialog, confirmBox, on, fileToBase64 } from './ui.js'
import { pages } from './pages.js'

const app = $('#app')
const view = { status: 'all', kind: 'all', q: '', sort: 'added', selected: new Set(), detail: null, tab: 'files' }
let events = null

const STATUS = {
  queued: 'Queued', metadata: 'Finding peers', selecting: 'Choose files', downloading: 'Downloading',
  paused: 'Paused', seeding: 'Seeding', completed: 'Completed', error: 'Failed'
}
const KIND_ICON = { torrent: 'magnet', usenet: 'news', web: 'globe' }
const MEDIA = /\.(mp4|m4v|webm|mov|mkv|mp3|m4a|flac|ogg|opus|wav|aac|png|jpe?g|gif|webp|avif)$/i

// ---------- boot ----------
async function boot () {
  try { S.boot = await api('GET', '/api/bootstrap') } catch { S.boot = { registration: 'open', firstRun: false } }
  try { await reloadMe() } catch { return showAuth() }
  enter()
}
document.addEventListener('harbor:signedout', () => { events?.close(); events = null; showAuth() })

// ---------- auth ----------
function showAuth (mode) {
  mode ||= S.boot.firstRun ? 'register' : 'login'
  const reg = mode === 'register'
  render(app, html`
    <div class="auth"><div class="card">
      <div class="brand"><img src="/icon.svg" alt="">Harbor</div>
      <p class="muted">${S.boot.firstRun ? 'Welcome. Create the administrator account to get started.' : reg ? 'Create an account. No email needed.' : 'Sign in to your downloads.'}</p>
      <form class="form" data-form="auth" data-mode="${mode}">
        <label class="field">Username<input type="text" name="username" autocomplete="username" required autofocus minlength="3" maxlength="32"></label>
        <label class="field">Password<input type="password" name="password" autocomplete="${reg ? 'new-password' : 'current-password'}" required minlength="${reg ? 10 : 1}">
          ${reg ? html`<span class="hint">At least 10 characters. A passphrase works well.</span>` : ''}</label>
        ${reg && S.boot.registration === 'invite' && !S.boot.firstRun ? html`<label class="field">Invite code<input type="text" name="invite" required autocomplete="off"></label>` : ''}
        <label class="field hide" id="code-field">Two-factor code<input type="text" name="code" inputmode="numeric" autocomplete="one-time-code" placeholder="6-digit code or recovery code"></label>
        <p class="err hide" id="auth-err"></p>
        <button class="btn primary" type="submit">${reg ? 'Create account' : 'Sign in'}</button>
      </form>
      ${S.boot.firstRun || S.boot.registration === 'closed' ? '' : html`<p class="foot">${reg ? 'Already have an account?' : 'New here?'} <a href="#" data-act="auth-mode" data-mode="${reg ? 'login' : 'register'}">${reg ? 'Sign in' : 'Create an account'}</a></p>`}
    </div></div>`)
}
on('auth-mode', el => showAuth(el.dataset.mode))
on('form:auth', async (data, form) => {
  const err = $('#auth-err')
  err.classList.add('hide')
  try {
    S.me = await api('POST', '/api/auth/' + form.dataset.mode, data)
    S.boot.firstRun = false
    enter()
  } catch (e) {
    if (e.data?.twoFactor) { $('#code-field').classList.remove('hide'); $('#code-field input').focus(); if (!data.code) return }
    err.textContent = e.message
    err.classList.remove('hide')
  }
})

// ---------- shell ----------
const NAV = [
  ['downloads', 'Downloads', 'download'], ['search', 'Search', 'search'], ['feeds', 'Feeds', 'rss'], ['links', 'Links', 'link'],
  ['integrations', 'Connect', 'plug'], ['settings', 'Settings', 'sliders'], ['security', 'Security', 'shield'], ['admin', 'Admin', 'users']
]
function enter () {
  render(app, html`
    <div class="shell">
      <nav class="side" aria-label="Main">
        <div class="brand"><img src="/icon.svg" alt="">Harbor</div>
        ${NAV.filter(n => n[0] !== 'admin' || S.me.user.role === 'admin').map(([id, label, ic]) => html`
          <a class="nav" href="#/${id}" data-nav="${id}">${icon(ic)}<span>${label}</span>${id === 'downloads' ? html`<span class="count" id="nav-count"></span>` : ''}</a>`)}
        <div class="spacer"></div>
        <div class="quota"><div class="meter" id="quota-meter"><i></i></div><span id="quota-text"></span></div>
        <div class="userbar">
          <b title="${S.me.user.username}">${S.me.user.username}</b>
          <button class="btn icon" data-act="theme" title="Toggle theme" aria-label="Toggle theme">${icon('sun')}</button>
          <button class="btn icon" data-act="logout" title="Sign out" aria-label="Sign out">${icon('logout')}</button>
        </div>
      </nav>
      <main class="main" id="main"></main>
    </div>
    <div class="scrim" data-act="close-detail"></div>
    <aside class="drawer" id="drawer" aria-label="Download details"></aside>`)
  connect()
  refresh().then(route)
  route()
}
function quota () {
  const l = S.me?.limits
  if (!l || !$('#quota-text')) return
  const used = S.items.reduce((a, i) => a + (i.status === 'error' ? 0 : i.size), 0)
  const pct = l.quota ? Math.min(100, used / l.quota * 100) : 0
  $('#quota-meter i').style.width = pct + '%'
  $('#quota-meter').classList.toggle('hot', pct > 90)
  $('#quota-text').textContent = l.quota ? `${bytes(used)} of ${bytes(l.quota)} used` : `${bytes(used)} used`
  const active = S.items.filter(i => ['downloading', 'metadata', 'queued'].includes(i.status)).length
  $('#nav-count').textContent = active || ''
  $('#nav-count').classList.toggle('hide', !active)
}
on('theme', () => {
  const cur = document.documentElement.dataset.theme || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')
  const next = cur === 'dark' ? 'light' : 'dark'
  document.documentElement.dataset.theme = next
  try { localStorage.setItem('theme', next) } catch {}
})
on('logout', async () => { await attempt(() => api('POST', '/api/auth/logout', {})); location.reload() })

function route () {
  if (!S.me) return
  let id = location.hash.replace(/^#\/?/, '').split('/')[0] || 'downloads'
  if (!NAV.some(n => n[0] === id) || (id === 'admin' && S.me.user.role !== 'admin')) id = 'downloads'
  for (const a of $$('[data-nav]')) a.classList.toggle('on', a.dataset.nav === id)
  closeDetail()
  const main = $('#main')
  if (id === 'downloads') renderDownloads(main)
  else Promise.resolve(pages[id](main)).catch(e => toast(e.message, true))
  document.title = `${NAV.find(n => n[0] === id)[1]} · Harbor`
}
window.addEventListener('hashchange', route)

// ---------- live data ----------
async function refresh () {
  S.items = await api('GET', '/api/items')
  quota()
  if ($('#dl-list')) renderList()
  if (view.detail) {
    const it = S.items.find(i => i.id === view.detail.id)
    if (!it) closeDetail()
    else if (it.status !== view.detail.status || it.fileCount !== view.detail.fileCount) openDetail(it.id, true)
  }
}
function connect () {
  events?.close()
  events = new EventSource('/api/events')
  let timer = null
  events.addEventListener('refresh', () => { clearTimeout(timer); timer = setTimeout(() => refresh().catch(() => {}), 120) })
  events.addEventListener('live', e => {
    const data = JSON.parse(e.data)
    let down = 0
    let up = 0
    for (const it of S.items) {
      const l = data[it.id]
      if (!l) { it.down = 0; it.up = 0; continue }
      ;[it.downloaded, it.down, it.up, it.peers, it.eta, it.uploaded] = l
      if (it.status === 'downloading' && it.size) it.progress = Math.min(1, it.downloaded / it.size)
      down += it.down; up += it.up
      const row = $(`.row[data-id="${it.id}"]`)
      if (row) {
        $('.stats', row).textContent = statsText(it)
        if (it.status === 'downloading') $('.bar i', row).style.width = (it.progress * 100).toFixed(1) + '%'
      }
    }
    const sp = $('#speeds')
    if (sp) sp.textContent = down || up ? `↓ ${speed(down)}   ↑ ${speed(up)}` : ''
  })
}

// ---------- downloads ----------
function statsText (it) {
  const pct = (it.progress * 100).toFixed(it.progress < 1 ? 1 : 0) + '%'
  switch (it.status) {
    case 'downloading':
      return [`${bytes(it.downloaded)} of ${bytes(it.size)} (${pct})`, it.down ? speed(it.down) : '', eta(it.eta),
        it.kind === 'torrent' ? `${it.peers} peer${it.peers === 1 ? '' : 's'}` : it.kind === 'usenet' ? `${it.peers} connections` : ''].filter(Boolean).join(' · ')
    case 'metadata': return `Looking for peers… ${it.peers ? it.peers + ' connected' : ''}`
    case 'seeding': return [bytes(it.size), `↑ ${speed(it.up)}`, `ratio ${(it.size ? it.uploaded / it.size : 0).toFixed(2)}`, `${it.peers} peer${it.peers === 1 ? '' : 's'}`].join(' · ')
    case 'completed': return [bytes(it.size), `${it.fileCount} file${it.fileCount === 1 ? '' : 's'}`, 'finished ' + ago(it.completedAt), it.expiresAt ? 'auto-deletes ' + ago(it.expiresAt) : ''].filter(Boolean).join(' · ')
    case 'paused': return it.size ? `${pct} of ${bytes(it.size)}` : 'Not started'
    case 'queued': return it.startAt && it.startAt > Date.now() ? `Scheduled for ${when(it.startAt)}` : 'Waiting for a free slot'
    case 'selecting': return `${it.fileCount} files · ${bytes(it.size)} — pick what to download`
    case 'error': return it.error || 'Something went wrong'
  }
  return ''
}
const GROUPS = {
  all: () => true,
  active: i => ['downloading', 'metadata', 'queued', 'selecting'].includes(i.status),
  seeding: i => i.status === 'seeding',
  completed: i => i.status === 'completed',
  paused: i => i.status === 'paused',
  error: i => i.status === 'error'
}
const SORTS = {
  added: (a, b) => b.id - a.id,
  name: (a, b) => a.name.localeCompare(b.name),
  size: (a, b) => b.size - a.size,
  progress: (a, b) => b.progress - a.progress,
  speed: (a, b) => (b.down + b.up) - (a.down + a.up)
}
function visibleItems () {
  const q = view.q.toLowerCase()
  return S.items.filter(i => GROUPS[view.status](i) && (view.kind === 'all' || i.kind === view.kind) && (!q || i.name.toLowerCase().includes(q))).sort(SORTS[view.sort])
}

function renderDownloads (main) {
  render(main, html`
    <div class="head">
      <h1>Downloads</h1>
      <button class="btn primary" data-act="add">${icon('plus')}Add</button>
      <div class="speeds num" id="speeds"></div>
    </div>
    <div class="toolbar">
      <div class="chips" id="chips"></div>
    </div>
    <div class="toolbar">
      <input class="search" type="search" placeholder="Filter by name   ( / )" data-input="dl-q" id="dl-q" value="${view.q}" aria-label="Filter downloads">
      <select data-change="dl-kind" aria-label="Type">
        ${[['all', 'All types'], ['torrent', 'Torrents'], ['usenet', 'Usenet'], ['web', 'Web']].map(([v, l]) => html`<option value="${v}" ${view.kind === v ? 'selected' : ''}>${l}</option>`)}
      </select>
      <select data-change="dl-sort" aria-label="Sort">
        ${[['added', 'Newest'], ['name', 'Name'], ['size', 'Size'], ['progress', 'Progress'], ['speed', 'Speed']].map(([v, l]) => html`<option value="${v}" ${view.sort === v ? 'selected' : ''}>${l}</option>`)}
      </select>
    </div>
    <div id="bulk"></div>
    <div id="dl-list"></div>`)
  renderList()
}

function renderList () {
  const items = visibleItems()
  const ids = new Set(S.items.map(i => i.id))
  for (const id of view.selected) if (!ids.has(id)) view.selected.delete(id)
  render($('#chips'), html`${Object.keys(GROUPS).map(g => {
    const n = S.items.filter(i => GROUPS[g](i) && (view.kind === 'all' || i.kind === view.kind)).length
    return html`<button class="chip ${view.status === g ? 'on' : ''}" data-act="dl-status" data-v="${g}">${g === 'error' ? 'Failed' : g[0].toUpperCase() + g.slice(1)}<span class="n num">${n}</span></button>`
  })}`)
  renderBulk()
  const list = $('#dl-list')
  if (!items.length) {
    return render(list, html`<div class="list"><div class="empty">${icon('inbox')}
      <b>${S.items.length ? 'Nothing matches these filters' : 'No downloads yet'}</b>
      <span>${S.items.length ? 'Try a different filter or search.' : 'Paste a magnet link, a URL, or drop a .torrent / .nzb file anywhere on this page.'}</span>
      ${S.items.length ? '' : html`<button class="btn primary" data-act="add">${icon('plus')}Add your first download</button>`}</div></div>`)
  }
  render(list, html`<div class="list">${items.map(rowTpl)}</div>`)
}
function rowTpl (it) {
  const canPause = ['queued', 'metadata', 'downloading', 'seeding', 'selecting'].includes(it.status)
  const canResume = ['paused', 'error'].includes(it.status)
  return html`
    <div class="row ${view.selected.has(it.id) ? 'sel' : ''}" data-id="${it.id}">
      <input type="checkbox" data-change="dl-select" ${view.selected.has(it.id) ? 'checked' : ''} aria-label="Select ${it.name}">
      <div class="kind ${it.kind}" title="${it.kind}">${icon(KIND_ICON[it.kind])}</div>
      <div class="body" data-act="open-detail">
        <div class="name" title="${it.name}">${it.name}</div>
        <div class="meta"><span class="badge ${it.status}">${it.status === 'queued' && it.startAt > Date.now() ? 'Scheduled' : STATUS[it.status]}</span>
          ${it.private ? html`<span class="badge" title="Private: hidden from cache checks">${icon('lock')}</span>` : ''}
          <span class="stats num">${statsText(it)}</span></div>
        <div class="bar ${it.status}"><i data-w="${(it.progress * 100).toFixed(1)}"></i></div>
      </div>
      <div class="acts">
        ${canPause ? html`<button class="btn icon" data-act="item-do" data-do="pause" title="Pause" aria-label="Pause">${icon('pause')}</button>` : ''}
        ${canResume ? html`<button class="btn icon" data-act="item-do" data-do="resume" title="${it.status === 'error' ? 'Retry' : 'Resume'}" aria-label="Resume">${icon(it.status === 'error' ? 'retry' : 'play')}</button>` : ''}
        ${it.status === 'completed' || it.status === 'seeding' ? html`<a class="btn icon opt" href="/api/items/${it.id}/${it.fileCount === 1 ? 'file/0' : 'zip'}" title="Download${it.fileCount === 1 ? '' : ' as zip'}" aria-label="Download">${icon('download')}</a>` : ''}
        <button class="btn icon opt" data-act="item-delete" title="Delete" aria-label="Delete">${icon('trash')}</button>
      </div>
    </div>`
}
function renderBulk () {
  const n = view.selected.size
  const el = $('#bulk')
  if (!el) return
  if (!n) return render(el, '')
  render(el, html`<div class="bulk">
    <b>${n} selected</b><span class="grow"></span>
    <button class="btn sm" data-act="bulk" data-do="pause">${icon('pause')}Pause</button>
    <button class="btn sm" data-act="bulk" data-do="resume">${icon('play')}Resume</button>
    <button class="btn sm" data-act="bulk" data-do="priority" data-p="1">${icon('up')}High priority</button>
    <button class="btn sm danger" data-act="bulk" data-do="delete">${icon('trash')}Delete</button>
    <button class="btn sm" data-act="bulk-all">Select all</button>
    <button class="btn sm" data-act="bulk-none">Clear</button>
  </div>`)
}
const rowId = el => Number(el.closest('[data-id]').dataset.id)
on('dl-status', el => { view.status = el.dataset.v; renderList() })
on('dl-kind', el => { view.kind = el.value; renderList() })
on('dl-sort', el => { view.sort = el.value; renderList() })
on('dl-q', el => { view.q = el.value; renderList() })
on('dl-select', el => {
  const id = rowId(el)
  if (el.checked) view.selected.add(id); else view.selected.delete(id)
  el.closest('.row').classList.toggle('sel', el.checked)
  renderBulk()
})
on('bulk-all', () => { for (const i of visibleItems()) view.selected.add(i.id); renderList() })
on('bulk-none', () => { view.selected.clear(); renderList() })
on('bulk', async el => {
  const ids = [...view.selected]
  if (el.dataset.do === 'delete' && !await confirmBox(`Delete ${ids.length} download${ids.length === 1 ? '' : 's'}?`, 'The files are removed from the server. This cannot be undone.', { ok: 'Delete' })) return
  await attempt(() => api('POST', '/api/bulk', { ids, action: el.dataset.do, priority: Number(el.dataset.p || 0) }))
  if (el.dataset.do === 'delete') view.selected.clear()
  refresh()
})
on('item-do', async el => {
  const id = el.closest('[data-id]') ? rowId(el) : view.detail.id
  await attempt(() => api('POST', `/api/items/${id}/action`, { action: el.dataset.do }))
  refresh()
})
on('item-delete', async el => {
  const id = el.closest('[data-id]') ? rowId(el) : view.detail.id
  const it = S.items.find(i => i.id === id)
  if (!await confirmBox('Delete this download?', `"${it?.name}" and its files are removed from the server.`, { ok: 'Delete' })) return
  await attempt(() => api('DELETE', `/api/items/${id}`), 'Deleted')
  if (view.detail?.id === id) closeDetail()
  refresh()
})

// ---------- detail drawer ----------
on('open-detail', el => openDetail(rowId(el)))
on('close-detail', closeDetail)
function closeDetail () {
  view.detail = null
  $('#drawer')?.classList.remove('open')
  $('.scrim')?.classList.remove('open')
}
async function openDetail (id, keepTab = false) {
  let it
  try { it = await api('GET', `/api/items/${id}`) } catch (e) { return toast(e.message, true) }
  view.detail = it
  if (!keepTab) view.tab = it.kind === 'torrent' || it.fileCount > 1 || it.status === 'completed' ? 'files' : 'options'
  renderDetail()
  $('#drawer').classList.add('open')
  $('.scrim').classList.add('open')
}
function renderDetail () {
  const it = view.detail
  const done = ['completed', 'seeding'].includes(it.status)
  const tabs = [['files', `Files (${it.files.length})`], ['options', 'Controls'], ['share', 'Share'], ['info', 'Info']]
  render($('#drawer'), html`
    <header>
      <div class="t"><h2>${it.name}</h2><button class="btn icon" data-act="close-detail" aria-label="Close">${icon('x')}</button></div>
      <div class="rowx"><span class="badge ${it.status}">${STATUS[it.status]}</span><span class="muted small num">${statsText(it)}</span></div>
      <div class="rowx">
        ${['queued', 'metadata', 'downloading', 'seeding', 'selecting'].includes(it.status) ? html`<button class="btn sm" data-act="item-do" data-do="pause">${icon('pause')}Pause</button>` : ''}
        ${['paused', 'error'].includes(it.status) ? html`<button class="btn sm" data-act="item-do" data-do="resume">${icon('play')}${it.status === 'error' ? 'Retry' : 'Resume'}</button>` : ''}
        ${['queued', 'paused'].includes(it.status) ? html`<button class="btn sm" data-act="item-do" data-do="force" title="Start now, ignoring the slot limit">${icon('bolt')}Force start</button>` : ''}
        ${it.status === 'seeding' ? html`<button class="btn sm" data-act="item-do" data-do="stopSeeding">Stop seeding</button>` : ''}
        ${done ? html`<a class="btn sm" href="/api/items/${it.id}/zip">${icon('zip')}Download zip</a>` : ''}
        <button class="btn sm danger" data-act="item-delete">${icon('trash')}Delete</button>
      </div>
    </header>
    <div class="tabs" role="tablist">${tabs.map(([id, l]) => html`<button class="tab ${view.tab === id ? 'on' : ''}" data-act="tab" data-tab="${id}" role="tab">${l}</button>`)}</div>
    <div class="content">${{ files: filesTab, options: optionsTab, share: shareTab, info: infoTab }[view.tab](it)}</div>`)
  if (view.tab === 'share') loadItemLinks()
}
on('tab', el => { view.tab = el.dataset.tab; renderDetail() })

function filesTab (it) {
  if (!it.files.length) return html`<div class="empty">${icon('inbox')}<b>No file list yet</b><span>${it.kind === 'torrent' ? 'It appears as soon as the torrent metadata arrives from peers.' : 'It appears once the download starts.'}</span></div>`
  const pick = it.kind === 'torrent'
  return html`
    ${it.status === 'selecting' ? html`<p class="notice warn" >Choose the files you want, then press <b>Save selection</b> to start.</p><br>` : ''}
    ${pick ? html`<div class="rowx" >
      <button class="btn sm" data-act="files-pick" data-v="all">All</button>
      <button class="btn sm" data-act="files-pick" data-v="none">None</button>
      <button class="btn sm" data-act="files-pick" data-v="video">Video only</button>
      <button class="btn sm" data-act="files-pick" data-v="big">Largest only</button>
      <span class="grow"></span><span class="muted small num" id="files-sum"></span>
      <button class="btn sm primary" data-act="files-save">Save selection</button>
    </div><br>` : ''}
    <div class="files">${it.files.map(f => {
      const i = f.path.lastIndexOf('/')
      const base = f.path.slice(i + 1)
      return html`<div class="file">
        ${pick ? html`<input type="checkbox" data-change="files-sum" data-i="${f.index}" data-size="${f.size}" ${f.selected ? 'checked' : ''} aria-label="Download ${base}">` : ''}
        <div class="p">${i >= 0 ? html`<span class="dir">${f.path.slice(0, i + 1)}</span>` : ''}${base}</div>
        <span class="sz num">${bytes(f.size)}</span>
        ${f.done && f.selected ? html`
          ${MEDIA.test(base) ? html`<button class="btn icon" data-act="play" data-i="${f.index}" title="Play in browser" aria-label="Play">${icon('play')}</button>` : ''}
          <a class="btn icon" href="/api/items/${it.id}/file/${f.index}" title="Download" aria-label="Download">${icon('download')}</a>
          <button class="btn icon" data-act="quick-link" data-i="${f.index}" title="Copy a 24-hour share link" aria-label="Copy link">${icon('link')}</button>`
          : (f.selected ? html`<span class="badge">pending</span>` : html`<span class="badge">skipped</span>`)}
      </div>`
    })}</div>`
}
function filesSum () {
  const boxes = $$('#drawer .file input[type=checkbox]')
  const sel = boxes.filter(b => b.checked)
  const el = $('#files-sum')
  if (el) el.textContent = `${sel.length} of ${boxes.length} · ${bytes(sel.reduce((a, b) => a + Number(b.dataset.size), 0))}`
}
on('files-sum', filesSum)
on('files-pick', el => {
  const boxes = $$('#drawer .file input[type=checkbox]')
  const v = el.dataset.v
  const max = Math.max(...boxes.map(b => Number(b.dataset.size)))
  boxes.forEach(b => {
    const name = view.detail.files[Number(b.dataset.i)].path
    b.checked = v === 'all' ? true : v === 'none' ? false : v === 'video' ? /\.(mp4|mkv|avi|mov|webm|m4v|ts|wmv)$/i.test(name) : Number(b.dataset.size) === max
  })
  filesSum()
})
on('files-save', async () => {
  const files = $$('#drawer .file input[type=checkbox]').filter(b => b.checked).map(b => Number(b.dataset.i))
  if (await attempt(() => api('PATCH', `/api/items/${view.detail.id}`, { files }), 'Selection saved')) { await refresh(); openDetail(view.detail.id, true) }
})

function optionsTab (it) {
  const o = it.options
  const local = it.startAt ? new Date(it.startAt - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 16) : ''
  return html`<form class="form" data-form="item-options">
    <label class="field">Name<input type="text" name="name" value="${it.name}" maxlength="200" required></label>
    <div class="cols">
      <label class="field">Queue priority<select name="priority">${[[1, 'High'], [0, 'Normal'], [-1, 'Low']].map(([v, l]) => html`<option value="${v}" ${it.priority === v ? 'selected' : ''}>${l}</option>`)}</select></label>
      <label class="field">Start at <span class="hint">leave empty to start when a slot is free</span><input type="datetime-local" name="startAt" value="${local}"></label>
    </div>
    ${it.kind === 'torrent' ? html`
      <h3>Seeding</h3>
      <div class="cols">
        <label class="field">After download<select name="seedMode">${[['none', "Don't seed"], ['ratio', 'Seed to ratio'], ['time', 'Seed for time'], ['either', 'Ratio or time, whichever first']].map(([v, l]) => html`<option value="${v}" ${o.seedMode === v ? 'selected' : ''}>${l}</option>`)}</select></label>
        <label class="field">Ratio<input type="number" name="seedRatio" min="0" max="100" step="0.1" value="${o.seedRatio ?? 1}"></label>
        <label class="field">Minutes<input type="number" name="seedMinutes" min="0" step="1" value="${o.seedMinutes ?? 60}"></label>
      </div>` : html`
      <label class="field">Speed limit (KB/s) <span class="hint">0 = unlimited. Applies from the next start or resume.</span><input type="number" name="speedLimit" min="0" step="1" value="${Math.round((o.speedLimit || 0) / 1024)}"></label>`}
    <h3>Privacy &amp; retention</h3>
    <label class="check"><input type="checkbox" name="private" ${it.private ? 'checked' : ''}><span><b>Private download</b><span class="hint">Never reveal to other users that this content is already on the server.</span></span></label>
    <label class="field">Auto-delete after (days) <span class="hint">Counted from completion. Empty uses your account default; 0 keeps it forever.</span><input type="number" name="expireDays" min="0" step="1" value="${o.expireDays ?? ''}"></label>
    <div class="end"><button class="btn primary" type="submit">Save changes</button></div>
  </form>`
}
on('form:item-options', async d => {
  const it = view.detail
  const options = { expireDays: d.expireDays }
  if (it.kind === 'torrent') Object.assign(options, { seedMode: d.seedMode, seedRatio: Number(d.seedRatio), seedMinutes: Number(d.seedMinutes) })
  else options.speedLimit = Number(d.speedLimit) * 1024
  const body = { name: d.name, priority: Number(d.priority), private: d.private, startAt: d.startAt ? new Date(d.startAt).getTime() : null, options }
  if (d.name === it.name) delete body.name
  await api('PATCH', `/api/items/${it.id}`, body)
  toast('Saved')
  await refresh()
  openDetail(it.id, true)
})

function shareTab (it) {
  const ready = it.files.filter(f => f.done && f.selected)
  if (!ready.length) return html`<div class="empty">${icon('link')}<b>Nothing to share yet</b><span>Links can be created once files have finished downloading.</span></div>`
  return html`
    <form class="form" data-form="link">
      <p class="muted small">Create an unguessable link that works without signing in — for a media player, a download manager, or another person. You control how long it lives.</p>
      <label class="field">What to share<select name="file">
        ${ready.length > 1 ? html`<option value="">Everything, as a .zip</option>` : ''}
        ${ready.map(f => html`<option value="${f.index}">${f.path}</option>`)}</select></label>
      <div class="cols">
        <label class="field">Expires after<select name="expiresHours">${[[1, '1 hour'], [24, '24 hours'], [168, '7 days'], [720, '30 days'], [0, 'Never']].map(([v, l]) => html`<option value="${v}" ${v === 24 ? 'selected' : ''}>${l}</option>`)}</select></label>
        <label class="field">Download limit <span class="hint">0 = unlimited</span><input type="number" name="maxUses" min="0" value="0"></label>
      </div>
      <label class="check"><input type="checkbox" name="ipLock"><span><b>Lock to first device</b><span class="hint">Only the first IP address that opens the link can keep using it.</span></span></label>
      <div class="end"><button class="btn primary" type="submit">${icon('link')}Create link</button></div>
    </form>
    <div id="new-link"></div><br>
    <h3>Active links for this download</h3><br>
    <div id="item-links" class="muted small">Loading…</div>`
}
async function loadItemLinks () {
  const el = $('#item-links')
  if (!el) return
  const links = (await api('GET', '/api/links')).filter(l => l.item_id === view.detail.id)
  if (!links.length) return render(el, 'None.')
  render(el, html`<div class="files">${links.map(l => html`<div class="file" data-link="${l.id}">
    <div class="p">${l.label}<div class="muted small">${l.expires_at ? 'expires ' + ago(l.expires_at) : 'no expiry'} · used ${l.uses}${l.max_uses ? '/' + l.max_uses : ''}×${l.ip_locked ? ' · device-locked' : ''}</div></div>
    <button class="btn sm danger" data-act="link-revoke">Revoke</button></div>`)}</div>`)
}
on('form:link', async d => {
  const r = await api('POST', `/api/items/${view.detail.id}/links`, { file: d.file === '' ? null : Number(d.file), expiresHours: Number(d.expiresHours), maxUses: Number(d.maxUses), ipLock: d.ipLock })
  const url = location.origin + r.url
  render($('#new-link'), html`<br><div class="secret"><code class="grow">${url}</code><button class="btn sm" data-act="copy" data-v="${url}">${icon('copy')}Copy</button></div><p class="hint">Shown once — Harbor stores only a hash of this link.</p>`)
  loadItemLinks()
})
on('copy', el => copy(el.dataset.v))
on('link-revoke', async el => {
  await attempt(() => api('DELETE', '/api/links/' + el.closest('[data-link]').dataset.link), 'Link revoked')
  el.closest('[data-link]').remove()
})
on('quick-link', async el => {
  const r = await attempt(() => api('POST', `/api/items/${view.detail.id}/links`, { file: Number(el.dataset.i), expiresHours: 24 }))
  if (r) copy(location.origin + r.url, '24-hour link copied')
})

function infoTab (it) {
  return html`<dl class="kv">
    <dt>Type</dt><dd>${it.kind}</dd>
    <dt>Size</dt><dd class="num">${bytes(it.size)}</dd>
    <dt>Added</dt><dd>${when(it.createdAt)}</dd>
    <dt>Completed</dt><dd>${when(it.completedAt)}</dd>
    ${it.expiresAt ? html`<dt>Auto-deletes</dt><dd>${when(it.expiresAt)}</dd>` : ''}
    ${it.infohash ? html`<dt>Info-hash</dt><dd class="mono">${it.infohash}</dd>` : ''}
    ${it.kind === 'torrent' ? html`<dt>Uploaded</dt><dd class="num">${bytes(it.uploaded)} (ratio ${(it.size ? it.uploaded / it.size : 0).toFixed(2)})</dd>
      <dt>Piece order</dt><dd>${it.options.sequential ? 'Sequential' : 'Rarest first'}</dd>` : ''}
    ${it.options.headerNames?.length ? html`<dt>Headers</dt><dd>${it.options.headerNames.join(', ')} <span class="muted">(values encrypted)</span></dd>` : ''}
    ${it.options.sha256 ? html`<dt>SHA-256</dt><dd class="mono">${it.options.sha256}</dd>` : ''}
    <dt>Source</dt><dd>${it.source ? html`<span class="mono">${it.source.length > 160 ? it.source.slice(0, 160) + '…' : it.source}</span> <button class="btn sm" data-act="copy" data-v="${it.source}">${icon('copy')}Copy</button>` : html`<span class="muted">Erased after completion</span>`}</dd>
    ${it.error ? html`<dt>Last error</dt><dd>${it.error}</dd>` : ''}
  </dl>`
}

on('play', el => {
  const f = view.detail.files[Number(el.dataset.i)]
  const src = `/api/items/${view.detail.id}/file/${f.index}?inline=1`
  const name = f.path.split('/').pop()
  const kind = /\.(mp3|m4a|flac|ogg|opus|wav|aac)$/i.test(name) ? 'audio' : /\.(png|jpe?g|gif|webp|avif)$/i.test(name) ? 'img' : 'video'
  const d = dialog(html`<div class="dh"><h2>${name}</h2><button class="btn icon" data-act="close-dialog" aria-label="Close">${icon('x')}</button></div>
    ${kind === 'img' ? html`<img src="${src}" alt="${name}">` : kind === 'audio' ? html`<audio src="${src}" controls autoplay></audio>` : html`<video src="${src}" controls autoplay playsinline></video>`}`, 'player')
  $('video', d)?.addEventListener('error', () => toast('This browser cannot decode that format — use Download or a share link in a media player.', true))
})
on('close-dialog', el => el.closest('dialog').close())

// ---------- add dialog ----------
let picked = []
function openAdd (prefill = '', files = []) {
  if ($('dialog.add')) { addFiles(files); return }
  picked = []
  const s = S.me.settings
  const d = dialog(html`
    <div class="dh"><h2>Add downloads</h2><button class="btn icon" data-act="close-dialog" aria-label="Close">${icon('x')}</button></div>
    <form class="db" data-form="add">
      <label class="field">Links <span class="hint">Magnet links, info-hashes, or http(s) URLs — one per line. The type is detected automatically.</span>
        <textarea name="sources" rows="4" placeholder="magnet:?xt=urn:btih:…&#10;https://example.org/file.iso" data-input="add-sources" autofocus>${prefill}</textarea></label>
      <div id="cache-hint"></div>
      <div class="drop" data-act="add-browse">Drop <b>.torrent</b> or <b>.nzb</b> files here, or click to browse<input type="file" id="add-file" accept=".torrent,.nzb" multiple class="hide"></div>
      <div class="picked" id="picked"></div>
      <details class="adv"><summary>Download controls</summary><div class="form">
        <div class="cols">
          <label class="field">Queue priority<select name="priority"><option value="1">High</option><option value="0" selected>Normal</option><option value="-1">Low</option></select></label>
          <label class="field">Start at<input type="datetime-local" name="startAt"></label>
          <label class="field">Auto-delete after (days)<input type="number" name="expireDays" min="0" placeholder="${s.retentionDays || 'never'}"></label>
        </div>
        <label class="check"><input type="checkbox" name="private" ${s.privateByDefault ? 'checked' : ''}><span><b>Private download</b><span class="hint">Hidden from other users' cache checks.</span></span></label>
        <h3>Torrents</h3>
        <label class="check"><input type="checkbox" name="selectFirst" ${s.selectFirst ? 'checked' : ''}><span><b>Let me choose files first</b><span class="hint">Fetch the file list, then wait for my selection before downloading anything.</span></span></label>
        <label class="check"><input type="checkbox" name="sequential" ${s.sequential ? 'checked' : ''}><span><b>Download in order</b><span class="hint">Sequential pieces — better for playing while it finishes.</span></span></label>
        <div class="cols">
          <label class="field">Seeding<select name="seedMode">${[['none', "Don't seed"], ['ratio', 'To ratio'], ['time', 'For time'], ['either', 'Ratio or time']].map(([v, l]) => html`<option value="${v}" ${s.seedMode === v ? 'selected' : ''}>${l}</option>`)}</select></label>
          <label class="field">Ratio<input type="number" name="seedRatio" min="0" step="0.1" value="${s.seedRatio}"></label>
          <label class="field">Minutes<input type="number" name="seedMinutes" min="0" value="${s.seedMinutes}"></label>
        </div>
        <label class="field">Extra trackers <span class="hint">Optional, one per line</span><textarea name="trackers" rows="2"></textarea></label>
        <h3>Web &amp; Usenet</h3>
        <div class="cols">
          <label class="field">Speed limit (KB/s)<input type="number" name="speedLimit" min="0" value="${Math.round(s.webSpeedLimit / 1024)}"></label>
          <label class="field">Retries<input type="number" name="retries" min="0" max="10" value="3"></label>
        </div>
        <label class="field">Save as <span class="hint">Web downloads: override the file name (single link only)</span><input type="text" name="filename" maxlength="200"></label>
        <label class="field">Expected SHA-256 <span class="hint">The file is deleted if it does not match</span><input type="text" name="sha256" maxlength="64" class="mono" autocomplete="off"></label>
        <label class="field">Request headers <span class="hint">One per line, e.g. <code>Cookie: session=…</code> or <code>Authorization: Bearer …</code>. Stored encrypted.</span><textarea name="headers" rows="2" class="mono" autocomplete="off"></textarea></label>
      </div></details>
      <div class="end"><button class="btn" type="button" data-act="close-dialog">Cancel</button><button class="btn primary" type="submit">${icon('plus')}Add</button></div>
    </form>`, 'add')
  $('#add-file', d).addEventListener('change', e => { addFiles([...e.target.files]); e.target.value = '' })
  addFiles(files)
  if (prefill) cacheHint(prefill)
}
function addFiles (files) {
  for (const f of files) if (/\.(torrent|nzb)$/i.test(f.name) && !picked.some(p => p.name === f.name && p.size === f.size)) picked.push(f)
  const el = $('#picked')
  if (el) render(el, html`${picked.map((f, i) => html`<span class="chip">${f.name}<button class="btn icon" type="button" data-act="add-unpick" data-i="${i}" aria-label="Remove">${icon('x')}</button></span>`)}`)
}
on('add', () => openAdd())
on('add-browse', (el, e) => { if (e.target.id !== 'add-file') $('#add-file').click() })
on('add-unpick', el => { picked.splice(Number(el.dataset.i), 1); addFiles([]) })
let hintTimer = null
on('add-sources', el => { clearTimeout(hintTimer); hintTimer = setTimeout(() => cacheHint(el.value), 350) })
async function cacheHint (text) {
  const hashes = [...new Set([...text.matchAll(/(?:btih:|^|\s)([a-f0-9]{40})(?=$|[&\s])/gim)].map(m => m[1].toLowerCase()))]
  const el = $('#cache-hint')
  if (!el) return
  if (!hashes.length) return render(el, '')
  try {
    const r = await api('POST', '/api/cache/check', { hashes })
    const n = Object.values(r).filter(v => v.cached).length
    render(el, n ? html`<span class="badge flash">${icon('bolt')}${n} of ${hashes.length} already on the server — instant</span>` : html`<span class="badge">Not cached — will download from the swarm</span>`)
  } catch {}
}
on('form:add', async (d, form) => {
  const sources = d.sources.split(/\r?\n/).map(s => s.trim()).filter(Boolean)
  if (!sources.length && !picked.length) throw new Error('Paste a link or choose a file first')
  const headers = {}
  for (const line of d.headers.split(/\r?\n/)) { const i = line.indexOf(':'); if (i > 0) headers[line.slice(0, i).trim()] = line.slice(i + 1).trim() }
  const options = {
    selectFirst: d.selectFirst, sequential: d.sequential, seedMode: d.seedMode, seedRatio: Number(d.seedRatio), seedMinutes: Number(d.seedMinutes),
    speedLimit: Number(d.speedLimit) * 1024, retries: Number(d.retries), headers
  }
  if (d.expireDays !== '') options.expireDays = Number(d.expireDays)
  if (d.trackers.trim()) options.trackers = d.trackers.split(/\s+/).filter(Boolean)
  if (d.filename) options.filename = d.filename
  if (d.sha256) options.sha256 = d.sha256
  const files = await Promise.all(picked.map(async f => ({ name: f.name, data: await fileToBase64(f) })))
  const r = await api('POST', '/api/items', {
    sources, files, options, priority: Number(d.priority), private: d.private, startAt: d.startAt ? new Date(d.startAt).getTime() : undefined
  })
  for (const e of r.errors) toast(`${e.source}: ${e.error}`, true)
  if (r.added.length) {
    toast(r.added.length === 1 ? `Added "${r.added[0].name}"` : `Added ${r.added.length} downloads`)
    form.closest('dialog').close()
    if (location.hash.replace(/^#\/?/, '') && !location.hash.includes('downloads')) location.hash = '#/downloads'
    refresh()
  }
})
document.addEventListener('harbor:add', e => openAdd(e.detail || ''))

// ---------- global shortcuts, paste, drag & drop ----------
const typing = e => /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName) || e.target.isContentEditable
document.addEventListener('keydown', e => {
  if (!S.me || e.metaKey || e.ctrlKey || e.altKey) return
  if (e.key === 'Escape' && view.detail && !$('dialog[open]')) return closeDetail()
  if (typing(e) || $('dialog[open]')) return
  if (e.key === '/' && $('#dl-q')) { e.preventDefault(); $('#dl-q').focus() }
  if (e.key === 'a') { e.preventDefault(); openAdd() }
})
document.addEventListener('paste', e => {
  if (!S.me || typing(e) || $('dialog[open]')) return
  const t = (e.clipboardData?.getData('text') || '').trim()
  if (/^(magnet:|https?:\/\/|[a-f0-9]{40}$)/i.test(t)) openAdd(t)
})
let dragDepth = 0
window.addEventListener('dragenter', e => { if (S.me && e.dataTransfer?.types.includes('Files')) { dragDepth++; document.body.classList.add('dragging') } })
window.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; document.body.classList.remove('dragging') } })
window.addEventListener('dragover', e => { if (S.me) e.preventDefault() })
window.addEventListener('drop', e => {
  if (!S.me) return
  e.preventDefault()
  dragDepth = 0
  document.body.classList.remove('dragging')
  const files = [...(e.dataTransfer?.files || [])].filter(f => /\.(torrent|nzb)$/i.test(f.name))
  if (files.length) openAdd('', files)
  else if (e.dataTransfer?.files.length) toast('Only .torrent and .nzb files can be dropped here', true)
})
document.addEventListener('harbor:me', quota)
widths(document)
boot()
