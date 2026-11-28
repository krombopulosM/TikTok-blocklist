// Shared UI toolkit: safe templating, API client, formatting, dialogs, event delegation.

// ---------- templating (everything interpolated is escaped unless it is itself a template) ----------
const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }
export const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ESC[c])
class Raw { constructor (s) { this.s = s } toString () { return this.s } }
const one = v => v instanceof Raw ? v.s : (v === false || v == null ? '' : esc(v))
export function html (strings, ...vals) {
  let out = ''
  strings.forEach((s, i) => { out += s; if (i < vals.length) out += Array.isArray(vals[i]) ? vals[i].map(one).join('') : one(vals[i]) })
  return new Raw(out)
}
export const $ = (sel, root = document) => root.querySelector(sel)
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)]
/** Render a template into an element, then apply data-w widths (inline style attributes are blocked by CSP). */
export function render (el, tpl) {
  el.innerHTML = tpl instanceof Raw ? tpl.s : esc(tpl)
  widths(el)
}
export function widths (root) {
  for (const n of $$('[data-w]', root)) n.style.width = n.dataset.w + '%'
}

const PATHS = {
  download: 'M12 4v12m0 0-4.5-4.5M12 16l4.5-4.5M5 20h14',
  search: 'M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14Zm9 2-4-4',
  rss: 'M5 11a8 8 0 0 1 8 8M5 5a14 14 0 0 1 14 14M6 18.5h.01',
  link: 'M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1',
  plug: 'M9 3v5m6-5v5M7 8h10v3a5 5 0 0 1-10 0V8Zm5 8v5',
  sliders: 'M4 7h9m4 0h3M4 17h3m4 0h9M15 5v4M9 15v4',
  shield: 'M12 3 5 6v5c0 4.5 3 8.3 7 10 4-1.700 7-5.500 7-10V6l-7-3Zm-3 9 2 2 4-4',
  users: 'M9 11a3.500 3.500 0 1 0 0-7 3.500 3.500 0 0 0 0 7Zm-6 9a6 6 0 0 1 12 0M16 4.500a3.500 3.500 0 0 1 0 6.500M18 14.500a6 6 0 0 1 3 5.500',
  plus: 'M12 5v14M5 12h14',
  pause: 'M9 5v14M15 5v14',
  play: 'M7 5v14l12-7L7 5Z',
  trash: 'M4 7h16M10 11v6m4-6v6M6 7l1 13h10l1-13M9 7V4h6v3',
  x: 'M6 6l12 12M18 6 6 18',
  magnet: 'M6 4v8a6 6 0 0 0 12 0V4h-4v8a2 2 0 0 1-4 0V4H6Zm0 4h4m4 0h4',
  globe: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18ZM3 12h18M12 3c2.500 2.500 3.800 5.500 3.800 9s-1.300 6.500-3.800 9c-2.500-2.500-3.800-5.500-3.800-9S9.500 5.500 12 3Z',
  news: 'M5 5h11v14H7a2 2 0 0 1-2-2V5Zm11 4h3v8a2 2 0 0 1-2 2M8 9h5M8 13h5',
  sun: 'M12 16a4 4 0 1 0 0-8 4 4 0 0 0 0 8Zm0-14v2m0 16v2M4 12H2m20 0h-2M5.600 5.600 4.200 4.200m15.600 15.600-1.400-1.400M5.600 18.400l-1.400 1.400M19.800 4.200l-1.400 1.400',
  logout: 'M15 4h3a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-3M10 16l-4-4 4-4M6 12h10',
  copy: 'M9 9h10v11H9V9Zm-4 6V4h10',
  zip: 'M5 4h14v16H5V4Zm6 0v3m2 2v3m-2 2v3',
  bolt: 'M13 3 5 13h6l-1 8 8-10h-6l1-8Z',
  lock: 'M7 11V8a5 5 0 0 1 10 0v3M6 11h12v9H6v-9Z',
  inbox: 'M4 13 6.500 5h11L20 13v6H4v-6Zm0 0h5a3 3 0 0 0 6 0h5',
  retry: 'M4 12a8 8 0 0 1 14-5.300L20 9M20 4v5h-5M20 12a8 8 0 0 1-14 5.300L4 15m0 5v-5h5',
  up: 'M12 19V6m0 0-5 5m5-5 5 5'
}
export const icon = name => new Raw(`<svg class="i" viewBox="0 0 24 24" aria-hidden="true"><path d="${PATHS[name] || ''}"/></svg>`)

// ---------- shared state ----------
export const S = { me: null, items: [], boot: null }

// ---------- API ----------
export class ApiError extends Error {
  constructor (msg, status, data) { super(msg); this.status = status; this.data = data }
}
export async function api (method, path, body) {
  const res = await fetch(path, {
    method,
    headers: { 'X-Harbor': '1', ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    credentials: 'same-origin'
  })
  let data = null
  try { data = await res.json() } catch {}
  if (!res.ok) {
    if (res.status === 401 && S.me) { S.me = null; document.dispatchEvent(new Event('harbor:signedout')) }
    throw new ApiError(data?.error || `Request failed (${res.status})`, res.status, data)
  }
  return data
}
/** Run an async action with error toasts; returns undefined on failure. */
export async function attempt (fn, okMsg) {
  try { const v = await fn(); if (okMsg) toast(okMsg); return v ?? true } catch (e) { toast(e.message, true) }
}
export async function reloadMe () {
  S.me = await api('GET', '/api/me')
  document.dispatchEvent(new Event('harbor:me'))
  return S.me
}

// ---------- formatting ----------
export function bytes (n) {
  n = Number(n) || 0
  if (n < 1024) return n + ' B'
  const u = ['KB', 'MB', 'GB', 'TB', 'PB']
  let i = -1
  do { n /= 1024; i++ } while (n >= 1024 && i < u.length - 1)
  return (n >= 100 ? n.toFixed(0) : n >= 10 ? n.toFixed(1) : n.toFixed(2)) + ' ' + u[i]
}
export const speed = n => bytes(n) + '/s'
export function eta (s) {
  if (s == null || !isFinite(s)) return ''
  if (s < 60) return Math.max(1, Math.round(s)) + 's left'
  if (s < 3600) return Math.round(s / 60) + 'm left'
  if (s < 86400) return Math.floor(s / 3600) + 'h ' + Math.round((s % 3600) / 60) + 'm left'
  return Math.round(s / 86400) + 'd left'
}
const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' })
export function ago (ts) {
  if (!ts) return 'never'
  const d = (ts - Date.now()) / 1000
  const a = Math.abs(d)
  if (a < 60) return rtf.format(Math.round(d), 'second')
  if (a < 3600) return rtf.format(Math.round(d / 60), 'minute')
  if (a < 86400) return rtf.format(Math.round(d / 3600), 'hour')
  if (a < 86400 * 30) return rtf.format(Math.round(d / 86400), 'day')
  return new Date(ts).toLocaleDateString()
}
export const when = ts => ts ? new Date(ts).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : '—'

// ---------- feedback ----------
export function toast (msg, bad = false) {
  const el = document.createElement('div')
  el.className = 'toast' + (bad ? ' bad' : '')
  el.textContent = msg
  $('#toasts').append(el)
  setTimeout(() => el.remove(), bad ? 6000 : 3200)
}
export async function copy (text, msg = 'Copied') {
  try { await navigator.clipboard.writeText(text); toast(msg) } catch { window.prompt('Copy this value:', text) }
}

/** Open a modal <dialog>. Returns the element; it is removed from the DOM when closed. */
export function dialog (tpl, cls = '') {
  const d = document.createElement('dialog')
  d.className = cls
  render(d, tpl)
  document.body.append(d)
  d.addEventListener('close', () => d.remove())
  d.addEventListener('click', e => { if (e.target === d) d.close() })
  d.showModal()
  return d
}
export function confirmBox (title, text, { danger = true, ok = 'Confirm', input } = {}) {
  return new Promise(resolve => {
    const d = dialog(html`
      <form method="dialog" class="db">
        <h2>${title}</h2>
        <p class="muted">${text}</p>
        ${input ? html`<input type="${input.type || 'text'}" name="v" placeholder="${input.placeholder || ''}" autocomplete="${input.autocomplete || 'off'}" required>` : ''}
        <div class="end">
          <button class="btn" value="no" formnovalidate>Cancel</button>
          <button class="btn ${danger ? 'danger' : 'primary'}" value="yes">${ok}</button>
        </div>
      </form>`)
    d.addEventListener('close', () => resolve(d.returnValue === 'yes' ? (input ? $('input', d).value : true) : false))
  })
}

// ---------- event delegation ----------
const handlers = {}
export function on (name, fn) { handlers[name] = fn }
document.addEventListener('click', e => {
  const el = e.target.closest('[data-act]')
  if (!el || el.disabled) return
  const fn = handlers[el.dataset.act]
  if (fn) { if (el.tagName === 'A' || el.tagName === 'BUTTON') e.preventDefault(); fn(el, e) }
})
document.addEventListener('change', e => {
  const el = e.target.closest('[data-change]')
  if (el && handlers[el.dataset.change]) handlers[el.dataset.change](el, e)
})
document.addEventListener('input', e => {
  const el = e.target.closest('[data-input]')
  if (el && handlers[el.dataset.input]) handlers[el.dataset.input](el, e)
})
document.addEventListener('submit', async e => {
  const form = e.target.closest('form[data-form]')
  if (!form) return
  e.preventDefault()
  const fn = handlers['form:' + form.dataset.form]
  if (!fn) return
  const data = {}
  for (const el of form.elements) {
    if (!el.name) continue
    if (el.type === 'checkbox') data[el.name] = el.checked
    else if (el.type === 'radio') { if (el.checked) data[el.name] = el.value } else data[el.name] = el.value
  }
  const btn = $('button[type=submit], button:not([type])', form)
  if (btn) btn.disabled = true
  try { await fn(data, form) } catch (err) { toast(err.message, true) } finally { if (btn) btn.disabled = false }
})

/** Read a File as base64 (without the data: prefix). */
export function fileToBase64 (file) {
  return new Promise((resolve, reject) => {
    const fr = new FileReader()
    fr.onload = () => resolve(String(fr.result).split(',')[1] || '')
    fr.onerror = () => reject(new Error('Could not read ' + file.name))
    fr.readAsDataURL(file)
  })
}
