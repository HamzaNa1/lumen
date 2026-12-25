// Lumen Web Host over Blood's `ui.web` (`pkg/ui/web/js/*`).
// Drives the zero-import `client.wasm` Blood UI surface, renders quads, text,
// vector strokes & triangles (Lumen logo + icons), artwork images, and the `<video>`
// surface portal, projects ARIA controls & semantic structure, and executes HostCmds.
import {
  HEADER_WORDS, HEADER_BYTES, HEADER, STRIDE, A11Y,
  EV, A11Y_ACT, ROLE, A11Y_FLAG, CTRL_OVERLAY,
  FLAG_RING, FLAG_HAS_FOCUS_VALUE, FLAG_MODAL,
  SURFACE_VISIBLE, SURFACE_OVERLAY, SURFACE, NO_CLIP, decodeWakeup,
} from './abi.js'
import { renderer, decodeHalf, readRuns } from './render.js'
import { bindEditor } from './editor.js'
import { createWebMediaController } from './media.mjs'
import { createSemanticMirror } from './a11y.mjs'

const VIDEO_SURFACE_SLOT = 1
const decoder = new TextDecoder('utf-8', { ignoreBOM: true })
const encoder = new TextEncoder()

function msToNs(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return 0n
  return BigInt(Math.round(ms * 1e6))
}

function linToSrgbByte(c) {
  if (!(c > 0)) return 0
  if (c >= 1) return 255
  const s = c < 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055
  return Math.min(255, Math.max(0, Math.round(255 * s)))
}

function decodeHalfColor(dv, off) {
  const rawA = decodeHalf(dv.getUint16(off + 6, true))
  if (!(rawA > 0) || !Number.isFinite(rawA)) return null
  const a = Math.min(1, rawA)
  const r = linToSrgbByte(decodeHalf(dv.getUint16(off + 0, true)) / rawA)
  const g = linToSrgbByte(decodeHalf(dv.getUint16(off + 2, true)) / rawA)
  const b = linToSrgbByte(decodeHalf(dv.getUint16(off + 4, true)) / rawA)
  return `rgba(${r},${g},${b},${a})`
}

function applyClipIndex(ctx, clips, clipCount, clipIx) {
  if (clipIx === NO_CLIP || clipIx >= clipCount || !clips) return
  const dv = new DataView(clips.buffer, clips.byteOffset + clipIx * STRIDE.clip, STRIDE.clip)
  const x = dv.getFloat32(0, true)
  const y = dv.getFloat32(4, true)
  const w = dv.getFloat32(8, true)
  const h = dv.getFloat32(12, true)
  if (w > 0 && h > 0) {
    ctx.beginPath()
    ctx.rect(x, y, w, h)
    ctx.clip()
  }
}

function drawStrokes2d(ctx, frame, scale, overlay) {
  if (!frame.strokes || !frame.strokeCount) return
  const dv = new DataView(frame.strokes.buffer, frame.strokes.byteOffset, frame.strokes.byteLength)
  ctx.save()
  ctx.setTransform(scale, 0, 0, scale, 0, 0)
  for (let i = 0; i < frame.strokeCount; i++) {
    const off = i * STRIDE.stroke
    const caps = dv.getUint32(off + 56, true)
    const isOver = (caps & 4) !== 0
    if (isOver !== overlay) continue
    const color = decodeHalfColor(dv, off + 40)
    if (!color) continue
    const p0x = dv.getFloat32(off + 0, true)
    const p0y = dv.getFloat32(off + 4, true)
    const cx = dv.getFloat32(off + 8, true)
    const cy = dv.getFloat32(off + 12, true)
    const p2x = dv.getFloat32(off + 16, true)
    const p2y = dv.getFloat32(off + 20, true)
    const halfW = dv.getFloat32(off + 24, true)
    const clipIx = dv.getUint32(off + 48, true)
    const kind = dv.getUint32(off + 60, true)
    ctx.save()
    applyClipIndex(ctx, frame.clips, frame.clipCount, clipIx)
    ctx.beginPath()
    if (kind === 2) {
      // STROKE_ARC: p0=(center.x, center.y), c=(a0_rad, a1_rad), p2.x=radius
      ctx.arc(p0x, p0y, Math.max(0.1, p2x), cx, cy, cy < cx)
    } else {
      ctx.moveTo(p0x, p0y)
      ctx.quadraticCurveTo(cx, cy, p2x, p2y)
    }
    ctx.strokeStyle = color
    ctx.lineWidth = Math.max(0.5, halfW * 2)
    ctx.lineCap = 'round'
    ctx.lineJoin = 'round'
    ctx.stroke()
    ctx.restore()
  }
  ctx.restore()
}

function drawTris2d(ctx, frame, scale, overlay) {
  if (!frame.tris || !frame.triCount) return
  const dv = new DataView(frame.tris.buffer, frame.tris.byteOffset, frame.tris.byteLength)
  ctx.save()
  ctx.setTransform(scale, 0, 0, scale, 0, 0)
  for (let i = 0; i < frame.triCount; i++) {
    const off = i * STRIDE.tri
    const flags = dv.getUint32(off + 52, true)
    const isOver = (flags & 4) !== 0
    if (isOver !== overlay) continue
    const colorA = decodeHalfColor(dv, off + 24)
    const colorB = decodeHalfColor(dv, off + 32)
    const colorC = decodeHalfColor(dv, off + 40)
    if (!colorA && !colorB && !colorC) continue
    const ax = dv.getFloat32(off + 0, true)
    const ay = dv.getFloat32(off + 4, true)
    const bx = dv.getFloat32(off + 8, true)
    const by = dv.getFloat32(off + 12, true)
    const cx = dv.getFloat32(off + 16, true)
    const cy = dv.getFloat32(off + 20, true)
    const clipIx = dv.getUint32(off + 48, true)

    // Coalesce axis-aligned gradient quads (two triangles sharing a diagonal) to avoid AA diagonal seams
    if (i + 1 < frame.triCount && (colorA !== colorB || colorB !== colorC)) {
      const off2 = (i + 1) * STRIDE.tri
      const flags2 = dv.getUint32(off2 + 52, true)
      const clipIx2 = dv.getUint32(off2 + 48, true)
      if (((flags2 & 4) !== 0) === overlay && clipIx2 === clipIx) {
        const ax2 = dv.getFloat32(off2 + 0, true), ay2 = dv.getFloat32(off2 + 4, true)
        const bx2 = dv.getFloat32(off2 + 8, true), by2 = dv.getFloat32(off2 + 12, true)
        const cx2 = dv.getFloat32(off2 + 16, true), cy2 = dv.getFloat32(off2 + 20, true)
        if (ax === ax2 && ay === ay2 && cx === bx2 && cy === by2 && ay === by && bx === cx && cx2 === ax && cy2 === cy) {
          ctx.save()
          applyClipIndex(ctx, frame.clips, frame.clipCount, clipIx)
          const c0 = colorA || 'rgba(0,0,0,0)'
          const c1 = colorB || 'rgba(0,0,0,0)'
          const c2 = colorC || 'rgba(0,0,0,0)'
          const grad = (c0 === c1)
            ? ctx.createLinearGradient(ax, ay, ax, cy)
            : ctx.createLinearGradient(ax, ay, bx, ay)
          grad.addColorStop(0, c0)
          grad.addColorStop(1, c0 === c1 ? c2 : c1)
          ctx.fillStyle = grad
          ctx.fillRect(ax, ay, bx - ax, cy - ay)
          ctx.restore()
          i++
          continue
        }
      }
    }

    ctx.save()
    applyClipIndex(ctx, frame.clips, frame.clipCount, clipIx)
    ctx.beginPath()
    ctx.moveTo(ax, ay)
    ctx.lineTo(bx, by)
    ctx.lineTo(cx, cy)
    ctx.closePath()
    ctx.fillStyle = colorA || colorB || colorC
    ctx.fill()
    ctx.restore()
  }
  ctx.restore()
}

function drawImages2d(ctx, frame, scale, imageMap, overlay) {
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
    if (w <= 480 && h <= 480 && typeof ctx.roundRect === 'function') {
      ctx.beginPath()
      ctx.roundRect(x, y, w, h, 8)
      ctx.clip()
    }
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
    const next = Math.max(pl.cap * 2, 32, count)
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
    if (ev.kind === 'web.media' && ev.key === 'time') step(EV.tick)
    else scheduleFrame()
  }

  function dispatchUiMsg(msg) {
    const encoded = encoder.encode(JSON.stringify(msg))
    ensurePlane(planes.io, Math.max(encoded.length, 1))
    new Uint8Array(e.memory.buffer, planes.io.ptr, encoded.length).set(encoded)
    e.lumen_dispatch_msg(handle, BigInt(planes.io.ptr), BigInt(encoded.length))
    step(EV.tick)
  }

  const media = createWebMediaController(videoHost, deliverEvent)
  const updateSemantic = createSemanticMirror(access, accessOverlay, dispatchUiMsg)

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

  function readA11ySnapshot() {
    if (typeof e.lumen_read_a11y !== 'function') return ''
    const needed = e.lumen_read_a11y(handle, 0n, 0n) >>> 0
    if (needed === 0) return ''
    ensurePlane(planes.io, needed)
    const wrote = e.lumen_read_a11y(handle, BigInt(planes.io.ptr), BigInt(planes.io.cap)) >>> 0
    return wrote > 0 ? decoder.decode(new Uint8Array(e.memory.buffer, planes.io.ptr, wrote)) : ''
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
          step(EV.tick)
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
          const cid = (typeof crypto !== 'undefined' && crypto.randomUUID)
            ? crypto.randomUUID()
            : '00000000-0000-4000-8000-000000000001'
          ws.onopen = () => {
            const p = JSON.parse(cmd.body || '{}')
            const hello = { session: 'cookie', clientId: cid, readiness: true, buffers: true }
            if (p.resumeGroupId) hello.resumeGroupId = p.resumeGroupId
            ws?.send(JSON.stringify(hello))
          }
          ws.onmessage = ev => {
            deliverEvent({ kind: 'clock', value: String(Date.now()) })
            deliverEvent({ kind: 'watch.message', body: String(ev.data) })
          }
          ws.onclose = ev => deliverEvent({ kind: 'watch.closed', status: ev.code })
        } else if (cmd.method === 'send') {
          if (ws && ws.readyState === WebSocket.OPEN) {
            const reqId = (typeof crypto !== 'undefined' && crypto.randomUUID)
              ? crypto.randomUUID()
              : `${Date.now().toString(16).padStart(8, '0')}-0000-4000-8000-000000000001`
            let action
            try { action = JSON.parse(cmd.body) } catch { action = null }
            if (action) ws.send(JSON.stringify({ requestId: reqId, action }))
          }
        } else if (cmd.method === 'close') {
          if (ws) { try { ws.close() } catch {} ws = null }
        }
        break
      }
      case 'web.media':
        media.handleCommand(cmd.method, cmd.body)
        break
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
      handle, id, msToNs(performance.now()), basis, op,
      anchor >>> 0, caret >>> 0, BigInt(planes.io.ptr), BigInt(bytes.length),
    )
    step(EV.tick)
  }

  const controlNodes = new Map()
  let autoFocusedKey = ''
  let inFocusHandler = false
  function syncNativeControls(controls, focus, focusValue, modal, selAnchor, selCaret) {
    const seen = new Set()
    access.inert = modal
    let firstAutoInput = null
    let firstAutoKey = ''
    for (const c of controls) {
      if (c.role === ROLE.textField && (c.name === 'Folder on the server' || c.name === 'Title or TMDb ID' || (modal && c.name === 'Name'))) continue
      if (c.role !== ROLE.textField && !(c.role === ROLE.button && (c.name === 'Sign in' || c.name === 'Create account' || c.name === 'Continue'))) continue
      const isOver = !!(c.flags & CTRL_OVERLAY)
      const container = isOver ? accessOverlay : access
      const key = String(c.id)
      seen.add(key)
      let el = controlNodes.get(key)
      const wantTag = c.role === ROLE.textField ? 'INPUT' : 'BUTTON'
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
        } else {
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
      el.disabled = !!(c.flags & A11Y_FLAG.disabled)
      el.style.left = `${c.rect[0]}px`
      el.style.top = `${c.rect[1]}px`
      el.style.width = `${Math.max(1, c.rect[2])}px`
      el.style.height = `${Math.max(1, c.rect[3])}px`
      if (wantTag === 'INPUT') {
        if (!firstAutoInput && (c.name === 'Username' || c.name === 'Server address' || c.name === 'Search your libraries')) {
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
    if (firstAutoInput && firstAutoKey !== autoFocusedKey && document.activeElement?.tagName !== 'INPUT') {
      autoFocusedKey = firstAutoKey
      const target = firstAutoInput
      queueMicrotask(() => {
        if (target.isConnected && document.activeElement !== target) {
          target.focus({ preventScroll: true })
        }
      })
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
    const trCount = hv.getUint32(HEADER.tris, true)
    const sCount = hv.getUint32(HEADER.strokes, true)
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
    const ntr = pull(planes.tris, trCount)
    const ns = pull(planes.strokes, sCount)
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
      tris: new Uint8Array(buf, planes.tris.ptr, ntr * STRIDE.tri),
      triCount: ntr,
      strokes: new Uint8Array(buf, planes.strokes.ptr, ns * STRIDE.stroke),
      strokeCount: ns,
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
    drawImages2d(inkBase, frame, scale, imageMap, false)
    drawTris2d(inkBase, frame, scale, false)
    drawStrokes2d(inkBase, frame, scale, false)
    drawImages2d(inkOver, frame, scale, imageMap, true)
    drawTris2d(inkOver, frame, scale, true)
    drawStrokes2d(inkOver, frame, scale, true)

    syncPortals(surfaces)
    syncNativeControls(controls, lastFocus, focusValue, frame.modal, selAnchor, selCaret)
    updateSemantic(readA11ySnapshot(), width)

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
  surface.addEventListener('pointermove', ev => {
    const [x, y] = pt(ev)
    step(EV.move, 0, x, y)
    if (media.isPlaying()) dispatchUiMsg({ kind: 'pointerMove' })
  })
  surface.addEventListener('pointerdown', ev => {
    if (ev.target?.closest?.('[data-lumen-semantic]')) return
    const [x, y] = pt(ev)
    step(EV.down, 0, x, y)
  })
  let lastSurfaceUpAt = 0
  surface.addEventListener('pointerup', ev => {
    if (ev.target?.closest?.('[data-lumen-semantic]')) return
    if (media.isPlaying()) {
      const now = performance.now()
      if (ev.detail >= 2 || (now - lastSurfaceUpAt) < 350) {
        lastSurfaceUpAt = 0
        dispatchUiMsg({ kind: 'dblClickSurface' })
        return
      }
      lastSurfaceUpAt = now
    }
    const [x, y] = pt(ev)
    step(EV.up, 0, x, y)
  })
  surface.addEventListener('dblclick', ev => {
    if (ev.target?.closest?.('[data-lumen-semantic]')) return
    if (media.isPlaying()) dispatchUiMsg({ kind: 'dblClickSurface' })
  })
  let wheelAccum = 0
  let wheelAt = 0
  window.addEventListener('wheel', ev => {
    if (media.isPlaying()) {
      const target = ev.target
      const overPanel = target?.closest?.('.show-drawer, .media-player-settings-panel')
      if (!overPanel && !ev.ctrlKey && Math.abs(ev.deltaY) >= Math.abs(ev.deltaX) && ev.deltaY !== 0) {
        ev.preventDefault()
        const now = performance.now()
        if (now - wheelAt > 400 || (wheelAccum !== 0 && Math.sign(ev.deltaY) !== Math.sign(wheelAccum))) {
          wheelAccum = 0
        }
        wheelAt = now
        wheelAccum += ev.deltaY
        if (Math.abs(wheelAccum) >= 40) {
          const dir = wheelAccum < 0 ? 'up' : 'down'
          wheelAccum = 0
          dispatchUiMsg({ kind: 'playerKey', key: dir })
        }
        return
      }
      if (overPanel || ev.ctrlKey || Math.abs(ev.deltaX) > Math.abs(ev.deltaY)) return
    }
    ev.preventDefault()
    const [x, y] = pt(ev)
    step(EV.move, 0, x, y)
    step(EV.scroll, 0, Math.round(-ev.deltaX * 16), Math.round(-ev.deltaY * 16))
  }, { passive: false })

  window.addEventListener('keydown', ev => {
    if (ev.defaultPrevented) return
    if (document.activeElement?.tagName === 'INPUT' && document.activeElement?.type !== 'range' && ev.key !== 'Escape') return
    if ((ev.key === ' ' || ev.key === 'Enter') && (document.activeElement?.tagName === 'BUTTON' || document.activeElement?.tagName === 'A')) return
    if (media.isPlaying() && document.activeElement?.type !== 'range' && !ev.ctrlKey && !ev.metaKey && !ev.altKey) {
      const pk = ev.key === ' ' ? 'space'
        : ev.key === 'ArrowLeft' ? 'left'
        : ev.key === 'ArrowRight' ? 'right'
        : ev.key === 'ArrowUp' ? 'up'
        : ev.key === 'ArrowDown' ? 'down'
        : ev.key === 'Home' ? 'home'
        : ev.key === 'End' ? 'end'
        : (ev.key === 'f' || ev.key === 'F') ? 'f'
        : (ev.key === 'm' || ev.key === 'M') ? 'm'
        : ev.key === '.' ? '.'
        : ev.key === ',' ? ','
        : ''
      if (pk) {
        ev.preventDefault()
        dispatchUiMsg({ kind: 'playerKey', key: pk })
        return
      }
    }
    if (ev.key === 'Escape') {
      dispatchUiMsg({ kind: 'escape' })
    }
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

  document.addEventListener('fullscreenchange', () => {
    deliverEvent({ kind: 'fullscreen', flag: !!document.fullscreenElement })
  })

  window.addEventListener('popstate', () => {
    const p = location.pathname.replace(/^\/web/, '') || '/'
    deliverEvent({ kind: 'route', key: p, value: location.search || '' })
  })

  window.addEventListener('pagehide', ev => {
    if (!media.isPlaying()) return
    if (ev.persisted) dispatchUiMsg({ kind: 'action', name: 'player-suspend' })
    else dispatchUiMsg({ kind: 'action', name: 'player-back' })
  })

  window.addEventListener('pageshow', ev => {
    if (ev.persisted && media.isPlaying()) {
      dispatchUiMsg({ kind: 'action', name: 'player-resume-session' })
    }
  })

  new ResizeObserver(() => {
    const prevW = width
    width = Math.max(320, surface.clientWidth || window.innerWidth)
    height = Math.max(240, surface.clientHeight || window.innerHeight)
    if (prevW < 768 && width >= 768) dispatchUiMsg({ kind: 'mobileNav', open: false })
    step(EV.resize, 0, Math.round(width * 16), Math.round(height * 16))
  }).observe(surface)

  deliverEvent({ kind: 'clock', value: String(Date.now()) })
  try {
    const td = localStorage.getItem('lumen.playerTimeDisplay')
    if (td) deliverEvent({ kind: 'storage.init', key: '__timeDisplay__', value: td })
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i)
      if (!k) continue
      if (k.startsWith('lumen.browse.')) {
        deliverEvent({ kind: 'storage.init', key: k.slice('lumen.browse.'.length), value: localStorage.getItem(k) || '' })
      } else if (k.startsWith('lumen.volume.')) {
        deliverEvent({ kind: 'storage.init', key: `vol:${k.slice('lumen.volume.'.length)}`, value: localStorage.getItem(k) || '100' })
      }
    }
  } catch {}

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
