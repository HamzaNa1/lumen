// Lumen Web Host over Blood's `ui.web` (`pkg/ui/web/js/*`).
// Drives the `client.wasm` Blood UI surface, renders quads, text,
// vector strokes & triangles (Lumen logo + icons), artwork images, and the `<video>`
// surface portal, projects ARIA controls & semantic structure, and executes HostCmds.
import {
  HEADER_WORDS, HEADER_BYTES, HEADER, STRIDE, A11Y, CLIP, FACE, QUAD, QUAD_KIND, QUAD_OVERLAY, QUAD_CLIP_INDEX,
  QUAD_OVERLAY_BAND_MASK, QUAD_OVERLAY_BAND_SHIFT, QUAD_FROST,
  EV, A11Y_ACT, ROLE, A11Y_FLAG, CTRL_OVERLAY,
  FLAG_RING, FLAG_HAS_FOCUS_VALUE, FLAG_MODAL,
  SURFACE_VISIBLE, SURFACE_OVERLAY, SURFACE, NO_CLIP, decodeWakeup,
} from './abi.js'
import { drawQuads2d, decodeHalf, readRuns } from './render.js'
import { bindEditor } from './editor.js'
import { createWebMediaController } from './media.mjs'
import { createSemanticMirror } from './a11y.mjs'

const VIDEO_SURFACE_SLOT = 1
const decoder = new TextDecoder('utf-8', { ignoreBOM: true })
const encoder = new TextEncoder()

// randomUUID is restricted to secure contexts. LAN viewers also need a
// distinct identity per tab that survives a socket reconnect.
function watchId() {
  if (crypto.randomUUID) return crypto.randomUUID()
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = (bytes[6] & 15) | 64
  bytes[8] = (bytes[8] & 63) | 128
  const hex = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-')
}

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
  ctx.beginPath()
  if (w > 0 && h > 0) {
    const radii = [0, 4, 8, 12].map(offset => Math.max(0, dv.getFloat32(CLIP.radii + offset, true)))
    if (radii.some(r => r > 0)) ctx.roundRect(x, y, w, h, radii)
    else ctx.rect(x, y, w, h)
  } else ctx.rect(0, 0, 0, 0)
  ctx.clip()
}

// Join adjacent segments with the same paint so a rounded corner is stroked only once.
function continuesPath(dv, a, b) {
  if (dv.getUint32(b + 60, true) === 2 ||
      dv.getFloat32(a + 16, true) !== dv.getFloat32(b, true) ||
      dv.getFloat32(a + 20, true) !== dv.getFloat32(b + 4, true)) return false
  // Width, premultiplied RGBA, clip and caps must match.
  for (const word of [24, 40, 44, 48, 56]) {
    if (dv.getUint32(a + word, true) !== dv.getUint32(b + word, true)) return false
  }
  return true
}

function drawStrokes(ctx, frame, dv, start, end) {
  const size = STRIDE.stroke
  for (let off = start; off < end; off += size) {
    const color = decodeHalfColor(dv, off + 40)
    if (!color) continue
    const sx = dv.getFloat32(off, true)
    const sy = dv.getFloat32(off + 4, true)
    const halfW = dv.getFloat32(off + 24, true)
    const caps = dv.getUint32(off + 56, true)
    ctx.save()
    applyClipIndex(ctx, frame.clips, frame.clipCount, dv.getUint32(off + 48, true))
    ctx.beginPath()
    ctx.strokeStyle = color
    ctx.lineWidth = Math.max(0.5, halfW * 2)
    ctx.lineCap = caps & 1 ? 'round' : 'butt'
    ctx.lineJoin = 'round'
    if (caps & 16) {
      const period = decodeHalf(dv.getUint16(off + 38, true))
      const duty = dv.getUint8(off + 52) / 255
      ctx.setLineDash([period * duty, period * (1 - duty)])
    }
    if (dv.getUint32(off + 60, true) === 2) {
      const from = dv.getFloat32(off + 8, true)
      const to = dv.getFloat32(off + 12, true)
      ctx.arc(sx, sy, Math.max(0.1, dv.getFloat32(off + 16, true)), from, to, to < from)
    } else {
      ctx.moveTo(sx, sy)
      for (;;) {
        const x = dv.getFloat32(off + 16, true)
        const y = dv.getFloat32(off + 20, true)
        if (dv.getUint32(off + 60, true) === 0) ctx.lineTo(x, y)
        else ctx.quadraticCurveTo(dv.getFloat32(off + 8, true), dv.getFloat32(off + 12, true), x, y)
        if (x === sx && y === sy) {
          ctx.closePath()
          break
        }
        if (off + size >= end || (caps & 16) || !continuesPath(dv, off, off + size)) break
        off += size
      }
    }
    ctx.stroke()
    ctx.restore()
  }
}

function drawTriangle(ctx, frame, dv, off) {
  const color = decodeHalfColor(dv, off + 24)
  if (!color) return
  ctx.save()
  applyClipIndex(ctx, frame.clips, frame.clipCount, dv.getUint32(off + 48, true))
  ctx.beginPath()
  ctx.moveTo(dv.getFloat32(off, true), dv.getFloat32(off + 4, true))
  ctx.lineTo(dv.getFloat32(off + 8, true), dv.getFloat32(off + 12, true))
  ctx.lineTo(dv.getFloat32(off + 16, true), dv.getFloat32(off + 20, true))
  ctx.closePath()
  ctx.fillStyle = color
  ctx.fill()
  ctx.restore()
}

function softenPoster(img) {
  const tile = document.createElement('canvas')
  tile.width = Math.min(128, img.naturalWidth)
  tile.height = Math.min(512, Math.max(1, Math.round(tile.width * img.naturalHeight / img.naturalWidth)))
  const ctx = tile.getContext('2d')
  if (!ctx) return img
  ctx.filter = 'blur(3px) saturate(1.3)'
  ctx.drawImage(img, 0, 0, tile.width, tile.height)
  return tile
}

function drawImage(ctx, frame, dv, off, imageMap) {
  const img = imageMap.get(dv.getUint32(off + 56, true))
  if (!img) return
  const x = dv.getFloat32(off, true)
  const y = dv.getFloat32(off + 4, true)
  const w = dv.getFloat32(off + 8, true)
  const h = dv.getFloat32(off + 12, true)
  const flags = dv.getUint32(off + 60, true)
  if (!(w > 0 && h > 0)) return
  ctx.save()
  if (flags & QUAD_CLIP_INDEX) {
    applyClipIndex(ctx, frame.clips, frame.clipCount, flags >>> 16)
  } else {
    ctx.beginPath()
    ctx.rect(dv.getFloat32(off + 16, true), dv.getFloat32(off + 20, true),
      dv.getFloat32(off + 24, true), dv.getFloat32(off + 28, true))
    ctx.clip()
  }
  ctx.globalAlpha = decodeHalf(dv.getUint16(off + 54, true))
  const iw = img.naturalWidth || img.width
  const ih = img.naturalHeight || img.height
  const u = dv.getFloat32(off + 32, true)
  const v = dv.getFloat32(off + 36, true)
  const du = dv.getFloat32(off + 40, true) - u
  const dvHeight = dv.getFloat32(off + 44, true) - v
  ctx.drawImage(img, u * iw, v * ih, du * iw, dvHeight * ih, x, y, w, h)
  ctx.restore()
}

const fontWeights = [400, 500, 600, 700, 400, 300]

function textFont(face, size) {
  const family = face === FACE.mono || face === FACE.tabularMono ? 'ui-monospace,monospace' : 'system-ui,sans-serif'
  return `${fontWeights[face] ?? 400} ${size}px ${family}`
}

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

function ellipsize(ctx, text, width) {
  const end = '…'
  const budget = width - ctx.measureText(end).width
  if (budget <= 0) return ''
  const stops = Array.from(graphemes.segment(text), segment => segment.index)
  let lo = 0, hi = stops.length
  while (lo + 1 < hi) {
    const mid = (lo + hi) >>> 1
    if (ctx.measureText(text.slice(0, stops[mid])).width <= budget) lo = mid
    else hi = mid
  }
  return text.slice(0, stops[lo]) + end
}

function layoutText(ctx, runs, drawer) {
  const result = []
  for (const run of runs) {
    const { text, w, h, size, weight, face, align } = run
    if (!text || w <= 0 || h <= 0 || !size) continue
    const poster = align === 1 && weight === 600 && Math.abs(h - size * 1.25) < 0.1
    // The poster line box retains the container-relative size to 1/64px.
    const pt = poster ? Math.ceil(h * 64 / 1.25) / 64 : size
    const font = textFont(face, pt)
    const white = run.overlay && run.ink.startsWith('rgba(255,255,255,')
    const popover = run.overlay && size === 14 && !drawer
    let spacing = '0px'
    if (poster) spacing = `${-0.005 * pt}px`
    else if (size === 11 && h === 17 && weight === 600) spacing = '0.22px'
    else if (run.overlay && size === 11 && weight === 600) spacing = '0.66px'
    else if (align === 0 && weight >= 600 && !white && (size >= 15 || popover)) spacing = `${size * (size >= 30 ? -0.02 : size >= 22 ? -0.015 : -0.01)}px`
    ctx.font = font
    ctx.letterSpacing = spacing
    const metrics = ctx.measureText(text)
    const advance = metrics.width
    // Snap the start of centered and right-aligned text to the CSS layout grid.
    if (poster) {
      const inset = (w - advance) / 2
      run.x += Math.floor(inset * 64) / 64 - inset
    }
    if (align === 2) run.x += advance - Math.ceil(advance * 64) / 64
    const ascent = metrics.fontBoundingBoxAscent ?? size
    const descent = metrics.fontBoundingBoxDescent ?? size * 0.3
    const lineHeight = h >= size * 1.14 && h <= size * 1.6 ? h : Math.floor(size * (size >= 20 ? 1.2 : 1.45) * 64) / 64
    // CSS gives the odd pixel of line leading to the bottom of the line box.
    const baseline = height => ascent + Math.floor((height - ascent - descent) / 2) - height / 2
    run.baseline = baseline(lineHeight)
    run.font = font
    run.spacing = spacing
    if (advance <= w) {
      result.push(run)
    } else if (h >= size * (align === 0 ? 2.2 : 2.9) && text.includes(' ')) {
      const lines = []
      let line = ''
      for (const word of text.split(' ')) {
        const joined = line ? line + ' ' + word : word
        if (line && ctx.measureText(joined).width > w) {
          lines.push(line)
          line = word
        } else line = joined
      }
      lines.push(line)
      const lineHeight = Math.min(size * 1.6, h / lines.length)
      lines.forEach((text, i) => result.push({ ...run, text, y: run.y + lineHeight * i, h: lineHeight, baseline: baseline(lineHeight) }))
    } else {
      result.push(advance <= w + 1 ? run : { ...run, text: ellipsize(ctx, text, w) })
    }
  }
  return result
}

function paintText(ctx, run, scale) {
  const { text, font, align, bounds, radii, x, y, w, h } = run
  ctx.save()
  if (bounds?.some(n => n !== 0)) {
    ctx.beginPath()
    if (radii) ctx.roundRect(...bounds, radii)
    else ctx.rect(...bounds)
    ctx.clip()
  }
  ctx.font = font
  ctx.letterSpacing = run.spacing
  ctx.fillStyle = run.ink
  ctx.textAlign = ['left', 'center', 'right'][align] || 'left'
  ctx.textBaseline = 'alphabetic'
  ctx.fillText(text, x + align * w / 2, Math.round((y + h / 2 + run.baseline) * scale) / scale)
  ctx.restore()
}

const actionBlur = 10

function drawerAction(frame, view, at) {
  return frame.drawerOpen && view.getFloat32(at + QUAD.rect + 8, true) === view.getFloat32(at + QUAD.rect + 12, true)
}

// A drawer action and the artwork behind it share a canvas. A CSS backdrop
// there would only filter the video beneath both of them.
function blurDrawerAction(ctx, view, at, scale, opacity) {
  const x = view.getFloat32(at + QUAD.rect, true) * scale
  const y = view.getFloat32(at + QUAD.rect + 4, true) * scale
  const radius = view.getFloat32(at + QUAD.rect + 8, true) * scale / 2
  if (!(radius > 0) || !('filter' in ctx)) return
  const blur = actionBlur * scale
  const side = 2 * radius + 6 * blur
  const left = x - 3 * blur
  const top = y - 3 * blur
  ctx.save()
  ctx.resetTransform()
  ctx.beginPath()
  ctx.arc(x + radius, y + radius, radius, 0, Math.PI * 2)
  ctx.clip()
  ctx.filter = 'blur(' + blur + 'px)'
  ctx.globalAlpha = opacity
  ctx.drawImage(ctx.canvas, left, top, side, side, left, top, side, side)
  ctx.restore()
}

// A CSS box shadow stops at the panel edge. A canvas shadow also darkens
// the video under a translucent fill unless the inside is clipped out.
function paintPanels(ctx, frame, width, height, scale, view, start, end) {
  const size = STRIDE.quad
  const half = at => decodeHalf(view.getUint16(at, true))
  const draw = quads => drawQuads2d(ctx, { ...frame, quads, count: quads.length / size }, width, height, scale, 'all', false)
  let begin = start
  for (let at = start; at < end; at += size) {
    if (view.getUint32(at + QUAD.kind, true) !== QUAD_KIND.rect) continue
    if ((view.getUint32(at + QUAD.flags, true) & QUAD_FROST) && drawerAction(frame, view, at)) {
      if (begin < at) draw(frame.quads.subarray(begin, at))
      begin = at
      blurDrawerAction(ctx, view, at, scale, half(at + QUAD.border + 6))
      continue
    }
    if (!half(at + QUAD.shadow + 6)) continue
    const alpha = half(at + QUAD.fill + 6)
    if (!alpha || alpha >= 1) continue
    if (begin < at) draw(frame.quads.subarray(begin, at))
    const rect = [0, 4, 8, 12].map(i => view.getFloat32(at + QUAD.rect + i, true))
    const radii = [0, 2, 4, 6].map(i => Math.max(0, half(at + QUAD.radii + i)))
    const panel = frame.quads.slice(at, at + size)
    ctx.save()
    ctx.beginPath()
    ctx.rect(0, 0, width, height)
    ctx.roundRect(...rect, radii)
    ctx.clip('evenodd')
    panel.fill(0, QUAD.fill, QUAD.fill + 8)
    draw(panel)
    ctx.restore()
    panel.set(frame.quads.subarray(at + QUAD.fill, at + QUAD.fill + 8), QUAD.fill)
    panel.fill(0, QUAD.shadow, QUAD.shadow + 8)
    draw(panel)
    begin = at + size
  }
  if (begin < end) draw(frame.quads.subarray(begin, end))
}

// The video lives between the canvases. Filter it in the compositor so the
// backdrop follows each video frame even while the UI is asleep.
function paintBackdrop(parent, index, dv, at) {
  let pane = parent.children[index]
  if (!pane) {
    pane = document.createElement('div')
    pane.style.position = 'absolute'
    parent.appendChild(pane)
  }
  const half = off => decodeHalf(dv.getUint16(at + off, true))
  const box = off => dv.getFloat32(at + QUAD.rect + off, true) + 'px'
  pane.style.left = box(0)
  pane.style.top = box(4)
  pane.style.width = box(8)
  pane.style.height = box(12)
  pane.style.backdropFilter = half(QUAD.radii) === 0 ? 'blur(20px)' :
    pane.style.width === pane.style.height ? 'blur(' + actionBlur + 'px)' : 'blur(24px) saturate(140%)'
  pane.style.borderRadius = [0, 2, 4, 6].map(i => half(QUAD.radii + i) + 'px').join(' ')
  pane.style.opacity = half(QUAD.border + 6)
}

// Blood splits a frame into planes. Each band paints quads, triangles, images,
// strokes and finally text before the next band's backgrounds can cover them.
function paintScene(frame, width, height, scale, baseInk, overlayInk, imageMap, backdrops) {
  for (const ctx of [baseInk, overlayInk]) {
    ctx.setTransform(scale, 0, 0, scale, 0, 0)
    ctx.clearRect(0, 0, width, height)
  }
  const bands = new Map()
  let panes = 0
  function getBand(id) {
    if (!bands.has(id)) bands.set(id, { spans: [], runs: [] })
    return bands.get(id)
  }
  function collect(bytes, stride, flagOffset, paint) {
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    let last = -1
    let span
    for (let off = 0; off < bytes.length; off += stride) {
      const flags = dv.getUint32(off + flagOffset, true)
      if (paint === null && (flags & QUAD_FROST) && !drawerAction(frame, dv, off)) {
        paintBackdrop(backdrops, panes++, dv, off)
      }
      const band = (flags & QUAD_OVERLAY_BAND_MASK) >>> QUAD_OVERLAY_BAND_SHIFT
      const id = (flags & QUAD_OVERLAY ? 256 : 0) + band
      if (id !== last) {
        span = { dv, stride, start: off, end: off, paint }
        getBand(id).spans.push(span)
        last = id
      }
      span.end += stride
    }
  }
  collect(frame.quads, STRIDE.quad, QUAD.flags, null)
  while (backdrops.childElementCount > panes) backdrops.lastElementChild.remove()
  collect(frame.tris, STRIDE.tri, 52, drawTriangle)
  collect(frame.images, STRIDE.image, 60, drawImage)
  collect(frame.strokes, STRIDE.stroke, 56, drawStrokes)
  for (const run of frame.runs) getBand((run.overlay ? 256 : 0) + run.band).runs.push(run)

  for (const id of [...bands.keys()].sort((a, b) => a - b)) {
    const ctx = id < 256 ? baseInk : overlayInk
    const { spans, runs } = bands.get(id)
    for (const span of spans) {
      const { paint, dv, stride, start, end: limit } = span
      if (paint === null) {
        paintPanels(ctx, frame, width, height, scale, dv, start, limit)
      } else if (paint === drawStrokes) {
        drawStrokes(ctx, frame, dv, start, limit)
      } else {
        for (let off = start; off < limit; off += stride) paint(ctx, frame, dv, off, imageMap)
      }
    }
    for (const run of runs) paintText(ctx, run, scale)
  }
}

export async function startLumenWeb(wasmUrl) {
  const surface = document.getElementById('surface')
  const back = document.getElementById('back')
  const videoHost = document.getElementById('video-portal')
  const access = document.getElementById('access')
  const overlayBack = document.getElementById('overlay')
  const backdrops = document.createElement('div')
  backdrops.style.cssText = 'position:absolute;inset:0;pointer-events:none'
  overlayBack.before(backdrops)
  const accessOverlay = document.getElementById('access-overlay')

  const resp = await fetch(wasmUrl)
  if (!resp.ok) throw new Error(`Failed to fetch ${wasmUrl}: HTTP ${resp.status}`)
  const bytes = await resp.arrayBuffer()
  const metrics = document.createElement('canvas').getContext('2d')
  const env = {
    lumen_measure_text(ptr, len, size, face) {
      const text = decoder.decode(new Uint8Array(e.memory.buffer, ptr >>> 0, len >>> 0))
      metrics.font = textFont(face, size)
      return metrics.measureText(text).width
    }
  }
  // With host imports enabled Blood also links ui's native live-resize callback.
  // Its desktop entry points are unreachable from the web surface.
  const module = await WebAssembly.compile(bytes)
  for (const { name } of WebAssembly.Module.imports(module)) {
    if (name.startsWith('blood_ui_')) {
      env[name] = () => { throw new Error(`Unexpected native window call from ui.web: ${name}`) }
    }
  }
  const { exports: e } = await WebAssembly.instantiate(module, { env })
  if (typeof e.__wasm_call_ctors === 'function') e.__wasm_call_ctors()

  let width = Math.max(320, surface.clientWidth || window.innerWidth)
  let height = Math.max(240, surface.clientHeight || window.innerHeight)
  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches
  const alloc = n => {
    const p = e.blood_alloc(n, 16) >>> 0
    if (!p) throw new Error(`Wasm alloc failed (${n})`)
    return p
  }
  const handle = e.open_surface(width, height, reduced ? 1 : 0)
  if (!handle) throw new Error('Failed to open Blood UI web surface')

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

  // The opaque page lets the browser use the same subpixel text rendering as ordinary HTML.
  // Only the layer above the video needs transparency.
  const canvases = [back, overlayBack]
  const inkBase = back.getContext('2d', { alpha: false })
  const inkOver = overlayBack.getContext('2d')

  const inflight = new Map()
  const timers = new Map()
  const imageMap = new Map()
  let nextImageTex = 1
  let ws = null
  let watchClient = null
  let lastFocus = 0n
  let lastFocusRev = 0n
  let raf = 0
  let deadlineTimer = 0

  const bc = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('lumen.session') : null

  function deliverEvent(ev) {
    if (ev.kind === 'clock') ev.elapsedMs = Math.floor(performance.now())
    const encoded = encoder.encode(JSON.stringify(ev))
    ensurePlane(planes.io, Math.max(encoded.length, 1))
    new Uint8Array(e.memory.buffer, planes.io.ptr, encoded.length).set(encoded)
    e.lumen_deliver_event(handle, BigInt(planes.io.ptr), BigInt(encoded.length))
    if (ev.kind === 'web.media' && ev.key === 'time') step(EV.tick)
    else scheduleFrame()
  }

  function queueUiMsg(msg) {
    const encoded = encoder.encode(JSON.stringify(msg))
    ensurePlane(planes.io, Math.max(encoded.length, 1))
    new Uint8Array(e.memory.buffer, planes.io.ptr, encoded.length).set(encoded)
    e.lumen_dispatch_msg(handle, BigInt(planes.io.ptr), BigInt(encoded.length))
  }

  function dispatchUiMsg(msg) {
    queueUiMsg(msg)
    step(EV.tick)
  }

  const media = createWebMediaController(videoHost, deliverEvent)
  function scrollContent(top, choice = false) {
    e.lumen_scroll_content(handle, top, BigInt(Math.round(performance.now() * 1e6)), Number(choice))
    scheduleFrame()
  }
  const updateSemantic = createSemanticMirror(access, accessOverlay, dispatchUiMsg, scrollContent)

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
    if (!wrote) return null
    return JSON.parse(decoder.decode(new Uint8Array(e.memory.buffer, planes.io.ptr, wrote)))
  }

  async function copyToClipboard({ id, body }) {
    let copied = false
    try {
      await navigator.clipboard.writeText(body)
      copied = true
    } catch {}
    deliverEvent({ kind: 'clipboard.result', id, flag: copied })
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
        void copyToClipboard(cmd)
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
      case 'cursor.hidden':
        surface.classList.toggle('cursor-hidden', !!cmd.flag)
        break
      case 'image.release':
        imageMap.delete(cmd.id)
        break
      case 'image.load': {
        const img = new Image()
        const texId = nextImageTex++
        img.onload = () => {
          imageMap.set(texId, cmd.flag ? softenPoster(img) : img)
          deliverEvent({ kind: 'image.ready', id: cmd.id, code: texId, width: img.naturalWidth, height: img.naturalHeight })
        }
        img.onerror = () => deliverEvent({ kind: 'image.failed', id: cmd.id })
        img.src = cmd.path
        break
      }
      case 'timer.set': {
        if (timers.has(cmd.id)) clearTimeout(timers.get(cmd.id))
        timers.set(cmd.id, setTimeout(() => {
          timers.delete(cmd.id)
          const focus = document.activeElement
          const inUse = media.isPlaying() && focus?.matches(':focus-visible') &&
            !!focus.closest('.media-player-header, .media-player-console, .media-player-settings-panel')
          deliverEvent({ kind: 'timer', id: cmd.id, value: String(Date.now()), flag: inUse })
          step(EV.tick)
        }, Math.max(0, Number(cmd.delay_ms) || 0)))
        break
      }
      case 'timer.clear': {
        if (timers.has(cmd.id)) { clearTimeout(timers.get(cmd.id)); timers.delete(cmd.id) }
        break
      }
      case 'watch': {
        if (cmd.method === 'open' || cmd.method === 'close') {
          const old = ws
          ws = null
          old?.close()
        }
        if (cmd.method === 'open') {
          const proto = location.protocol === 'https:' ? 'wss:' : 'ws:'
          const socket = new WebSocket(`${proto}//${location.host}/api/v1/watch-groups`)
          ws = socket
          watchClient ??= watchId()
          socket.onopen = () => {
            if (ws !== socket) return
            const p = JSON.parse(cmd.body || '{}')
            const hello = { session: 'cookie', clientId: watchClient, readiness: true, buffers: true }
            if (p.resumeGroupId) hello.resumeGroupId = p.resumeGroupId
            socket.send(JSON.stringify(hello))
          }
          socket.onmessage = ev => {
            if (ws !== socket) return
            deliverEvent({ kind: 'clock', key: String(-new Date().getTimezoneOffset() * 60), value: String(Date.now()) })
            deliverEvent({ kind: 'watch.message', body: String(ev.data) })
          }
          socket.onclose = ev => {
            if (ws !== socket) return
            ws = null
            deliverEvent({ kind: 'watch.closed', status: ev.code })
          }
        } else if (cmd.method === 'send' && ws?.readyState === WebSocket.OPEN) {
          ws.send(cmd.body)
        } else if (cmd.method === 'close') {
          watchClient = null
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
  let lastControls = []
  let lastModal = false
  let autoFocusedKey = ''
  let inFocusHandler = false
  function updateCursorForPoint(px, py) {
    let next = 'default'
    for (let i = lastControls.length - 1; i >= 0; i--) {
      const c = lastControls[i]
      if (lastModal && !(c.flags & CTRL_OVERLAY)) continue
      const [rx, ry, rw, rh] = c.rect
      if (rw <= 0 || rh <= 0) continue
      if (px >= rx && px <= rx + rw && py >= ry && py <= ry + rh) {
        if ((c.flags & A11Y_FLAG.disabled) || c.value === 'pl-surface' || c.value === 'pl-info-panel') break
        if (c.role === ROLE.textField) { next = 'text'; break }
        if (c.role === ROLE.button || c.role === ROLE.link || c.role === ROLE.checkbox
            || c.role === ROLE.switch || c.role === ROLE.tab || c.role === ROLE.menuItem
            || c.role === ROLE.slider) {
          next = 'pointer'
          break
        }
      }
    }
    if (surface.style.cursor !== next) surface.style.cursor = next
  }
  function syncNativeControls(controls, focus, focusValue, modal, selAnchor, selCaret, fields, transcoding) {
    lastControls = controls
    lastModal = modal
    const seen = new Set()
    access.inert = modal
    let firstAutoInput = null
    let firstAutoKey = ''
    for (const c of controls) {
      const closeDialog = c.value === 'close-dialog' && c.role === ROLE.button
      if (!closeDialog && c.role !== ROLE.textField && !(c.role === ROLE.button && (c.name === 'Sign in' || c.name === 'Create account' || c.name === 'Continue'))) continue
      const isOver = !!(c.flags & CTRL_OVERLAY)
      const container = isOver ? accessOverlay : access
      const key = String(c.id)
      seen.add(key)
      let el = controlNodes.get(key)
      const wantTag = c.role === ROLE.textField ? 'INPUT' : 'BUTTON'
      if (!el || el.tagName !== wantTag) {
        if (el) (el._box || el).remove()
        el = document.createElement(wantTag.toLowerCase())
        el.dataset.bloodId = key
        if (wantTag === 'INPUT') {
          el._box = document.createElement('span')
          el._box.className = 'text-field'
          el._box.appendChild(el)
          const lname = c.name.toLowerCase()
          const isSecret = lname.includes('password') || lname.includes('api key')
          const numeric = fields[key]?.[3]
          el.type = numeric ? 'number' : isSecret ? 'password' : 'text'
          if (lname === 'username') el.autocomplete = 'username'
          else if (lname === 'password') el.autocomplete = 'current-password'
          else if (lname === 'new password') el.autocomplete = 'new-password'
          if (lname === 'server address') el.placeholder = 'http://192.168.1.10:3210'
          else if (lname === 'route address') el.placeholder = 'https://media.example'
          else if (lname === 'search your libraries') {
            el._box.className = 'search-field'
            el.placeholder = 'Search movies, shows, and episodes'
            el.autocomplete = 'off'
            el.spellcheck = false
          } else if (lname === 'title or tmdb id') el.placeholder = 'Search by title or TMDb ID'
          else if (lname === 'name' && !modal) el.placeholder = 'Movie night'
          else if (lname === 'group password') el.placeholder = 'Password'
          else if (lname === 'new password') el.placeholder = 'Leave blank to keep the current password'
          if (numeric) {
            // Number inputs have their own stepper and do not support the text selection API.
            const [name, maximum] = numeric
            el.min = '1'
            el.max = String(maximum)
            el.required = true
            el.oninput = () => dispatchUiMsg({ kind: 'field', name, value: el.value })
          } else {
            el._editorSync = bindEditor(el, c.id, commitEdit)
          }
        } else {
          el.type = 'button'
          el.addEventListener('click', () => {
            const lo = Number(c.id & 0xffffffffn) | 0
            const hi = Number((c.id >> 32n) & 0xffffffffn) | 0
            step(EV.a11yAction, A11Y_ACT.press, lo, hi)
          })
        }
        el.addEventListener('focus', () => {
          if (el.hasAttribute('data-offscreen')) {
            scrollContent(0)
            step(EV.tick)
          }
          const lo = Number(c.id & 0xffffffffn) | 0
          const hi = Number((c.id >> 32n) & 0xffffffffn) | 0
          inFocusHandler = true
          try { step(EV.a11yAction, A11Y_ACT.focus, lo, hi) } finally { inFocusHandler = false }
        })
        controlNodes.set(key, el)
        container.insertBefore(el._box || el, isOver ? container.querySelector('[data-lumen-semantic]') : null)
        if (closeDialog) queueMicrotask(() => {
          if (el.isConnected) el.focus({ preventScroll: true })
        })
      } else if ((el._box || el).parentNode !== container) {
        container.appendChild(el._box || el)
      }
      el.setAttribute('aria-label', closeDialog ? 'Close dialog' : c.name)
      el.disabled = !!(c.flags & A11Y_FLAG.disabled)
      const box = el._box || el
      box.style.left = `${c.rect[0]}px`
      box.style.top = `${c.rect[1]}px`
      box.style.width = `${Math.max(1, c.rect[2])}px`
      box.style.height = `${Math.max(1, c.rect[3])}px`
      if (wantTag === 'INPUT') {
        if (transcoding && (c.flags & CTRL_OVERLAY)) {
          if (!el.hasAttribute('form')) el.setAttribute('form', 'transcoding-settings')
        } else el.removeAttribute('form')
        const [bg, left, right] = fields[key] || ['#1e1e21', 12, 12]
        el.style.setProperty('--field-bg', bg)
        if (box.className === 'search-field') {
          box.style.paddingLeft = `${left - 2}px`
          box.style.paddingRight = `${right - 2}px`
        }
        el.toggleAttribute('data-offscreen', !!c.offscreen)
        const groupField = !modal && (c.name === 'Name' || c.name === 'Group password')
        const autoField = !isOver && (c.name === 'Username' || c.name === 'Server address' || (c.name === 'Search your libraries' && !c.value))
        if (!el.disabled && !c.offscreen && (groupField || (!firstAutoInput && autoField))) {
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
        } else if ((el.type === 'number' || document.activeElement !== el) && el.value !== val) {
          el.value = val
        }
      } else if (el.textContent !== c.name) {
        // WebKit cancels a click if focus replaces the text node under the pointer.
        el.textContent = c.name
      }
    }
    for (const [k, el] of controlNodes) {
      if (!seen.has(k)) { (el._box || el).remove(); controlNodes.delete(k) }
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
    const scale = window.devicePixelRatio || 1
    const ok = e.step_surface(handle, msToNs(now), kind, mods, a, b, BigInt(headerPtr), BigInt(HEADER_WORDS), scale)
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

    const [layout, state] = readA11ySnapshot()
    const buf = e.memory.buffer
    const clips = new Uint8Array(buf, planes.clips.ptr, nc * STRIDE.clip)
    const runs = layoutText(inkBase, readRuns(buf, planes.runs.ptr, nr, planes.text.ptr, ntext, clips, nc), state?.player?.drawerOpen)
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
      drawerOpen: state?.player?.drawerOpen,
      ring: !!(flags & FLAG_RING),
      modal: !!(flags & FLAG_MODAL),
    }

    const pw = Math.round(width * scale)
    const ph = Math.round(height * scale)
    for (const c of canvases) {
      if (c && (c.width !== pw || c.height !== ph)) { c.width = pw; c.height = ph }
    }
    paintScene(frame, width, height, scale, inkBase, inkOver, imageMap, backdrops)

    syncPortals(surfaces)
    const filterInput = layout[3]
    if (filterInput && !controls.some(c => c.id === BigInt(filterInput[0]))) {
      const [id, x, y, w, h, value, name] = filterInput
      controls.push({ id: BigInt(id), name, role: ROLE.textField, flags: 0, rect: [x, y, w, h], value, offscreen: true })
    }
    syncNativeControls(controls, lastFocus, focusValue, frame.modal, selAnchor, selCaret, layout[4],
      state?.dialog === 'settings' && state.category === 'Transcoding')
    updateSemantic(state, width, layout, controls.filter(c => c.role !== ROLE.textField))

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
    const r = surface.getBoundingClientRect()
    const lx = ev.clientX - r.left
    const ly = ev.clientY - r.top
    const x = Math.round(lx * 16)
    const y = Math.round(ly * 16)
    if (media.isPlaying()) queueUiMsg({ kind: 'pointerMove' })
    step(EV.move, 0, x, y)
    updateCursorForPoint(lx, ly)
  })
  surface.addEventListener('pointerdown', ev => {
    if (ev.target?.closest?.('button[data-blood-id], [data-lumen-semantic] :is(button, a, input, select, [role=option], [role=menuitem])')) return
    if (accessOverlay.dataset.dialog && !ev.target.closest('input, .text-field')) {
      ev.preventDefault()
      accessOverlay.focus({ preventScroll: true })
    }
    const [x, y] = pt(ev)
    step(EV.down, 0, x, y)
  })
  surface.addEventListener('pointerup', ev => {
    if (ev.target?.closest?.('button[data-blood-id], [data-lumen-semantic] :is(button, a, input, select, [role=option], [role=menuitem])')) return
    const [x, y] = pt(ev)
    step(EV.up, 0, x, y)
  })
  window.addEventListener('wheel', ev => {
    if (ev.defaultPrevented || ev.ctrlKey || ev.altKey || ev.metaKey) return
    if (media.isPlaying()) {
      if (ev.shiftKey || Math.abs(ev.deltaX) > Math.abs(ev.deltaY) || ev.deltaY === 0) return
      if (ev.target?.closest?.('.show-drawer-body')) return
      if (ev.target?.closest?.('.show-drawer-scrim')) { ev.preventDefault(); return }
      const panel = ev.target?.closest?.('.show-drawer, .media-player-settings-panel, .media-player-info, [role="dialog"], [role="menu"], [role="listbox"]')
      if (!panel) {
        ev.preventDefault()
        const scale = ev.deltaMode === 1 ? 40 : ev.deltaMode === 2 ? 120 : 1
        dispatchUiMsg({ kind: 'playerWheel', dy: -ev.deltaY * scale, time: ev.timeStamp })
        return
      }
    }
    ev.preventDefault()
    const [x, y] = pt(ev)
    step(EV.move, 0, x, y)
    step(EV.scroll, 0, Math.round(-ev.deltaX * 16), Math.round(-ev.deltaY * 16))
  }, { passive: false })

  function tabInDialog(reverse) {
    const stops = Array.from(accessOverlay.querySelectorAll('button:enabled, input:enabled, a[href]'))
      .filter(el => el.tabIndex >= 0 && !el.closest('[inert]'))
    if (!stops.length) return
    // Text fields and semantic buttons live under different parents. The canvas
    // control order interleaves them as they appear in the settings form.
    if (accessOverlay.dataset.dialog === 'settings') {
      const order = new Map()
      lastControls.forEach((c, i) => {
        order.set(String(c.id), c.value === 'close-dialog' ? -1 : i)
        if (c.value) order.set(c.value, i)
        if (c.name) order.set('label:' + c.name, i)
      })
      const rank = el => order.get(el.dataset.bloodId || el.dataset.a11yKey || 'label:' + el.dataset.controlLabel) ?? lastControls.length
      stops.sort((a, b) => rank(a) - rank(b))
    }
    const index = stops.indexOf(document.activeElement)
    const next = index < 0 ? (reverse ? stops.length - 1 : 0) : (index + (reverse ? -1 : 1) + stops.length) % stops.length
    const target = stops[next]
    target.focus({ preventScroll: true })
    // Handling Tab here bypasses the browser's selection of the field value.
    if (target.matches('input:is([type=text], [type=number], [type=password])')) target.select()
  }

  window.addEventListener('keydown', ev => {
    if (ev.defaultPrevented) return
    if (ev.key === 'Tab' && accessOverlay.dataset.dialog && !ev.altKey && !ev.ctrlKey && !ev.metaKey) {
      ev.preventDefault()
      tabInDialog(ev.shiftKey)
      return
    }
    if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === 'k') {
      ev.preventDefault()
      step(EV.key, 1, 107, 0)
      return
    }
    if (document.activeElement?.tagName === 'INPUT' && document.activeElement?.type !== 'range') {
      if (ev.key === 'Enter') {
        if (document.activeElement.form) return
        step(EV.key, 0, 13, 0)
        return
      }
      if (ev.key !== 'Escape') return
    }
    if ((ev.key === ' ' || ev.key === 'Enter') && (document.activeElement?.tagName === 'BUTTON' || document.activeElement?.tagName === 'A')) return
    if (media.isPlaying() && document.activeElement?.type !== 'range' && !ev.ctrlKey && !ev.metaKey && !ev.altKey && !ev.shiftKey) {
      if ((ev.key === 'ArrowUp' || ev.key === 'ArrowDown') && ev.target?.closest?.('.show-drawer, [role="dialog"]')) return
      const pk = ev.key === ' ' ? (ev.repeat ? '' : 'space')
        : ev.key === 'ArrowLeft' ? 'left'
        : ev.key === 'ArrowRight' ? 'right'
        : ev.key === 'ArrowUp' ? 'up'
        : ev.key === 'ArrowDown' ? 'down'
        : (ev.key === 'f' || ev.key === 'F') ? (ev.repeat ? '' : 'f')
        : (ev.key === 'm' || ev.key === 'M') ? (ev.repeat ? '' : 'm')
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
      ev.preventDefault()
      dispatchUiMsg({ kind: 'escape' })
      return
    }
    const mods = (ev.shiftKey ? 2 : 0) | (ev.altKey ? 4 : 0) | ((ev.metaKey || ev.ctrlKey) ? 1 : 0)
    let code = 0
    if (ev.key === 'Enter') code = 13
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

  deliverEvent({ kind: 'origin', value: location.origin })
  deliverEvent({ kind: 'clock', key: String(-new Date().getTimezoneOffset() * 60), value: String(Date.now()) })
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
