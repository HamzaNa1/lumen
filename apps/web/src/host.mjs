// Lumen Web Host over Blood's `ui.web` (`pkg/ui/web/js/*`).
// Drives the zero-import `client.wasm` Blood UI surface, renders quads, text,
// artwork images, and the `<video>` surface portal, projects ARIA controls, and
// executes HostCmds (HTTP, WebSocket, media, history, storage, timers).
import {
  ABI_VERSION, HEADER_WORDS, HEADER_BYTES, HEADER, STRIDE, A11Y,
  EV, A11Y_ACT, ROLE, A11Y_FLAG, CTRL_OVERLAY, EDIT_OP,
  FLAG_RING, FLAG_QUIT, FLAG_HAS_FOCUS_VALUE, FLAG_MODAL,
  SURFACE_VISIBLE, SURFACE_OVERLAY, SURFACE, decodeWakeup,
} from './abi.js'
import { renderer, labels, readRuns, drawQuads2d } from './render.js'
import { bindEditor } from './editor.js'
import { formatTrap } from './trap.js'

const VIDEO_SURFACE_SLOT = 1
const decoder = new TextDecoder('utf-8', { ignoreBOM: true })
const encoder = new TextEncoder()

function msToNs(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return 0n
  return BigInt(Math.round(ms * 1e6))
}

function drawImages2d(ctx, frame, width, height, scale, imageMap, overlay) {
  if (!frame.images || !frame.imageCount) return
  const dv = new DataView(frame.images.buffer, frame.images.byteOffset, frame.images.byteLength)
  ctx.save()
  ctx.setTransform(scale, 0, 0, scale, 0, 0)
  for (let i = 0; i < frame.imageCount; i++) {
    const off = i * STRIDE.image
    const flags = dv.getUint32(off + 60, true)
    const isOver = (flags & 4) !== 0
    if (isOver !== overlay) continue
    const imageId = dv.getUint32(off + 56, true)
    const img = imageMap.get(imageId)
    if (!img || !img.complete || img.naturalWidth <= 0) continue
    const x = dv.getFloat32(off + 0, true)
    const y = dv.getFloat32(off + 4, true)
    const w = dv.getFloat32(off + 8, true)
    const h = dv.getFloat32(off + 12, true)
    const cx = dv.getFloat32(off + 16, true)
    const cy = dv.getFloat32(off + 20, true)
    const cw = dv.getFloat32(off + 24, true)
    const ch = dv.getFloat32(off + 28, true)
    ctx.save()
    if (cw > 0 && ch > 0) {
      ctx.beginPath()
      ctx.rect(cx, cy, cw, ch)
      ctx.clip()
    }
    // Cover-fit artwork inside (x, y, w, h)
    const ar = img.naturalWidth / img.naturalHeight
    const br = w / Math.max(h, 1)
    let sx = 0, sy = 0, sw = img.naturalWidth, sh = img.naturalHeight
    if (ar > br) {
      sw = img.naturalHeight * br
      sx = (img.naturalWidth - sw) * 0.5
    } else {
      sh = img.naturalWidth / br
      sy = (img.naturalHeight - sh) * 0.5
    }
    ctx.drawImage(img, sx, sy, sw, sh, x, y, w, h)
    ctx.restore()
  }
  ctx.restore()
}

export async function startLumenWeb(wasmUrl) {
  const surface = document.getElementById('surface')
  const back = document.getElementById('back')
  const labelsEl = document.getElementById('labels')
  const videoHost = document.getElementById('video-portal')
  const access = document.getElementById('access')
  const overlayBack = document.getElementById('overlay')
  const overlayLabels = document.getElementById('overlay-labels')
  const accessOverlay = document.getElementById('access-overlay')

  const resp = await fetch(wasmUrl)
  if (!resp.ok) throw new Error(`Failed to fetch ${wasmUrl}: HTTP ${resp.status}`)
  const bytes = await resp.arrayBuffer()
  const { instance: { exports: e } } = await WebAssembly.instantiate(bytes, {})
  if (typeof e.__wasm_call_ctors === 'function') e.__wasm_call_ctors()

  let width = Math.max(320, surface.clientWidth || window.innerWidth)
  let height = Math.max(240, surface.clientHeight || window.innerHeight)
  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches
  const handle = e.open_surface(width, height, reduced ? 1 : 0)
  if (!handle) throw new Error('Failed to open Blood UI web surface')

  const alloc = n => {
    const p = e.blood_alloc(n, 16) >>> 0
    if (!p) throw new Error(`Wasm alloc failed (${n})`)
    return p
  }
  const makePlane = (stride, readFn) => ({ stride, readFn, ptr: 0, cap: 0 })
  const ensurePlane = (pl, count) => {
    if (count <= pl.cap) return
    let next = Math.max(pl.cap * 2, 32, count)
    if (pl.ptr) e.blood_free(pl.ptr, pl.cap * pl.stride)
    pl.ptr = alloc(next * pl.stride)
    pl.cap = next
  }
  const pull = (pl, count) => {
    if (!count) return 0
    ensurePlane(pl, count)
    return Math.min(count, pl.readFn(handle, BigInt(pl.ptr), BigInt(pl.cap)) >>> 0)
  }

  const headerPtr = alloc(HEADER_BYTES)
  const planes = {
    quads: makePlane(STRIDE.quad, e.read_surface_quads),
    tris: makePlane(STRIDE.tri, e.read_surface_tris),
    icons: makePlane(STRIDE.icon, e.read_surface_icons),
    runs: makePlane(STRIDE.run, e.read_surface_runs),
    glyphs: makePlane(STRIDE.glyph, e.read_surface_glyphs),
    strokes: makePlane(STRIDE.stroke, e.read_surface_strokes),
    images: makePlane(STRIDE.image, e.read_surface_images),
    clips: makePlane(STRIDE.clip, e.read_surface_clips),
    text: makePlane(1, e.read_surface_text),
    controls: makePlane(STRIDE.control, e.read_surface_controls),
    names: makePlane(1, e.read_surface_names),
    surfaces: makePlane(STRIDE.surface, e.read_surface_surfaces),
    io: makePlane(1, null),
  }

  const [, paintBack] = await renderer(back, console.warn, overlayBack)
  const backCanvas = document.getElementById('back')
  const overCanvas = document.getElementById('overlay')
  const inkBase = labelsEl.getContext('2d')
  const inkOver = overlayLabels.getContext('2d')

  const inflight = new Map()
  const timers = new Map()
  const imageMap = new Map()
  let nextImageTex = 1
  let ws = null
  let videoEl = null
  let lastFocus = 0n
  let lastFocusRev = 0n
  let raf = 0
  let deadlineTimer = 0

  const bc = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('lumen.session') : null

  function deliverEvent(ev) {
    const encoded = encoder.encode(JSON.stringify(ev))
    ensurePlane(planes.io, Math.max(encoded.length, 1))
    new Uint8Array(e.memory.buffer, planes.io.ptr, encoded.length).set(encoded)
    e.lumen_deliver_event(handle, BigInt(planes.io.ptr), BigInt(encoded.length))
    scheduleFrame()
  }

  if (bc) {
    bc.onmessage = msg => deliverEvent({ kind: 'session.broadcast', body: String(msg.data ?? '') })
  }

  function takeCommands() {
    ensurePlane(planes.io, 4096)
    let len = e.lumen_take_commands(handle, BigInt(planes.io.ptr), BigInt(planes.io.cap)) >>> 0
    if (len === 0) return []
    if (len > planes.io.cap) {
      ensurePlane(planes.io, len)
      len = e.lumen_take_commands(handle, BigInt(planes.io.ptr), BigInt(planes.io.cap)) >>> 0
    }
    const raw = decoder.decode(new Uint8Array(e.memory.buffer, planes.io.ptr, len))
    try { return JSON.parse(raw) } catch { return [] }
  }

  function ensureVideoElement() {
    if (videoEl) return videoEl
    videoEl = document.createElement('video')
    videoEl.playsInline = true
    videoEl.style.width = '100%'
    videoEl.style.height = '100%'
    videoEl.style.objectFit = 'contain'
    videoEl.style.background = '#000'
    videoEl.addEventListener('timeupdate', () => {
      const b = videoEl.buffered
      const end = b && b.length > 0 ? b.end(b.length - 1) : 0
      deliverEvent({
        kind: 'web.media',
        key: 'time',
        body: JSON.stringify({
          position: videoEl.currentTime || 0,
          duration: Number.isFinite(videoEl.duration) ? videoEl.duration : 0,
          bufferedEnd: end,
          buffering: videoEl.readyState < 3 && !videoEl.paused,
          paused: videoEl.paused,
        }),
      })
    })
    videoEl.addEventListener('ended', () => deliverEvent({ kind: 'web.media', key: 'ended', body: '' }))
    videoEl.addEventListener('error', () => deliverEvent({ kind: 'web.media', key: 'error', body: 'Video playback failed.' }))
    videoHost.appendChild(videoEl)
    return videoEl
  }

  function executeCommand(cmd) {
    switch (cmd.kind) {
      case 'http': {
        const ctrl = new AbortController()
        inflight.set(cmd.id, ctrl)
        const headers = {}
        if (cmd.method !== 'GET' && cmd.method !== 'HEAD') {
          headers['X-Lumen-Csrf'] = '1'
          if (cmd.body) headers['Content-Type'] = 'application/json'
        }
        const url = cmd.path.startsWith('/api/') ? cmd.path : `/api/v1${cmd.path}`
        fetch(url, {
          method: cmd.method || 'GET',
          headers,
          body: cmd.body || undefined,
          credentials: 'same-origin',
          keepalive: !!cmd.flag,
          signal: ctrl.signal,
        }).then(async r => {
          inflight.delete(cmd.id)
          const body = await r.text()
          const stale = r.headers.get('x-lumen-web-stale') === '1'
          deliverEvent({ kind: 'http', id: cmd.id, status: r.status, body, flag: stale })
        }).catch(() => {
          inflight.delete(cmd.id)
          deliverEvent({ kind: 'http', id: cmd.id, status: 0, body: '', flag: false })
        })
        break
      }
      case 'cancel': {
        const ctrl = inflight.get(cmd.id)
        if (ctrl) { ctrl.abort(); inflight.delete(cmd.id) }
        break
      }
      case 'navigate': {
        const next = `/web${cmd.path.startsWith('/') ? cmd.path : '/' + cmd.path}`
        if (cmd.flag) history.replaceState(null, '', next)
        else history.pushState(null, '', next)
        break
      }
      case 'title':
        document.title = cmd.body || 'Lumen'
        break
      case 'storage.set':
        try { localStorage.setItem(cmd.path, cmd.body) } catch {}
        break
      case 'storage.remove':
        try { localStorage.removeItem(cmd.path) } catch {}
        break
      case 'broadcast':
        try { bc?.postMessage(cmd.body) } catch {}
        break
      case 'clipboard.copy':
        navigator.clipboard?.writeText(cmd.body).catch(() => {})
        break
      case 'open.external':
        window.open(cmd.path, '_blank', 'noopener,noreferrer')
        break
      case 'reload':
        location.reload()
        break
      case 'fullscreen':
        if (cmd.flag && !document.fullscreenElement) surface.requestFullscreen?.().catch(() => {})
        else if (!cmd.flag && document.fullscreenElement) document.exitFullscreen?.().catch(() => {})
        break
      case 'image.load': {
        const img = new Image()
        const texId = nextImageTex++
        img.onload = () => {
          imageMap.set(texId, img)
          deliverEvent({ kind: 'image.ready', id: cmd.id, code: texId })
        }
        img.src = cmd.path
        break
      }
      case 'timer.set': {
        if (timers.has(cmd.id)) clearTimeout(timers.get(cmd.id))
        timers.set(cmd.id, setTimeout(() => {
          timers.delete(cmd.id)
          deliverEvent({ kind: 'timer', id: cmd.id })
        }, Math.max(0, Number(cmd.delay_ms) || 0)))
        break
      }
      case 'timer.clear': {
        if (timers.has(cmd.id)) { clearTimeout(timers.get(cmd.id)); timers.delete(cmd.id) }
        break
      }
      case 'watch': {
        if (cmd.method === 'open') {
          if (ws) { try { ws.close() } catch {} ws = null }
          const proto = location.protocol === 'https:' ? 'wss:' : 'ws:'
          ws = new WebSocket(`${proto}//${location.host}/api/v1/watch-groups`)
          ws.onopen = () => {
            const p = JSON.parse(cmd.body || '{}')
            ws?.send(JSON.stringify({
              type: 'hello',
              session: 'cookie',
              clientId: p.clientId,
              readiness: true,
              buffers: true,
              resumeGroupId: p.resumeGroupId || undefined,
            }))
          }
          ws.onmessage = ev => deliverEvent({ kind: 'watch.message', body: String(ev.data) })
          ws.onclose = ev => deliverEvent({ kind: 'watch.closed', status: ev.code })
        } else if (cmd.method === 'send') {
          if (ws && ws.readyState === WebSocket.OPEN) ws.send(cmd.body)
        } else if (cmd.method === 'close') {
          if (ws) { try { ws.close() } catch {} ws = null }
        }
        break
      }
      case 'web.media': {
        const v = ensureVideoElement()
        if (cmd.method === 'start') {
          const p = JSON.parse(cmd.body || '{}')
          v.src = p.url || ''
          v.currentTime = p.startSeconds || 0
          if (!p.paused) {
            v.play().catch(err => {
              if (err?.name === 'NotAllowedError') deliverEvent({ kind: 'web.media', key: 'blocked', body: '' })
              else deliverEvent({ kind: 'web.media', key: 'error', body: String(err?.message || 'Playback failed') })
            })
          }
        } else if (cmd.method === 'pause') {
          if (cmd.body === 'true') v.pause()
          else v.play().catch(() => {})
        } else if (cmd.method === 'seek') {
          v.currentTime = Number(cmd.body) || 0
        } else if (cmd.method === 'volume') {
          const p = JSON.parse(cmd.body || '{}')
          v.volume = Math.max(0, Math.min(1, (p.volume ?? 100) / 100))
          v.muted = !!p.muted
        } else if (cmd.method === 'stop') {
          v.pause()
          v.removeAttribute('src')
          v.load()
        }
        break
      }
    }
  }

  function readControls(buf, nctrl, nnames) {
    const out = []
    const dv = new DataView(buf, planes.controls.ptr, nctrl * STRIDE.control)
    const names = new Uint8Array(buf, planes.names.ptr, nnames)
    for (let i = 0; i < nctrl; i++) {
      const o = i * STRIDE.control
      const id = dv.getBigUint64(o + A11Y.id, true)
      const role = dv.getUint8(o + A11Y.role)
      const flags = dv.getUint8(o + A11Y.flags)
      const x = dv.getFloat32(o + A11Y.x, true)
      const y = dv.getFloat32(o + A11Y.y, true)
      const w = dv.getFloat32(o + A11Y.w, true)
      const h = dv.getFloat32(o + A11Y.h, true)
      const nOff = dv.getUint32(o + A11Y.labelAt, true)
      const nLen = dv.getUint32(o + A11Y.labelLen, true)
      const vOff = dv.getUint32(o + A11Y.valueAt, true)
      const vLen = dv.getUint32(o + A11Y.valueLen, true)
      const name = nLen > 0 && nOff + nLen <= nnames ? decoder.decode(names.subarray(nOff, nOff + nLen)) : ''
      const value = vLen > 0 && vOff + vLen <= nnames ? decoder.decode(names.subarray(vOff, vOff + vLen)) : ''
      out.push({ id, role, flags, rect: [x, y, w, h], name, value })
    }
    return out
  }

  function readSurfaces(buf, nsurf) {
    const out = []
    const dv = new DataView(buf, planes.surfaces.ptr, nsurf * STRIDE.surface)
    for (let i = 0; i < nsurf; i++) {
      const o = i * STRIDE.surface
      const slotId = dv.getUint32(o + SURFACE.slotId, true)
      const flags = dv.getUint32(o + SURFACE.flags, true)
      out.push({
        slotId,
        visible: !!(flags & SURFACE_VISIBLE),
        overlay: !!(flags & SURFACE_OVERLAY),
        rect: [
          dv.getFloat32(o + SURFACE.x, true),
          dv.getFloat32(o + SURFACE.y, true),
          dv.getFloat32(o + SURFACE.w, true),
          dv.getFloat32(o + SURFACE.h, true),
        ],
      })
    }
    return out
  }

  function commitEdit(id, op, anchor, caret, text, basis) {
    const bytes = encoder.encode(text || '')
    ensurePlane(planes.io, Math.max(bytes.length, 1))
    if (bytes.length) new Uint8Array(e.memory.buffer, planes.io.ptr, bytes.length).set(bytes)
    e.edit_surface(
      handle,
      id,
      msToNs(performance.now()),
      basis,
      op,
      anchor >>> 0,
      caret >>> 0,
      BigInt(planes.io.ptr),
      BigInt(bytes.length),
    )
    step(EV.tick)
  }

  const controlNodes = new Map()
  let navLandmark = null
  let autoFocusedKey = ''
  let inFocusHandler = false
  function syncAccess(controls, focus, focusValue, modal, selAnchor, selCaret) {
    const seen = new Set()
    access.inert = modal
    const hasHome = controls.some(c => c.role === ROLE.button && c.name === 'Home')
    if (hasHome && !navLandmark) {
      navLandmark = document.createElement('nav')
      navLandmark.setAttribute('aria-label', 'Primary')
      navLandmark.style.position = 'absolute'
      navLandmark.style.left = '0px'
      navLandmark.style.top = '0px'
      navLandmark.style.width = '240px'
      navLandmark.style.height = '100%'
      navLandmark.style.pointerEvents = 'none'
      access.appendChild(navLandmark)
    } else if (!hasHome && navLandmark) {
      navLandmark.remove()
      navLandmark = null
    }
    let firstAutoInput = null
    let firstAutoKey = ''
    for (const c of controls) {
      if (c.role !== ROLE.button && c.role !== ROLE.textField && c.role !== ROLE.switch && c.role !== ROLE.heading) continue
      const isOver = !!(c.flags & CTRL_OVERLAY)
      const container = isOver ? accessOverlay : access
      const key = String(c.id)
      seen.add(key)
      let el = controlNodes.get(key)
      const wantTag = c.role === ROLE.textField ? 'INPUT' : c.role === ROLE.heading ? 'H2' : 'BUTTON'
      if (!el || el.tagName !== wantTag) {
        if (el) el.remove()
        el = document.createElement(wantTag.toLowerCase())
        el.dataset.bloodId = key
        if (wantTag === 'INPUT') {
          el.type = c.name.toLowerCase().includes('password') ? 'password' : 'text'
          el.addEventListener('focus', () => {
            const lo = Number(c.id & 0xffffffffn) | 0
            const hi = Number((c.id >> 32n) & 0xffffffffn) | 0
            inFocusHandler = true
            try { step(EV.a11yAction, A11Y_ACT.focus, lo, hi) } finally { inFocusHandler = false }
          })
          el._editorSync = bindEditor(el, c.id, commitEdit)
        } else if (wantTag === 'BUTTON') {
          el.type = 'button'
          el.addEventListener('click', () => {
            const lo = Number(c.id & 0xffffffffn) | 0
            const hi = Number((c.id >> 32n) & 0xffffffffn) | 0
            step(EV.a11yAction, A11Y_ACT.press, lo, hi)
          })
        }
        controlNodes.set(key, el)
        container.appendChild(el)
      } else if (el.parentNode !== container) {
        container.appendChild(el)
      }
      el.setAttribute('aria-label', c.name)
      if (c.role === ROLE.switch) {
        el.setAttribute('role', 'switch')
        el.setAttribute('aria-checked', String(!!(c.flags & A11Y_FLAG.checked)))
      }
      if (wantTag === 'BUTTON' || wantTag === 'INPUT') {
        el.disabled = !!(c.flags & A11Y_FLAG.disabled)
      }
      el.style.left = `${c.rect[0]}px`
      el.style.top = `${c.rect[1]}px`
      el.style.width = `${Math.max(1, c.rect[2])}px`
      el.style.height = `${Math.max(1, c.rect[3])}px`
      if (wantTag === 'INPUT') {
        if (!firstAutoInput && (c.name === 'Username' || c.name === 'Server address')) {
          firstAutoInput = el
          firstAutoKey = key
        }
        const focused = c.id === focus
        const val = focused && focusValue !== null ? focusValue : c.value
        const syncKey = `${val}\0${focused}\0${lastFocusRev}\0${selAnchor}\0${selCaret}`
        if (typeof el._editorSync === 'function') {
          if (el._lastSyncKey !== syncKey) {
            el._lastSyncKey = syncKey
            const prevRO = el.readOnly
            if (inFocusHandler) el.readOnly = true
            try {
              el._editorSync({ value: val }, { focus, focusRev: lastFocusRev, selection: [selAnchor, selCaret] })
            } finally {
              if (inFocusHandler) el.readOnly = prevRO
            }
          }
        } else if (document.activeElement !== el && el.value !== val) {
          el.value = val
        }
      } else {
        el.textContent = c.name
      }
    }
    for (const [k, el] of controlNodes) {
      if (!seen.has(k)) { el.remove(); controlNodes.delete(k) }
    }
    if (firstAutoInput && firstAutoKey !== autoFocusedKey && (!document.activeElement || document.activeElement === document.body)) {
      autoFocusedKey = firstAutoKey
      firstAutoInput.focus({ preventScroll: true })
    } else if (!firstAutoInput) {
      autoFocusedKey = ''
    }
  }

  function syncPortals(surfaces) {
    const vid = surfaces.find(s => s.slotId === VIDEO_SURFACE_SLOT && s.visible)
    if (vid) {
      videoHost.hidden = false
      videoHost.style.left = `${vid.rect[0]}px`
      videoHost.style.top = `${vid.rect[1]}px`
      videoHost.style.width = `${vid.rect[2]}px`
      videoHost.style.height = `${vid.rect[3]}px`
    } else {
      videoHost.hidden = true
    }
  }

  function step(kind = 0, mods = 0, a = 0, b = 0) {
    const now = performance.now()
    const ok = e.step_surface(handle, msToNs(now), kind, mods, a, b, BigInt(headerPtr), BigInt(HEADER_WORDS))
    if (!ok) return
    const cmds = takeCommands()
    for (const c of cmds) executeCommand(c)

    const hv = new DataView(e.memory.buffer, headerPtr, HEADER_BYTES)
    const flags = hv.getUint32(HEADER.flags, true)
    const qCount = hv.getUint32(HEADER.quads, true)
    const rCount = hv.getUint32(HEADER.runs, true)
    const imCount = hv.getUint32(HEADER.images, true)
    const cCount = hv.getUint32(HEADER.clips, true)
    const tCount = hv.getUint32(HEADER.textBytes, true)
    const ctrlCount = hv.getUint32(HEADER.controls, true)
    const nameCount = hv.getUint32(HEADER.nameBytes, true)
    const surfCount = hv.getUint32(HEADER.surfaces, true)
    lastFocus = hv.getBigUint64(HEADER.focus, true)
    lastFocusRev = hv.getBigUint64(HEADER.focusRev, true)
    const selAnchor = hv.getUint32(HEADER.selectionAnchor, true)
    const selCaret = hv.getUint32(HEADER.selectionCaret, true)
    const deadlineNs = hv.getBigUint64(HEADER.deadlineNs, true)
    const focusAt = hv.getUint32(HEADER.focusValueAt, true)
    const focusLen = hv.getUint32(HEADER.focusValueLen, true)

    const nq = pull(planes.quads, qCount)
    const nr = pull(planes.runs, rCount)
    const nim = pull(planes.images, imCount)
    const nc = pull(planes.clips, cCount)
    const ntext = pull(planes.text, tCount)
    const nctrl = pull(planes.controls, ctrlCount)
    const nnames = pull(planes.names, nameCount)
    const nsurf = pull(planes.surfaces, surfCount)

    const buf = e.memory.buffer
    const clips = new Uint8Array(buf, planes.clips.ptr, nc * STRIDE.clip)
    const runs = readRuns(buf, planes.runs.ptr, nr, planes.text.ptr, ntext, clips, nc)
    const controls = readControls(buf, nctrl, nnames)
    const surfaces = readSurfaces(buf, nsurf)
    let focusValue = null
    if (flags & FLAG_HAS_FOCUS_VALUE) {
      focusValue = focusLen > 0 ? decoder.decode(new Uint8Array(buf, planes.text.ptr + focusAt, focusLen)) : ''
    }

    const frame = {
      quads: new Uint8Array(buf, planes.quads.ptr, nq * STRIDE.quad),
      count: nq,
      images: new Uint8Array(buf, planes.images.ptr, nim * STRIDE.image),
      imageCount: nim,
      clips,
      clipCount: nc,
      runs,
      controls,
      surfaces,
      focus: lastFocus,
      ring: !!(flags & FLAG_RING),
      modal: !!(flags & FLAG_MODAL),
    }

    const scale = window.devicePixelRatio || 1
    const pw = Math.round(width * scale)
    const ph = Math.round(height * scale)
    for (const c of [backCanvas, overCanvas, labelsEl, overlayLabels]) {
      if (c && (c.width !== pw || c.height !== ph)) { c.width = pw; c.height = ph }
    }
    paintBack(frame, width, height, scale, { baseInk: inkBase, overlayInk: inkOver })
    drawImages2d(inkBase, frame, width, height, scale, imageMap, false)
    drawImages2d(inkOver, frame, width, height, scale, imageMap, true)
    syncPortals(surfaces)
    syncAccess(controls, lastFocus, focusValue, frame.modal, selAnchor, selCaret)

    const wake = decodeWakeup(flags, deadlineNs)
    if (wake.kind === 'now') scheduleFrame()
    else if (wake.kind === 'at') {
      if (deadlineTimer) clearTimeout(deadlineTimer)
      deadlineTimer = setTimeout(() => { deadlineTimer = 0; scheduleFrame() }, Math.max(0, wake.deadline - performance.now()))
    }
  }

  function scheduleFrame() {
    if (raf) return
    raf = requestAnimationFrame(() => { raf = 0; step(EV.tick) })
  }

  function pt(ev) {
    const r = surface.getBoundingClientRect()
    return [Math.round((ev.clientX - r.left) * 16), Math.round((ev.clientY - r.top) * 16)]
  }
  surface.addEventListener('pointermove', ev => { const [x, y] = pt(ev); step(EV.move, 0, x, y) })
  surface.addEventListener('pointerdown', ev => { const [x, y] = pt(ev); step(EV.down, 0, x, y) })
  surface.addEventListener('pointerup', ev => { const [x, y] = pt(ev); step(EV.up, 0, x, y) })
  surface.addEventListener('wheel', ev => {
    ev.preventDefault()
    const [x, y] = pt(ev)
    step(EV.move, 0, x, y)
    step(EV.scroll, 0, Math.round(-ev.deltaX * 16), Math.round(-ev.deltaY * 16))
  }, { passive: false })

  window.addEventListener('keydown', ev => {
    if (document.activeElement?.tagName === 'INPUT' && ev.key !== 'Escape') return
    const mods = (ev.shiftKey ? 2 : 0) | (ev.altKey ? 4 : 0) | ((ev.metaKey || ev.ctrlKey) ? 1 : 0)
    let code = 0
    if (ev.key === 'Escape') code = 27
    else if (ev.key === 'Enter') code = 13
    else if (ev.key === 'Tab') code = 9
    else if (ev.key === 'ArrowLeft') code = 57350
    else if (ev.key === 'ArrowRight') code = 57351
    else if (ev.key === 'ArrowUp') code = 57352
    else if (ev.key === 'ArrowDown') code = 57353
    else if (ev.key.length === 1) code = ev.key.codePointAt(0)
    if (code) {
      if (ev.key === 'k' && (ev.metaKey || ev.ctrlKey)) ev.preventDefault()
      step(EV.key, mods, code, 0)
    }
  })

  window.addEventListener('popstate', () => {
    const p = location.pathname.replace(/^\/web/, '') || '/'
    deliverEvent({ kind: 'route', key: p, value: location.search || '' })
  })

  new ResizeObserver(() => {
    width = Math.max(320, surface.clientWidth || window.innerWidth)
    height = Math.max(240, surface.clientHeight || window.innerHeight)
    step(EV.resize, 0, Math.round(width * 16), Math.round(height * 16))
  }).observe(surface)

  // Boot Lumen app with initial browser URL
  const initPath = encoder.encode(location.pathname.replace(/^\/web/, '') || '/')
  const initQuery = encoder.encode(location.search || '')
  const pPtr = alloc(Math.max(initPath.length, 1))
  const qPtr = alloc(Math.max(initQuery.length, 1))
  if (initPath.length) new Uint8Array(e.memory.buffer, pPtr, initPath.length).set(initPath)
  if (initQuery.length) new Uint8Array(e.memory.buffer, qPtr, initQuery.length).set(initQuery)
  e.lumen_boot(handle, BigInt(pPtr), BigInt(initPath.length), BigInt(qPtr), BigInt(initQuery.length))
  e.blood_free(pPtr, Math.max(initPath.length, 1))
  e.blood_free(qPtr, Math.max(initQuery.length, 1))
  step(EV.resize, 0, Math.round(width * 16), Math.round(height * 16))
}
