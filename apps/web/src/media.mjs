// Browser media playback controller for Lumen Web:
// Direct-play canPlayType probing, automatic server transcode fallback (MP4/WebM,
// video=copy -> h264/vp8, audio formats, seek offsets), MSE adaptive streaming via
// the Blood transport.wasm worker, WebVTT subtitles with caching & offset shifting,
// audio track switching, frame stepping, 20s load timeout, and live telemetry.

function getSessionStreams(session) {
  if (Array.isArray(session?.media?.streams)) return session.media.streams
  if (Array.isArray(session?.streams)) return session.streams
  return []
}

function isAudioOnlyMedia(session, vEl) {
  if (session?.media?.video) return false
  if (vEl && vEl.videoWidth > 0) return false
  const streams = getSessionStreams(session)
  const videoStreams = streams.filter(s => s.kind === 'video' && !s.attachedPic && !s.isAttachedPicture)
  return videoStreams.length === 0 && streams.some(s => s.kind === 'audio')
}

const VIDEO_CODECS = {
  h264: 'avc1.640028',
  avc: 'avc1.640028',
  avc1: 'avc1.640028',
  hevc: 'hvc1.1.6.L120.B0',
  h265: 'hvc1.1.6.L120.B0',
  vp8: 'vp8',
  vp9: 'vp09.00.10.08',
  av1: 'av01.0.08M.08',
}
const AUDIO_CODECS = {
  aac: 'mp4a.40.2',
  mp3: 'mp3',
  opus: 'opus',
  vorbis: 'vorbis',
  flac: 'flac',
  ac3: 'ac-3',
  eac3: 'ec-3',
  dts: 'dtsc',
  truehd: 'mlpa',
}

function audioCodecProbe(codec, mime = 'audio/mp4') {
  const name = String(codec || '').toLowerCase()
  if (
    (mime === 'audio/aac' && name === 'aac') ||
    (mime === 'audio/mpeg' && name === 'mp3') ||
    (mime === 'audio/flac' && name === 'flac') ||
    (mime === 'audio/wav' && name.startsWith('pcm_'))
  ) return mime
  const mapped = AUDIO_CODECS[name]
  return mapped ? `${mime}; codecs="${mapped}"` : null
}

function canDirectPlay(v, session) {
  const media = session?.media
  if (!media) return true
  const mime = media.mimeType
  if (!mime) return true
  if (v.canPlayType(mime) === '') return false
  const streams = getSessionStreams(session)
  const video = media.video || streams.find(s => s.kind === 'video' && !s.attachedPic && !s.isAttachedPicture)
  const audioStreams = streams.filter(s => s.kind === 'audio').sort((a, b) => (a.ordinal ?? 0) - (b.ordinal ?? 0))
  const audio = audioStreams.find(s => s.isDefault) || audioStreams[0]
  if (video) {
    const vc = String(video.codec || '').toLowerCase()
    const mapped = VIDEO_CODECS[vc]
    if (!mapped || v.canPlayType(`${mime}; codecs="${mapped}"`) === '') return false
  }
  if (audio) {
    const probe = audioCodecProbe(audio.codec, mime)
    if (!probe || v.canPlayType(probe) === '') return false
  }
  return true
}

function canCopyVideoInBrowser(v, session) {
  const streams = getSessionStreams(session)
  const vs = session?.media?.video || streams.find(s => s.kind === 'video' && !s.attachedPic && !s.isAttachedPicture)
  const vc = String(vs?.codec || '').toLowerCase()
  if (vc !== 'h264' && vc !== 'avc' && vc !== 'avc1') return false
  return v.canPlayType('video/mp4; codecs="avc1.640028, mp4a.40.2"') !== ''
}

function fmtBps(bps) {
  if (!Number.isFinite(bps) || bps <= 0) return ''
  if (bps >= 1000000) return `${(bps / 1000000).toFixed(1)} Mbps`
  return `${Math.round(bps / 1000)} kbps`
}

function parseMasterPlaylist(text) {
  const lines = String(text || '').split(/\r?\n/).map(l => l.trim()).filter(Boolean)
  const hasAudio = lines.some(l => l.startsWith('#EXT-X-MEDIA:') && l.includes('TYPE=AUDIO'))
  const renditions = []
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].startsWith('#EXT-X-STREAM-INF:')) continue
    const inf = lines[i]
    const uri = lines[i + 1] || ''
    const bwM = inf.match(/BANDWIDTH=(\d+)/)
    const resM = inf.match(/RESOLUTION=(\d+)x(\d+)/)
    const idM = uri.match(/^([^.?/]+)\.m3u8/)
    const id = idM ? idM[1] : (resM ? `${resM[2]}p` : `q${renditions.length}`)
    renditions.push({
      id,
      label: id,
      bandwidth: bwM ? Number(bwM[1]) : 1000000,
      width: resM ? Number(resM[1]) : 640,
      height: resM ? Number(resM[2]) : 360,
    })
  }
  renditions.sort((a, b) => a.height - b.height)
  return { hasAudio, renditions }
}

function appendBuf(sb, data) {
  return new Promise((resolve, reject) => {
    const finish = () => {
      sb.removeEventListener('updateend', onEnd)
      sb.removeEventListener('error', onErr)
    }
    const onEnd = () => { finish(); resolve() }
    const onErr = () => { finish(); reject(new Error('SourceBuffer append failed')) }
    sb.addEventListener('updateend', onEnd)
    sb.addEventListener('error', onErr)
    try {
      sb.appendBuffer(data)
    } catch (e) {
      finish()
      reject(e)
    }
  })
}

export function createWebMediaController(videoHost, deliverEvent) {
  let videoEl = null
  let current = null
  let converted = false
  let adaptiveMode = false
  let directPlayable = true
  let qualityMode = 'original'
  let convertedOffset = 0
  let convertedFormat = 'mp4'
  let convertedVideo = 'copy'
  let convertedAudio = 'aac'
  let activeAudioIndex = null
  let activeSubtitleId = ''
  let prevSubtitleId = ''
  let subtitleAbort = null
  let loadedSub = null
  let loadedSubOffset = 0
  const vttCache = new Map()
  let activeQuality = ''
  let loadTimer = 0
  let infoTimer = 0
  let seekSeq = 0
  let playGen = 0
  let firstFrameReady = false
  let playPending = false
  let awaitingConvertedSeek = false
  let isBuffering = false
  let lastTimePos = -1
  let pendingVol = null
  let pendingVolUntil = 0

  // MSE Adaptive state
  let adaptiveState = null

  function clearTimers() {
    if (loadTimer) { clearTimeout(loadTimer); loadTimer = 0 }
    if (infoTimer) { clearInterval(infoTimer); infoTimer = 0 }
  }

  function teardownVideo() {
    clearTimers()
    cleanupAdaptive()
    clearSubtitleTracks(videoEl)
    playGen++
    playPending = false
    firstFrameReady = false
    awaitingConvertedSeek = false
    isBuffering = false
    lastTimePos = -1
    pendingVol = null
    current = null
    if (videoEl) {
      const old = videoEl
      videoEl = null
      old.pause()
      old.removeAttribute('src')
      old.load()
      old.remove()
    }
  }

  function cleanupAdaptive() {
    if (!adaptiveState) return
    const st = adaptiveState
    adaptiveState = null
    adaptiveMode = false
    st.stopped = true
    if (st.pumpTimer) { clearInterval(st.pumpTimer); st.pumpTimer = 0 }
    if (st.abort) { try { st.abort.abort() } catch {} }
    if (st.worker) { try { st.worker.terminate() } catch {} }
    if (st.objectUrl) { try { URL.revokeObjectURL(st.objectUrl) } catch {} }
  }

  function removeTrackEl(el) {
    if (!el) return
    try { el.track.mode = 'disabled' } catch {}
    try { el.remove() } catch {}
    if (el.src) { try { URL.revokeObjectURL(el.src) } catch {} }
  }

  function clearSubtitleTracks(v) {
    if (subtitleAbort) { try { subtitleAbort.abort() } catch {} subtitleAbort = null }
    if (loadedSub) {
      removeTrackEl(loadedSub.element)
      loadedSub = null
    }
    loadedSubOffset = 0
    if (!v) return
    for (const track of Array.from(v.textTracks || [])) {
      if (track.kind === 'subtitles' || track.kind === 'captions') track.mode = 'disabled'
    }
  }

  function refreshPausedCue(v) {
    // Chromium can leave activeCues empty on the first frame of a paused replacement source.
    if (v && v.paused && v.currentTime === 0 && v.readyState >= 2 && !v.seeking) {
      try { v.currentTime = 0 } catch {}
    }
  }

  function retimeLoadedSub(sub, offset) {
    const { track } = sub.element
    track.mode = 'hidden'
    for (const { cue, start, end } of sub.cues) {
      if (cue.track === track) { try { track.removeCue(cue) } catch {} }
      if (end <= offset) continue
      cue.startTime = Math.max(0, start - offset)
      cue.endTime = Math.max(cue.startTime + 0.05, end - offset)
      try { track.addCue(cue) } catch {}
    }
  }

  function syncSubtitles(v) {
    if (!v) return
    const offset = (converted && !adaptiveMode) ? convertedOffset : 0
    for (const track of Array.from(v.textTracks || [])) {
      if (
        track !== loadedSub?.element.track &&
        track.mode === 'showing' &&
        (track.kind === 'subtitles' || track.kind === 'captions')
      ) {
        track.mode = 'disabled'
      }
    }
    if (loadedSub) {
      if (loadedSubOffset !== offset) retimeLoadedSub(loadedSub, offset)
      loadedSub.element.track.mode = 'showing'
      refreshPausedCue(v)
    }
    loadedSubOffset = offset
  }

  function emitInfo() {
    if (!videoEl || !current) return
    const q = typeof videoEl.getVideoPlaybackQuality === 'function' ? videoEl.getVideoPlaybackQuality() : null
    const dropped = q ? String(q.droppedVideoFrames ?? 0) : '0'
    const vRes = videoEl.videoWidth > 0 && videoEl.videoHeight > 0 ? `${videoEl.videoWidth}×${videoEl.videoHeight}` : ''
    const pDim = `${Math.round(videoEl.clientWidth || 0)}×${Math.round(videoEl.clientHeight || 0)}`
    const streams = getSessionStreams(current.session)
    const audioCount = streams.filter(s => s.kind === 'audio').length
    const audioSwitchable = audioCount > 0 && (converted || adaptiveMode || videoEl.audioTracks?.length === audioCount)
    const vid = current.session?.media?.video
    const bytes = Number(current.session?.media?.sizeBytes || 0)
    const length = Number(current.session?.durationSeconds || 0)
    const originalKbps = length > 0 ? Math.round(bytes * 8 / length / 1000) : 0
    const protoRaw = location.protocol.replace(':', '')
    const st = adaptiveState
    const rends = st ? [...st.renditions].reverse().map(r => ({
      id: r.id,
      kbps: Math.round((r.bandwidth || 0) / 1000),
    })) : []
    const playMethod = adaptiveMode
      ? `Converting (${activeQuality || st?.currentRendition?.id || 'Auto'})`
      : converted ? `Converting (${convertedFormat.toUpperCase()})` : 'Direct play'
    const videoH = Number(videoEl.videoHeight || st?.currentRendition?.height || vid?.size?.height || 0)
    deliverEvent({
      kind: 'web.media',
      key: 'info',
      body: JSON.stringify({
        player: 'HTML video player',
        protocol: adaptiveMode ? `HLS over ${protoRaw.toLowerCase()}` : protoRaw.toLowerCase(),
        playMethod,
        streamType: isAudioOnlyMedia(current.session, videoEl) ? 'Audio' : 'Video',
        format: convertedFormat,
        playerDimensions: pDim,
        videoResolution: vRes || (st?.currentRendition ? `${st.currentRendition.width}×${st.currentRendition.height}` : ''),
        videoHeight: videoH,
        audioSwitchable,
        originalKbps,
        droppedFrames: dropped,
        corruptedFrames: q?.corruptedVideoFrames != null ? String(q.corruptedVideoFrames) : '',
        measuredKbps: st && st.throughputBps > 0 ? Math.round(st.throughputBps / 1000) : 0,
        networkSpeed: st && st.throughputBps > 0 ? fmtBps(st.throughputBps) : '',
        qualityBitrate: st?.currentRendition ? fmtBps(st.currentRendition.bandwidth) : '',
        activeQuality: activeQuality || '',
        qualityMode,
        directPlayable,
        renditions: rends,
        converted: converted || adaptiveMode,
      }),
    })
  }

  function emitTime() {
    if (!videoEl || !current) return
    if (converted && !adaptiveMode && awaitingConvertedSeek) return
    deliverEvent({ kind: 'clock', key: String(-new Date().getTimezoneOffset() * 60), value: String(Date.now()) })
    const b = videoEl.buffered
    const rawPos = Number.isFinite(videoEl.currentTime) ? videoEl.currentTime : 0
    let rawEnd = 0
    if (b && b.length > 0) {
      for (let i = 0; i < b.length; i++) {
        if (rawPos >= b.start(i) - 0.25 && rawPos <= b.end(i) + 0.25) { rawEnd = b.end(i); break }
      }
      if (rawEnd === 0 && b.length > 0) rawEnd = b.end(b.length - 1)
    }
    const rawDur = Number.isFinite(videoEl.duration) && videoEl.duration > 0 ? videoEl.duration : 0
    const sessionDur = Number(current?.session?.durationSeconds || 0)
    const duration = (converted && !adaptiveMode && sessionDur > 0) ? sessionDur : (rawDur || sessionDur)
    const position = (converted && !adaptiveMode) ? convertedOffset + rawPos : rawPos
    const bufferedEnd = (converted && !adaptiveMode) ? convertedOffset + rawEnd : rawEnd
    deliverEvent({
      kind: 'web.media',
      key: 'time',
      body: JSON.stringify({
        position,
        duration,
        bufferedEnd,
        buffering: !videoEl.paused && (isBuffering || videoEl.readyState < 2),
        paused: videoEl.paused,
      }),
    })
  }

  function buildTranscodeUrl(startSec) {
    const base = current.streamPath
    const params = new URLSearchParams()
    params.set('grant', current.grant)
    params.set('transcode', '1')
    params.set('format', convertedFormat)
    if (!isAudioOnlyMedia(current.session)) {
      params.set('video', convertedVideo)
    }
    params.set('audio', convertedAudio)
    if (activeAudioIndex !== null && activeAudioIndex !== '') {
      params.set('audioIndex', String(activeAudioIndex))
    }
    if (startSec > 0.5) {
      params.set('start', startSec.toFixed(3))
    }
    return `${base}?${params.toString()}`
  }

  function pickConversionProfile(v, session) {
    const audioOnly = isAudioOnlyMedia(session)
    const canMp4 = v.canPlayType('video/mp4; codecs="avc1.640028, mp4a.40.2"') !== ''
    const canWebm = v.canPlayType('video/webm; codecs="vp8, opus"') !== ''
    if (audioOnly) {
      const canMp4A = v.canPlayType('audio/mp4; codecs="mp4a.40.2"') !== ''
      convertedFormat = canMp4A ? 'mp4' : 'webm'
      convertedVideo = 'none'
      convertedAudio = canMp4A ? 'aac' : 'opus'
      return
    }
    if (canMp4 || !canWebm) {
      convertedFormat = 'mp4'
      const streams = getSessionStreams(session)
      const vs = session?.media?.video || streams.find(s => s.kind === 'video' && !s.attachedPic && !s.isAttachedPicture)
      const vc = String(vs?.codec || '').toLowerCase()
      convertedVideo = (vc === 'h264' || vc === 'avc' || vc === 'avc1') ? 'copy' : 'h264'
      convertedAudio = 'aac'
    } else {
      convertedFormat = 'webm'
      convertedVideo = 'vp8'
      convertedAudio = 'opus'
    }
  }

  function armLoadTimeout() {
    if (loadTimer) clearTimeout(loadTimer)
    loadTimer = setTimeout(() => {
      loadTimer = 0
      if (!firstFrameReady && videoEl) {
        teardownVideo()
        deliverEvent({ kind: 'web.media', key: 'error', body: 'Timed out waiting for media to start.' })
      }
    }, 20000)
  }

  async function applySubtitle(streamId) {
    if (subtitleAbort) { try { subtitleAbort.abort() } catch {} subtitleAbort = null }
    prevSubtitleId = activeSubtitleId
    activeSubtitleId = streamId || ''
    if (!videoEl || !current) return
    if (!activeSubtitleId) {
      clearSubtitleTracks(videoEl)
      deliverEvent({ kind: 'web.media', key: 'subtitles-ready', body: '' })
      return
    }
    if (loadedSub && loadedSub.id === activeSubtitleId && loadedSub.element.parentNode === videoEl) {
      syncSubtitles(videoEl)
      deliverEvent({ kind: 'web.media', key: 'subtitles-ready', body: '' })
      return
    }
    const ac = new AbortController()
    subtitleAbort = ac
    const v = videoEl
    const cacheKey = `${current.streamPath}:${activeSubtitleId}`
    const element = document.createElement('track')
    try {
      let blob = vttCache.get(cacheKey)
      if (!blob) {
        const rev = current.session?.media?.revision || ''
        const revPart = rev ? `&revision=${encodeURIComponent(rev)}` : ''
        const url = `${current.streamPath}/subtitles/${encodeURIComponent(activeSubtitleId)}?grant=${encodeURIComponent(current.grant)}${revPart}`
        const r = await fetch(url, { credentials: 'same-origin', signal: ac.signal })
        if (!r.ok) throw new Error(`Subtitle extraction failed (HTTP ${r.status})`)
        blob = await r.blob()
        if (ac.signal.aborted || videoEl !== v || activeSubtitleId !== streamId) return
        vttCache.set(cacheKey, blob)
      }
      await new Promise((resolve, reject) => {
        element.onload = () => resolve()
        element.onerror = () => reject(new Error('Could not parse subtitles.'))
        ac.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true })
        element.kind = 'subtitles'
        element.src = URL.createObjectURL(blob)
        v.append(element)
        element.track.mode = 'hidden'
      })
      if (ac.signal.aborted || videoEl !== v || activeSubtitleId !== streamId) {
        removeTrackEl(element)
        return
      }
      const cues = Array.from(element.track.cues ?? [], cue => {
        if (typeof VTTCue !== 'undefined' && cue instanceof VTTCue && cue.line === 'auto') cue.line = -4
        return { cue, start: cue.startTime, end: cue.endTime }
      })
      if (!cues.length) throw new Error('Empty subtitle track.')
      const nextSub = { id: streamId, element, cues }
      const offset = (converted && !adaptiveMode) ? convertedOffset : 0
      if (offset > 0) retimeLoadedSub(nextSub, offset)
      element.track.mode = 'showing'
      if (loadedSub) removeTrackEl(loadedSub.element)
      loadedSub = nextSub
      loadedSubOffset = offset
      syncSubtitles(v)
      deliverEvent({ kind: 'web.media', key: 'subtitles-ready', body: '' })
    } catch (err) {
      removeTrackEl(element)
      if (err?.name === 'AbortError') return
      activeSubtitleId = prevSubtitleId
      deliverEvent({ kind: 'web.media', key: 'subtitles-error', body: String(err?.message || 'Could not load subtitles.') })
    } finally {
      if (subtitleAbort === ac) subtitleAbort = null
    }
  }

  function startPlaybackSource(v, startSec, paused) {
    const gen = ++playGen
    firstFrameReady = false
    playPending = !paused
    armLoadTimeout()
    const url = converted ? buildTranscodeUrl(startSec) : current.url
    v.src = url
    if (!converted && startSec > 0) {
      try { v.currentTime = startSec } catch {}
    }
    if (!paused) {
      v.play().then(() => {
        if (gen !== playGen || videoEl !== v) return
        playPending = false
        if (firstFrameReady) {
          deliverEvent({ kind: 'web.media', key: 'ready', body: '' })
          emitTime()
        }
      }, err => {
        if (gen !== playGen || videoEl !== v) return
        playPending = false
        if (err?.name === 'NotAllowedError') {
          if (loadTimer) { clearTimeout(loadTimer); loadTimer = 0 }
          deliverEvent({ kind: 'web.media', key: 'blocked', body: '' })
        } else if (err?.name === 'NotSupportedError' && current && (!converted || convertedVideo === 'copy')) {
          // Handled by the <video> error event fallback
        } else if (err?.name !== 'AbortError') {
          deliverEvent({ kind: 'web.media', key: 'error', body: String(err?.message || 'Video playback failed.') })
        }
      })
    }
    if (!awaitingConvertedSeek) syncSubtitles(v)
    else if (loadedSub) loadedSub.element.track.mode = 'hidden'
    if (activeSubtitleId && (!loadedSub || loadedSub.id !== activeSubtitleId)) applySubtitle(activeSubtitleId)
  }

  async function startAdaptive(v, mode, startSec, paused) {
    cleanupAdaptive()
    qualityMode = mode
    if (mode === 'original') {
      adaptiveMode = false
      activeQuality = ''
      const canDirect = canDirectPlay(v, current.session)
      if (canDirect) {
        converted = false
        convertedOffset = 0
      } else {
        converted = true
        convertedOffset = startSec
        pickConversionProfile(v, current.session)
      }
      startPlaybackSource(v, startSec, paused)
      emitInfo()
      return
    }

    const workerMeta = document.querySelector('meta[name="media-worker"]')
    const workerUrl = workerMeta?.getAttribute('content')
    const MS = window.MediaSource || window.ManagedMediaSource
    const canMp4 = v.canPlayType('video/mp4; codecs="avc1.640028, mp4a.40.2"') !== ''
    if (!workerUrl || !canMp4 || !MS || !MS.isTypeSupported('video/mp4; codecs="avc1.4d4028"')) {
      converted = true
      convertedOffset = startSec
      pickConversionProfile(v, current.session)
      startPlaybackSource(v, startSec, paused)
      return
    }

    const audioIdx = activeAudioIndex !== null && activeAudioIndex !== '' ? Number(activeAudioIndex) : 0
    const baseAdaptive = `${current.streamPath}/adaptive/${audioIdx}`
    const qStr = `?grant=${encodeURIComponent(current.grant)}`
    const st = {
      stopped: false,
      mode,
      hasAudio: false,
      renditions: [],
      currentRendition: null,
      lastVideoRenditionId: '',
      audioInitialized: false,
      nextVideoSeg: Math.floor(Math.max(0, startSec) / 4),
      nextAudioSeg: Math.floor(Math.max(0, startSec) / 4),
      totalSegs: Math.max(1, Math.ceil((Number(current.session?.durationSeconds || 40)) / 4)),
      throughputBps: 0,
      lastSampleMs: 0,
      pumping: false,
      pumpTimer: 0,
      abort: new AbortController(),
      worker: null,
      workerReqId: 1,
      workerPending: new Map(),
      ms: null,
      objectUrl: '',
      vSb: null,
      aSb: null,
      videoSegQuality: new Map(),
    }
    adaptiveState = st
    adaptiveMode = true
    converted = true
    convertedOffset = 0
    firstFrameReady = false
    playPending = !paused
    const gen = ++playGen
    armLoadTimeout()

    try {
      const mr = await fetch(`${baseAdaptive}/master.m3u8${qStr}`, { credentials: 'same-origin', signal: st.abort.signal })
      if (!mr.ok || st.stopped) throw new Error('Adaptive playlist unavailable')
      const parsed = parseMasterPlaylist(await mr.text())
      if (st.stopped || !parsed.renditions.length) throw new Error('No adaptive renditions')
      st.hasAudio = parsed.hasAudio
      st.renditions = parsed.renditions

      const pickInitial = () => {
        if (mode !== 'auto') {
          return st.renditions.find(r => r.id === mode) || st.renditions[0]
        }
        return st.renditions[0]
      }
      st.currentRendition = pickInitial()
      activeQuality = st.currentRendition.id
      emitInfo()

      // Boot Blood transport.wasm worker
      const w = new Worker(workerUrl, { type: 'module' })
      st.worker = w
      await new Promise((resolve, reject) => {
        w.onmessage = ev => {
          if (ev.data === 'ready') { resolve(); return }
          const cb = st.workerPending.get(ev.data?.id)
          if (cb) { st.workerPending.delete(ev.data.id); cb(ev.data?.buffer || null) }
        }
        w.onerror = err => reject(err)
      })
      if (st.stopped) return

      const transmux = (buf, spec) => new Promise((resolve, reject) => {
        if (st.stopped) { reject(new Error('aborted')); return }
        const id = st.workerReqId++
        st.workerPending.set(id, out => out ? resolve(out) : reject(new Error('Transmux failed')))
        w.postMessage({ id, buffer: buf, ...spec }, [buf])
      })

      const ms = new MS()
      st.ms = ms
      st.objectUrl = URL.createObjectURL(ms)
      v.src = st.objectUrl
      if (startSec > 0) { try { v.currentTime = startSec } catch {} }
      syncSubtitles(v)
      if (activeSubtitleId && (!loadedSub || loadedSub.id !== activeSubtitleId)) applySubtitle(activeSubtitleId)

      await new Promise(resolve => ms.addEventListener('sourceopen', resolve, { once: true }))
      if (st.stopped) return
      const dur = Number(current.session?.durationSeconds || 0)
      if (dur > 0) { try { ms.duration = dur } catch {} }
      st.vSb = ms.addSourceBuffer('video/mp4; codecs="avc1.4d4028"')
      if (st.hasAudio) st.aSb = ms.addSourceBuffer('audio/mp4; codecs="mp4a.40.2"')

      const chooseRendition = () => {
        if (st.mode !== 'auto') return st.renditions.find(r => r.id === st.mode) || st.renditions[0]
        if (st.throughputBps <= 0) return st.renditions[0]
        const budget = st.throughputBps * 0.80
        let best = st.renditions[0]
        for (const r of st.renditions) {
          if (r.bandwidth <= budget) best = r
        }
        return best
      }

      const fetchAndAppendVideo = async (segIdx, rend) => {
        const resp = await fetch(`${baseAdaptive}/${rend.id}/${segIdx}.ts${qStr}`, { credentials: 'same-origin', signal: st.abort.signal })
        if (!resp.ok || st.stopped) throw new Error(`Segment HTTP ${resp.status}`)
        const t0 = performance.now()
        const buf = await resp.arrayBuffer()
        const now = performance.now()
        const elapsed = Math.max(0.001, (now - t0) / 1000)
        const sampleBps = (buf.byteLength * 8) / elapsed
        st.throughputBps = st.throughputBps <= 0 ? sampleBps : (st.throughputBps * 0.35 + sampleBps * 0.65)
        st.lastSampleMs = now
        if (st.stopped) return
        const needInit = st.lastVideoRenditionId !== rend.id
        const frag = await transmux(buf, {
          index: segIdx,
          duration: 4000,
          width: rend.width,
          height: rend.height,
          audio: false,
          initialize: needInit,
        })
        if (st.stopped) return
        await appendBuf(st.vSb, frag)
        st.lastVideoRenditionId = rend.id
        st.videoSegQuality.set(segIdx, rend.height)
        st.currentRendition = rend
        activeQuality = rend.id
        emitInfo()
      }

      const fetchAndAppendAudio = async (segIdx) => {
        if (!st.aSb) return
        const resp = await fetch(`${baseAdaptive}/audio/${segIdx}.ts${qStr}`, { credentials: 'same-origin', signal: st.abort.signal })
        if (!resp.ok || st.stopped) throw new Error(`Audio segment HTTP ${resp.status}`)
        const buf = await resp.arrayBuffer()
        if (st.stopped) return
        const frag = await transmux(buf, {
          index: segIdx,
          duration: 4000,
          width: 0,
          height: 0,
          audio: true,
          initialize: !st.audioInitialized,
        })
        if (st.stopped) return
        await appendBuf(st.aSb, frag)
        st.audioInitialized = true
      }

      // First video segment ALWAYS completes before any audio prefetch
      await fetchAndAppendVideo(st.nextVideoSeg, st.currentRendition)
      st.nextVideoSeg++
      if (st.stopped) return
      if (st.hasAudio) {
        await fetchAndAppendAudio(st.nextAudioSeg)
        st.nextAudioSeg++
      }
      if (st.stopped) return
      if (!paused) {
        v.play().then(() => {
          if (gen !== playGen || videoEl !== v) return
          playPending = false
          if (firstFrameReady) {
            deliverEvent({ kind: 'web.media', key: 'ready', body: '' })
            emitTime()
          }
        }, err => {
          if (gen !== playGen || videoEl !== v) return
          playPending = false
          if (err?.name === 'NotAllowedError') {
            if (loadTimer) { clearTimeout(loadTimer); loadTimer = 0 }
            deliverEvent({ kind: 'web.media', key: 'blocked', body: '' })
          }
        })
      }

      let seekEpoch = 0
      const pump = async () => {
        if (st.stopped || st.pumping) return
        st.pumping = true
        const epoch = seekEpoch
        try {
          const curTime = v.currentTime || 0
          const curSeg = Math.floor(curTime / 4)
          let targetRend = chooseRendition()
          // Probe one rendition higher if throughput has not been sampled recently while buffered ahead.
          if (st.mode === 'auto' && st.lastSampleMs > 0 && performance.now() - st.lastSampleMs >= 8000) {
            const curIdx = st.renditions.findIndex(r => r.id === st.currentRendition?.id)
            if (curIdx >= 0 && curIdx + 1 < st.renditions.length) {
              const probeRend = st.renditions[curIdx + 1]
              if (probeRend.height > targetRend.height) targetRend = probeRend
            }
          }
          // If auto stepped up, replace buffered future segments past curSeg+1
          if (st.mode === 'auto' && targetRend.height > (st.currentRendition?.height || 0)) {
            const upgradeSeg = Math.min(st.totalSegs - 1, curSeg + 1)
            if (upgradeSeg < st.nextVideoSeg && (st.videoSegQuality.get(upgradeSeg) || 0) < targetRend.height) {
              st.nextVideoSeg = upgradeSeg
            }
          }
          // Keep up to 4 segments (16s) buffered ahead, interleaving audio right behind video so seeks resume immediately
          const wantAhead = Math.min(st.totalSegs, curSeg + 4)
          if (st.nextVideoSeg <= curSeg && st.nextVideoSeg < st.totalSegs) {
            const idx = st.nextVideoSeg
            await fetchAndAppendVideo(idx, targetRend)
            if (epoch === seekEpoch) st.nextVideoSeg = idx + 1
          } else if (st.hasAudio && st.nextAudioSeg < Math.min(st.totalSegs, st.nextVideoSeg)) {
            const idx = st.nextAudioSeg
            await fetchAndAppendAudio(idx)
            if (epoch === seekEpoch) st.nextAudioSeg = idx + 1
          } else if (st.nextVideoSeg < wantAhead) {
            const idx = st.nextVideoSeg
            await fetchAndAppendVideo(idx, targetRend)
            if (epoch === seekEpoch) st.nextVideoSeg = idx + 1
          } else if (st.nextVideoSeg >= st.totalSegs && (!st.hasAudio || st.nextAudioSeg >= st.totalSegs)) {
            if (ms.readyState === 'open') { try { ms.endOfStream() } catch {} }
          }
        } catch {
          // Aborted or transient error
        } finally {
          st.pumping = false
          if (!st.stopped && epoch !== seekEpoch) pump()
        }
      }

      st.seekTo = (sec) => {
        const seg = Math.max(0, Math.min(st.totalSegs - 1, Math.floor(sec / 4)))
        let alreadyBuffered = false
        for (let i = 0; i < v.buffered.length; i++) {
          if (sec >= v.buffered.start(i) && sec + 0.5 < v.buffered.end(i)) { alreadyBuffered = true; break }
        }
        try { v.currentTime = sec } catch {}
        if (!alreadyBuffered) {
          seekEpoch++
          st.nextVideoSeg = seg
          st.nextAudioSeg = seg
          st.lastVideoRenditionId = ''
          st.audioInitialized = false
        }
        pump()
      }

      st.switchMode = (nextMode) => {
        st.mode = nextMode
        qualityMode = nextMode
        const chosen = chooseRendition()
        st.currentRendition = chosen
        activeQuality = chosen.id
        const curSeg = Math.floor((v.currentTime || 0) / 4)
        st.nextVideoSeg = Math.min(st.totalSegs - 1, curSeg + 1)
        emitInfo()
        pump()
      }

      st.pumpTimer = setInterval(pump, 300)
      pump()
    } catch {
      if (st.stopped) return
      cleanupAdaptive()
      converted = true
      convertedOffset = startSec
      pickConversionProfile(v, current.session)
      startPlaybackSource(v, startSec, paused)
    }
  }

  function createVideoElement() {
    clearSubtitleTracks(videoEl)
    if (videoEl) {
      const old = videoEl
      videoEl = null
      old.pause()
      old.removeAttribute('src')
      old.remove()
    }
    const v = document.createElement('video')
    v.playsInline = true
    v.preload = 'auto'
    // Prevent Firefox's floating PiP toggle from intercepting clicks over translucent canvas controls.
    v.disablePictureInPicture = true
    v.addEventListener('pause', () => {
      if (videoEl !== v) return
      isBuffering = false
      emitTime()
    })
    v.addEventListener('playing', () => {
      if (videoEl !== v) return
      firstFrameReady = true
      playPending = false
      awaitingConvertedSeek = false
      isBuffering = false
      if (loadTimer) { clearTimeout(loadTimer); loadTimer = 0 }
      deliverEvent({ kind: 'web.media', key: 'playing', body: '' })
      emitTime()
      emitInfo()
    })
    v.addEventListener('loadeddata', () => {
      if (videoEl !== v) return
      firstFrameReady = true
      awaitingConvertedSeek = false
      if (v.readyState >= 2 && !v.seeking) isBuffering = false
      if (loadTimer) { clearTimeout(loadTimer); loadTimer = 0 }
      syncSubtitles(v)
      if (!playPending) deliverEvent({ kind: 'web.media', key: 'ready', body: '' })
      emitTime()
      emitInfo()
    })
    v.addEventListener('canplay', () => {
      if (videoEl !== v) return
      firstFrameReady = true
      awaitingConvertedSeek = false
      if (v.readyState >= 2 && !v.seeking) isBuffering = false
      if (loadTimer) { clearTimeout(loadTimer); loadTimer = 0 }
      if (!playPending) deliverEvent({ kind: 'web.media', key: 'ready', body: '' })
      emitTime()
    })
    v.addEventListener('waiting', () => {
      if (videoEl !== v || !current) return
      if (!v.paused) isBuffering = true
      const b = v.buffered
      const rawEnd = b && b.length > 0 ? b.end(b.length - 1) : 0
      const rawPos = Number.isFinite(v.currentTime) ? v.currentTime : 0
      const rawDur = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : 0
      const sessionDur = Number(current?.session?.durationSeconds || 0)
      deliverEvent({
        kind: 'web.media',
        key: 'time',
        body: JSON.stringify({
          position: (converted && !adaptiveMode) ? convertedOffset + rawPos : rawPos,
          duration: (converted && !adaptiveMode && sessionDur > 0) ? sessionDur : (rawDur || sessionDur),
          bufferedEnd: (converted && !adaptiveMode) ? convertedOffset + rawEnd : rawEnd,
          buffering: !v.paused,
          paused: v.paused,
        }),
      })
    })
    v.addEventListener('seeking', () => { if (videoEl === v) emitTime() })
    v.addEventListener('seeked', () => {
      if (videoEl !== v) return
      if (v.readyState >= 2 && !v.seeking) isBuffering = false
      lastTimePos = Number.isFinite(v.currentTime) ? v.currentTime : -1
      emitTime()
    })
    v.addEventListener('progress', () => { if (videoEl === v) emitTime() })
    v.addEventListener('timeupdate', () => {
      if (videoEl !== v) return
      const pos = Number.isFinite(v.currentTime) ? v.currentTime : 0
      if (isBuffering && !v.paused && lastTimePos >= 0 && pos > lastTimePos) isBuffering = false
      lastTimePos = pos
      emitTime()
    })
    v.addEventListener('volumechange', () => {
      if (videoEl !== v) return
      if (pendingVol && performance.now() < pendingVolUntil) {
        const curPct = Math.round(v.volume * 100)
        if (curPct !== pendingVol.pct || v.muted !== pendingVol.muted) {
          v.muted = pendingVol.muted
          v.volume = pendingVol.level
          return
        }
        pendingVol = null
      }
      deliverEvent({
        kind: 'web.media',
        key: 'volume',
        body: JSON.stringify({ volume: Math.round(v.volume * 100), muted: v.muted }),
      })
    })
    v.addEventListener('ended', () => {
      if (videoEl !== v) return
      deliverEvent({ kind: 'web.media', key: 'ended', body: '' })
    })
    v.addEventListener('error', () => {
      if (videoEl !== v || adaptiveMode) return
      if (current && (!converted || convertedVideo === 'copy')) {
        const resumePos = converted ? convertedOffset + (v.currentTime || 0) : (v.currentTime || current.startSeconds || 0)
        const wasPaused = firstFrameReady ? v.paused : !!current.paused
        converted = true
        convertedOffset = resumePos
        if (convertedVideo === 'copy') {
          convertedVideo = convertedFormat === 'webm' ? 'vp8' : 'h264'
        } else {
          pickConversionProfile(v, current.session)
          if (convertedVideo === 'copy') convertedVideo = convertedFormat === 'webm' ? 'vp8' : 'h264'
        }
        startPlaybackSource(v, resumePos, wasPaused)
        return
      }
      if (loadTimer) { clearTimeout(loadTimer); loadTimer = 0 }
      deliverEvent({ kind: 'web.media', key: 'error', body: 'Video playback failed.' })
    })
    videoHost.appendChild(v)
    videoEl = v
    return v
  }

  return {
    handleCommand(method, body) {
      if (method === 'prepare') {
        if (!videoEl) createVideoElement()
        return
      }

      if (method === 'start') {
        clearTimers()
        cleanupAdaptive()
        const p = JSON.parse(body || '{}')
        current = p
        activeAudioIndex = null
        activeSubtitleId = p.initialSubtitleId || ''
        prevSubtitleId = activeSubtitleId
        const v = videoEl || createVideoElement()
        isBuffering = false
        lastTimePos = -1
        pendingVol = null
        if (typeof p.muted === 'boolean' || typeof p.volume === 'number') {
          const muted = typeof p.muted === 'boolean' ? p.muted : v.muted
          const level = typeof p.volume === 'number' ? Math.max(0, Math.min(1, p.volume / 100)) : v.volume
          pendingVol = { level, pct: Math.round(level * 100), muted }
          pendingVolUntil = performance.now() + 500
          v.muted = muted
          v.volume = level
          v.volume = level
        }

        const canDirect = canDirectPlay(v, p.session)
        const canCopy = !isAudioOnlyMedia(p.session) && canCopyVideoInBrowser(v, p.session)
        directPlayable = canDirect || canCopy || isAudioOnlyMedia(p.session)
        const wantQ = p.quality || 'original'
        const hasAdaptive = !!p.session?.adaptive && !isAudioOnlyMedia(p.session)
        const startSec = Number(p.startSeconds || 0)

        if (hasAdaptive && (!directPlayable || wantQ !== 'original')) {
          const targetMode = !directPlayable && wantQ === 'original' ? 'auto' : wantQ
          startAdaptive(v, targetMode, startSec, !!p.paused)
        } else if (canDirect) {
          qualityMode = 'original'
          activeQuality = ''
          converted = false
          convertedOffset = 0
          startPlaybackSource(v, startSec, !!p.paused)
        } else {
          qualityMode = 'original'
          activeQuality = ''
          converted = true
          convertedOffset = startSec
          pickConversionProfile(v, p.session)
          startPlaybackSource(v, startSec, !!p.paused)
        }
        emitInfo()
        infoTimer = setInterval(() => {
          emitInfo()
          deliverEvent({ kind: 'clock', key: String(-new Date().getTimezoneOffset() * 60), value: String(Date.now()) })
        }, 1000)
        deliverEvent({ kind: 'clock', key: String(-new Date().getTimezoneOffset() * 60), value: String(Date.now()) })
        return
      }

      if (method === 'stop') {
        teardownVideo()
        converted = false
        adaptiveMode = false
        convertedOffset = 0
        activeSubtitleId = ''
        return
      }

      if (!videoEl) return

      if (method === 'pause') {
        if (body === 'true') {
          playPending = false
          videoEl.pause()
        } else {
          const v = videoEl
          const gen = ++playGen
          playPending = true
          v.play().then(() => {
            if (gen !== playGen || videoEl !== v) return
            playPending = false
            if (firstFrameReady) {
              deliverEvent({ kind: 'web.media', key: 'ready', body: '' })
              emitTime()
            }
          }, err => {
            if (gen !== playGen || videoEl !== v) return
            playPending = false
            if (err?.name === 'NotAllowedError') {
              if (loadTimer) { clearTimeout(loadTimer); loadTimer = 0 }
              deliverEvent({ kind: 'web.media', key: 'blocked', body: '' })
            }
          })
        }
      } else if (method === 'seek') {
        const target = Math.max(0, Number(body) || 0)
        if (adaptiveMode && adaptiveState) {
          adaptiveState.seekTo(target)
          emitTime()
        } else if (converted && current) {
          const seq = ++seekSeq
          const wasPaused = videoEl.paused
          convertedOffset = target
          awaitingConvertedSeek = true
          deliverEvent({
            kind: 'web.media',
            key: 'time',
            body: JSON.stringify({
              position: target,
              duration: Number(current?.session?.durationSeconds || videoEl.duration || 0),
              bufferedEnd: target,
              buffering: true,
              paused: wasPaused,
            }),
          })
          if (seq === seekSeq) startPlaybackSource(videoEl, target, wasPaused)
        } else {
          videoEl.currentTime = target
          emitTime()
        }
      } else if (method === 'volume') {
        const p = JSON.parse(body || '{}')
        const level = Math.max(0, Math.min(1, (p.volume ?? 100) / 100))
        const muted = !!p.muted
        // WebKit/GStreamer can restore the previous volume during volumechange; re-assert our target.
        pendingVol = { level, pct: Math.round(level * 100), muted }
        pendingVolUntil = performance.now() + 500
        videoEl.muted = muted
        videoEl.volume = level
        videoEl.volume = level
      } else if (method === 'frameStep') {
        const delta = Number(body) || 1
        videoEl.currentTime = Math.max(0, (videoEl.currentTime || 0) + delta / 24)
        emitTime()
      } else if (method === 'subtitle') {
        applySubtitle(body)
      } else if (method === 'audio') {
        const aStreams = getSessionStreams(current?.session).filter(x => x.kind === 'audio')
        const aIdx = aStreams.findIndex(x => x.id === body)
        activeAudioIndex = aIdx >= 0 ? aIdx : 0
        if (current) {
          const pos = (converted && !adaptiveMode) ? convertedOffset + (videoEl.currentTime || 0) : (videoEl.currentTime || 0)
          const wasPaused = videoEl.paused
          if (!converted && !adaptiveMode && videoEl.audioTracks?.length === aStreams.length) {
            for (let i = 0; i < aStreams.length; i++) videoEl.audioTracks[i].enabled = i === activeAudioIndex
            emitInfo()
          } else if (adaptiveMode) {
            startAdaptive(videoEl, qualityMode, pos, wasPaused)
          } else {
            converted = true
            convertedOffset = pos
            pickConversionProfile(videoEl, current.session)
            startPlaybackSource(videoEl, pos, wasPaused)
          }
        }
      } else if (method === 'quality') {
        if (!current) return
        const pos = (converted && !adaptiveMode) ? convertedOffset + (videoEl.currentTime || 0) : (videoEl.currentTime || 0)
        const wasPaused = videoEl.paused
        if (adaptiveMode && adaptiveState && body !== 'original') {
          adaptiveState.switchMode(body)
        } else {
          startAdaptive(videoEl, body, pos, wasPaused)
        }
      }
    },
    isPlaying() {
      return videoEl !== null
    },
  }
}
