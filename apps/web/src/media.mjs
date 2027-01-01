// Browser media playback controller for Lumen Web:
// Direct-play canPlayType probing, automatic server transcode fallback (MP4/WebM,
// video=copy -> h264/vp8, audio formats, seek offsets), MSE adaptive streaming via
// the Blood transport.wasm worker, WebVTT subtitles with caching & offset shifting,
// audio track switching, frame stepping, 20s load timeout, and live telemetry.

function getSessionStreams(session) {
  if (Array.isArray(session?.streams)) return session.streams
  if (Array.isArray(session?.media?.streams)) return session.media.streams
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

function canDirectPlay(v, { session, audioStreams }, index) {
  const media = session?.media
  if (!media) return true
  const mime = media.mimeType
  if (!mime) return true
  if (v.canPlayType(mime) === '') return false
  const streams = getSessionStreams(session)
  const video = media.video || streams.find(s => s.kind === 'video' && !s.attachedPic && !s.isAttachedPicture)
  const audio = audioStreams[index]
  // Without AudioTrackList a browser can only play the file's default audio directly.
  if (!v.audioTracks && audio !== (audioStreams.find(s => s.isDefault) || audioStreams[0])) return false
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

function conversionLabel(video, audio) {
  const codec = { h264: 'H.264', vp8: 'VP8', aac: 'AAC', opus: 'Opus', copy: 'original audio' }
  if (video === 'copy' && audio === 'copy') return 'Repackaging'
  if (video === 'copy' || video === 'none') return `Converting audio to ${codec[audio]}`
  return `Converting to ${codec[video]} and ${codec[audio]}`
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
  let activeAudioIndex = -1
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
  let waitingAt = null
  let awaitingConvertedSeek = false
  let resume = null
  let pendingVol = null
  let pendingVolUntil = 0

  let screenLock = null
  let requestingScreen = false
  let screenWanted = false

  async function keepScreenOn(playing) {
    screenWanted = playing && !document.hidden
    if (!screenWanted) {
      const held = screenLock
      screenLock = null
      if (held) held.release().catch(() => {})
      return
    }
    if (!navigator.wakeLock || requestingScreen || (screenLock && !screenLock.released)) return
    requestingScreen = true
    try {
      const lock = await navigator.wakeLock.request('screen')
      // Permission may arrive after pause, navigation or a switch to another tab.
      if (screenWanted) screenLock = lock
      else lock.release().catch(() => {})
    } catch {
      // The browser can decline a request under battery or permission constraints.
    } finally {
      requestingScreen = false
    }
  }

  function syncScreen() {
    const v = videoEl
    keepScreenOn(!!current && !!v && !v.paused && !v.ended && !v.error)
  }

  document.addEventListener('visibilitychange', syncScreen)
  window.addEventListener('pagehide', () => keepScreenOn(false))
  window.addEventListener('pageshow', syncScreen)

  // MSE Adaptive state
  let adaptiveState = null

  function clearTimers() {
    if (loadTimer) { clearTimeout(loadTimer); loadTimer = 0 }
    if (infoTimer) { clearInterval(infoTimer); infoTimer = 0 }
  }

  function teardownVideo() {
    keepScreenOn(false)
    clearTimers()
    cleanupAdaptive()
    clearSubtitleTracks(videoEl)
    playGen++
    playPending = false
    firstFrameReady = false
    awaitingConvertedSeek = false
    waitingAt = null
    pendingVol = null
    current = null
    resume = null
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

  function syncTrackModes(v) {
    if (v !== videoEl) return
    const selected = loadedSub?.element.track
    for (const track of Array.from(v.textTracks)) {
      if (track === selected) {
        if (track.mode !== 'showing') track.mode = 'showing'
      } else if (track.mode === 'showing' && (track.kind === 'subtitles' || track.kind === 'captions')) {
        track.mode = 'disabled'
      }
    }
  }

  function syncSubtitles(v) {
    if (!v || v !== videoEl) return
    const offset = (converted && !adaptiveMode) ? convertedOffset : 0
    if (loadedSub && loadedSubOffset !== offset) retimeLoadedSub(loadedSub, offset)
    syncTrackModes(v)
    if (loadedSub) refreshPausedCue(v)
    loadedSubOffset = offset
  }

  function emitInfo() {
    if (!videoEl || !current) return
    const q = typeof videoEl.getVideoPlaybackQuality === 'function' ? videoEl.getVideoPlaybackQuality() : null
    const dropped = q ? String(q.droppedVideoFrames ?? 0) : '0'
    const vRes = videoEl.videoWidth > 0 && videoEl.videoHeight > 0 ? `${videoEl.videoWidth}×${videoEl.videoHeight}` : ''
    const pDim = `${Math.round(videoEl.clientWidth || 0)}×${Math.round(videoEl.clientHeight || 0)}`
    const audioCount = current.audioStreams.length
    const audioSwitchable = audioCount > 0 && (converted || adaptiveMode || videoEl.audioTracks?.length === audioCount)
    const vid = current.session?.media?.video
    const protoRaw = location.protocol.replace(':', '')
    const st = adaptiveState
    const rends = st ? [...st.renditions].reverse().map(r => ({
      id: r.id,
      kbps: Math.round((r.bandwidth || 0) / 1000),
    })) : []
    const playMethod = adaptiveMode
      ? `Converting (${activeQuality || st?.currentRendition?.id || 'Auto'})`
      : converted ? conversionLabel(convertedVideo, convertedAudio) : 'Direct play'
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
        droppedFrames: dropped,
        corruptedFrames: q?.corruptedVideoFrames != null ? String(q.corruptedVideoFrames) : '',
        measuredKbps: st && st.throughputBps > 0 ? Math.round(st.throughputBps / 1000) : 0,
        activeQuality: activeQuality || '',
        qualityMode,
        directPlayable,
        renditions: rends,
        converted: converted || adaptiveMode,
      }),
    })
  }

  function emitTime(event) {
    if (!videoEl || !current || resume) return
    if (event && event.target !== videoEl) return
    if (converted && !adaptiveMode && awaitingConvertedSeek) return
    deliverEvent({ kind: 'clock', key: String(-new Date().getTimezoneOffset() * 60), value: String(Date.now()) })
    const b = videoEl.buffered
    const rawPos = Number.isFinite(videoEl.currentTime) ? videoEl.currentTime : 0
    const offset = converted && !adaptiveMode ? convertedOffset : 0
    const bufferedRanges = []
    for (let i = 0; i < b.length; i++) {
      bufferedRanges.push({ start: offset + b.start(i), end: offset + b.end(i) })
    }
    const rawDur = Number.isFinite(videoEl.duration) && videoEl.duration > 0 ? videoEl.duration : 0
    const sessionDur = Number(current?.session?.durationSeconds || 0)
    const duration = (converted && !adaptiveMode && sessionDur > 0) ? sessionDur : (rawDur || sessionDur)
    const position = offset + rawPos
    if (videoEl.paused) waitingAt = null
    else if (event?.type === 'waiting') waitingAt = rawPos
    if (waitingAt !== null) {
      // WebKit can advance after a seek without ever leaving HAVE_CURRENT_DATA.
      if (event?.type === 'seeking') waitingAt = rawPos
      if (!videoEl.seeking && rawPos > waitingAt) waitingAt = null
      if (event?.type === 'seeked' && !videoEl.seeking && videoEl.readyState >= videoEl.HAVE_CURRENT_DATA) {
        const complete = rawDur > 0 && bufferedRanges.some(r => r.start <= position && r.end >= offset + rawDur - 0.5)
        if (complete || videoEl.readyState >= videoEl.HAVE_FUTURE_DATA) waitingAt = null
      }
    }
    deliverEvent({
      kind: 'web.media',
      key: 'time',
      body: JSON.stringify({
        position,
        duration,
        bufferedRanges,
        buffering: waitingAt !== null || (!firstFrameReady && videoEl.readyState < videoEl.HAVE_FUTURE_DATA && !videoEl.paused),
        paused: videoEl.paused,
        seeking: videoEl.seeking,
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
    if (activeAudioIndex >= 0) params.set('audioIndex', String(activeAudioIndex))
    if (startSec > 0.5) {
      params.set('start', startSec.toFixed(3))
    }
    return `${base}?${params.toString()}`
  }

  function enableAudioTrack(v) {
    if (activeAudioIndex < 0 || v.audioTracks?.length !== current.audioStreams.length) return
    for (let i = 0; i < v.audioTracks.length; i++) v.audioTracks[i].enabled = i === activeAudioIndex
  }

  function pickConversionProfile(v, session, switchingAudio = false) {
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
      const audio = current.audioStreams[activeAudioIndex]
      const copy = !switchingAudio && audio?.codec === 'aac' && v.canPlayType(audioCodecProbe('aac')) !== ''
      convertedAudio = copy ? 'copy' : 'aac'
    } else {
      convertedFormat = 'webm'
      convertedVideo = 'vp8'
      convertedAudio = 'opus'
    }
  }

  function beginLoad() {
    playGen++
    playPending = false
    waitingAt = null
    firstFrameReady = false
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

  function canRetryWithConversion() {
    return current && (!converted || convertedVideo === 'copy' || convertedAudio === 'copy')
  }

  function requestPlay(v, gen, reportFailure = false) {
    if (gen !== playGen || videoEl !== v) return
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
      } else if (reportFailure && err?.name !== 'AbortError') {
        // The media error event handles fallback from direct play or stream copy.
        if (err?.name === 'NotSupportedError' && canRetryWithConversion()) return
        deliverEvent({ kind: 'web.media', key: 'error', body: String(err?.message || 'Video playback failed.') })
      }
    })
  }

  function setVolume(v, { volume, muted }) {
    const level = typeof volume === 'number' ? Math.max(0, Math.min(1, volume / 100)) : v.volume
    // WebKit can report the previous volume while GStreamer applies the new one.
    pendingVol = { level, pct: Math.round(level * 100), muted: muted ?? v.muted }
    pendingVolUntil = performance.now() + 500
    v.muted = pendingVol.muted
    v.volume = level
  }

  function finishResume(v) {
    if (!resume || v !== videoEl || v.seeking || (adaptiveMode && !adaptiveState?.seekTo)) return
    const { paused } = resume
    resume = null
    if (!paused) requestPlay(v, playGen, true)
  }

  function startPlaybackSource(v, startSec, paused) {
    beginLoad()
    // WebKit can lose a seek before metadata or stall if play races the initial seek.
    resume = !converted && startSec > 0 ? { position: startSec, paused } : null
    v.src = converted ? buildTranscodeUrl(startSec) : current.url
    if (!resume && !paused) requestPlay(v, playGen, true)
    if (!awaitingConvertedSeek) syncSubtitles(v)
    else if (loadedSub) loadedSub.element.track.mode = 'hidden'
    if (activeSubtitleId && (!loadedSub || loadedSub.id !== activeSubtitleId)) applySubtitle(activeSubtitleId)
  }

  async function startAdaptive(v, mode, startSec, paused) {
    cleanupAdaptive()
    resume = null
    qualityMode = mode
    if (mode === 'original') {
      adaptiveMode = false
      activeQuality = ''
      const canDirect = canDirectPlay(v, current, activeAudioIndex)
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

    const audioIdx = Math.max(0, activeAudioIndex)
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
      nextVideoSeg: 0,
      nextAudioSeg: 0,
      totalSegs: Math.max(1, Math.ceil((Number(current.session?.durationSeconds || 40)) / 4)),
      throughputBps: 0,
      fastBps: 0,
      slowBps: 0,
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
    const opening = { position: startSec, paused }
    resume = opening
    v.pause()
    beginLoad()

    try {
      const mr = await fetch(`${baseAdaptive}/master.m3u8${qStr}`, { credentials: 'same-origin', signal: st.abort.signal })
      if (!mr.ok || st.stopped) throw new Error('Adaptive playlist unavailable')
      const parsed = parseMasterPlaylist(await mr.text())
      if (st.stopped || !parsed.renditions.length) throw new Error('No adaptive renditions')
      st.hasAudio = parsed.hasAudio
      st.renditions = parsed.renditions

      st.currentRendition = st.renditions.find(r => r.id === st.mode) || st.renditions[0]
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
        const loading = st.currentRendition || st.renditions[0]
        let best = st.renditions[0]
        for (const r of st.renditions) {
          const upgrade = r.height > loading.height
          // A fast transfer says nothing about encode time. Resume an unbuffered seek before upgrading.
          if (upgrade && !st.lastVideoRenditionId) break
          const headroom = upgrade ? 0.7 : 0.9
          if (r.bandwidth <= st.throughputBps * headroom) best = r
        }
        return best
      }

      const fetchAndAppendVideo = async (segIdx, rend) => {
        const { signal } = st.abort
        const resp = await fetch(`${baseAdaptive}/${rend.id}/${segIdx}.ts${qStr}`, { credentials: 'same-origin', signal })
        if (!resp.ok || signal.aborted) throw new Error(`Segment HTTP ${resp.status}`)
        // The server can spend seconds encoding before the first byte. Only measure the transfer.
        const t0 = performance.now()
        const buf = await resp.arrayBuffer()
        if (signal.aborted) return
        if (buf.byteLength >= 16000) {
          const sample = buf.byteLength * 8000 / Math.max(1, performance.now() - t0)
          const blend = (previous, halfLife) => {
            const weight = 0.5 ** (4 / halfLife)
            return previous ? previous * weight + sample * (1 - weight) : sample
          }
          st.fastBps = blend(st.fastBps, 6)
          st.slowBps = blend(st.slowBps, 20)
          st.throughputBps = Math.min(st.fastBps, st.slowBps)
        }
        const needInit = st.lastVideoRenditionId !== rend.id
        const frag = await transmux(buf, {
          index: segIdx,
          duration: 4000,
          width: rend.width,
          height: rend.height,
          audio: false,
          initialize: needInit,
        })
        if (signal.aborted) return
        await appendBuf(st.vSb, frag)
        if (signal.aborted) return
        st.lastVideoRenditionId = rend.id
        st.videoSegQuality.set(segIdx, rend.height)
        st.currentRendition = rend
        activeQuality = rend.id
        emitInfo()
      }

      const fetchAndAppendAudio = async (segIdx) => {
        if (!st.aSb) return
        const { signal } = st.abort
        const resp = await fetch(`${baseAdaptive}/audio/${segIdx}.ts${qStr}`, { credentials: 'same-origin', signal })
        if (!resp.ok || signal.aborted) throw new Error(`Audio segment HTTP ${resp.status}`)
        const buf = await resp.arrayBuffer()
        if (signal.aborted) return
        const frag = await transmux(buf, {
          index: segIdx,
          duration: 4000,
          width: 0,
          height: 0,
          audio: true,
          initialize: !st.audioInitialized,
        })
        if (signal.aborted) return
        await appendBuf(st.aSb, frag)
        if (!signal.aborted) st.audioInitialized = true
      }

      // Honor seeks made while the playlist and worker were loading. Prime video before audio.
      const segmentAt = sec => Math.max(0, Math.min(st.totalSegs - 1, Math.floor(sec / 4)))
      const first = segmentAt(opening.position)
      st.nextVideoSeg = st.nextAudioSeg = first
      await fetchAndAppendVideo(first, chooseRendition())
      st.nextVideoSeg++
      if (st.stopped) return
      if (st.hasAudio) {
        await fetchAndAppendAudio(st.nextAudioSeg)
        st.nextAudioSeg++
      }
      if (st.stopped) return
      const pump = async () => {
        if (st.stopped || st.pumping) return
        st.pumping = true
        const { signal } = st.abort
        try {
          // Finish the buffered video's audio before spending a request on a quality upgrade.
          if (st.hasAudio && st.nextAudioSeg < st.nextVideoSeg) {
            const idx = st.nextAudioSeg
            await fetchAndAppendAudio(idx)
            if (!signal.aborted) st.nextAudioSeg = idx + 1
            return
          }
          const curTime = v.currentTime || 0
          const curSeg = Math.floor(curTime / 4)
          const targetRend = chooseRendition()
          // Keep at least two full segments ahead of the playhead intact during an Auto upgrade.
          if (st.mode === 'auto' && targetRend.height > (st.currentRendition?.height || 0)) {
            const upgradeSeg = Math.ceil(curTime / 4) + 2
            if (upgradeSeg < st.nextVideoSeg && (st.videoSegQuality.get(upgradeSeg) || 0) < targetRend.height) {
              st.nextVideoSeg = upgradeSeg
            }
          }
          const wantAhead = Math.min(st.totalSegs, curSeg + 4)
          if (st.nextVideoSeg < wantAhead) {
            const idx = st.nextVideoSeg
            await fetchAndAppendVideo(idx, targetRend)
            if (!signal.aborted) st.nextVideoSeg = idx + 1
          } else if (st.nextVideoSeg >= st.totalSegs && (!st.hasAudio || st.nextAudioSeg >= st.totalSegs)) {
            if (ms.readyState === 'open') { try { ms.endOfStream() } catch {} }
          }
        } catch {
          // Aborted or transient error
        } finally {
          st.pumping = false
          if (!st.stopped && signal.aborted) pump()
        }
      }

      st.seekTo = (sec) => {
        const seg = segmentAt(sec)
        let alreadyBuffered = false
        for (let i = 0; i < v.buffered.length; i++) {
          if (sec >= v.buffered.start(i) && sec + 0.5 < v.buffered.end(i)) { alreadyBuffered = true; break }
        }
        try { v.currentTime = sec } catch {}
        if (!alreadyBuffered) {
          st.abort.abort()
          st.abort = new AbortController()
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
      if (segmentAt(opening.position) !== first) st.seekTo(opening.position)
      else if (opening.position > 0) v.currentTime = opening.position
      finishResume(v)
      emitTime()
      pump()
    } catch {
      if (st.stopped) return
      cleanupAdaptive()
      converted = true
      convertedOffset = opening.position
      pickConversionProfile(v, current.session)
      startPlaybackSource(v, opening.position, opening.paused)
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
    for (const name of ['play', 'pause', 'ended', 'emptied', 'error']) {
      v.addEventListener(name, () => { if (v === videoEl) syncScreen() })
    }
    v.setAttribute('referrerpolicy', 'no-referrer')
    // The browser's floating video toggle can intercept clicks on our settings panel.
    v.disablePictureInPicture = true
    // In-band captions can arrive after loadeddata and reset the viewer's selection.
    v.textTracks.addEventListener('change', () => {
      if (!awaitingConvertedSeek) syncTrackModes(v)
    })
    v.addEventListener('loadedmetadata', () => {
      if (!current || v !== videoEl || adaptiveMode) return
      if (!converted) enableAudioTrack(v)
      if (!resume) return
      v.currentTime = resume.position
      finishResume(v)
    })
    function ready(event) {
      if (v !== videoEl) return
      // WebKit can restore the old stream's gain before the new decoder is ready.
      if (!firstFrameReady && pendingVol) {
        v.muted = pendingVol.muted
        v.volume = pendingVol.level
      }
      firstFrameReady = true
      awaitingConvertedSeek = false
      waitingAt = null
      if (loadTimer) { clearTimeout(loadTimer); loadTimer = 0 }
      if (event.type === 'loadeddata') syncSubtitles(v)
      if (event.type === 'playing') {
        playPending = false
        deliverEvent({ kind: 'web.media', key: 'playing', body: '' })
      } else if (!playPending) {
        deliverEvent({ kind: 'web.media', key: 'ready', body: '' })
      }
      emitTime()
      if (event.type !== 'canplay') emitInfo()
    }
    for (const name of ['playing', 'loadeddata', 'canplay']) v.addEventListener(name, ready)
    for (const name of ['pause', 'waiting', 'seeking', 'progress', 'timeupdate']) v.addEventListener(name, emitTime)
    v.addEventListener('seeked', event => {
      finishResume(v)
      emitTime(event)
    })
    v.addEventListener('volumechange', () => {
      if (videoEl !== v) return
      if (pendingVol) {
        if (!firstFrameReady) return
        const curPct = Math.round(v.volume * 100)
        if (performance.now() < pendingVolUntil && (curPct !== pendingVol.pct || v.muted !== pendingVol.muted)) {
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
      if (v !== videoEl || adaptiveMode) return
      if (canRetryWithConversion()) {
        const resumePos = converted ? convertedOffset + (v.currentTime || 0) : (resume?.position ?? (v.currentTime || current.startSeconds || 0))
        const wasPaused = resume?.paused ?? (firstFrameReady ? v.paused : !!current.paused)
        converted = true
        convertedOffset = resumePos
        pickConversionProfile(v, current.session)
        if (convertedVideo === 'copy') convertedVideo = 'h264'
        if (convertedAudio === 'copy') convertedAudio = 'aac'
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
        keepScreenOn(false)
        clearTimers()
        cleanupAdaptive()
        const p = JSON.parse(body || '{}')
        current = p
        p.audioStreams = getSessionStreams(p.session).filter(s => s.kind === 'audio').sort((a, b) => a.ordinal - b.ordinal)
        activeAudioIndex = p.audioStreams.findIndex(s => s.id === p.initialAudioId)
        if (activeAudioIndex < 0 && p.audioStreams.length) {
          activeAudioIndex = Math.max(0, p.audioStreams.findIndex(s => s.isDefault))
        }
        activeSubtitleId = p.initialSubtitleId || ''
        prevSubtitleId = activeSubtitleId
        const v = videoEl || createVideoElement()
        if (v.playbackRate !== 1) v.playbackRate = 1
        pendingVol = null
        if (typeof p.muted === 'boolean' || typeof p.volume === 'number') setVolume(v, p)

        const canDirect = canDirectPlay(v, p, activeAudioIndex)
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

      if (method === 'speed') {
        const { session, speed } = JSON.parse(body)
        if (!session || session !== current?.sessionId || !Number.isFinite(speed) || speed < 0.99 || speed > 1.01) return
        const v = videoEl
        const playback = current
        playback.watchSpeed = speed
        // Let this UI frame finish before the browser refills its audio queue.
        queueMicrotask(() => {
          if (v !== videoEl || playback !== current || playback.watchSpeed !== speed || v.playbackRate === speed) return
          if (!v.preservesPitch) v.preservesPitch = true
          v.playbackRate = speed
        })
      } else if (method === 'pause') {
        if (resume) {
          resume.paused = body === 'true'
          return
        }
        const gen = ++playGen
        if (body === 'true') {
          playPending = false
          videoEl.pause()
        } else {
          requestPlay(videoEl, gen)
        }
      } else if (method === 'seek') {
        const target = Math.max(0, Number(body) || 0)
        if (resume) resume.position = target
        if (adaptiveMode && adaptiveState) {
          adaptiveState.seekTo?.(target)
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
              bufferedRanges: [],
              buffering: true,
              paused: wasPaused,
            }),
          })
          if (seq === seekSeq) startPlaybackSource(videoEl, target, wasPaused)
        } else {
          if (!resume || videoEl.readyState > 0) videoEl.currentTime = target
          emitTime()
        }
      } else if (method === 'volume') {
        setVolume(videoEl, JSON.parse(body || '{}'))
      } else if (method === 'frameStep') {
        const delta = Number(body) || 1
        videoEl.currentTime = Math.max(0, (videoEl.currentTime || 0) + delta / 24)
        emitTime()
      } else if (method === 'subtitle') {
        applySubtitle(body)
      } else if (method === 'audio') {
        if (!current) return
        const index = current.audioStreams.findIndex(s => s.id === body)
        if (index < 0 || index === activeAudioIndex) return
        activeAudioIndex = index
        const pos = resume?.position ?? (convertedOffset + (videoEl.currentTime || 0))
        const wasPaused = resume?.paused ?? videoEl.paused
        if (adaptiveMode) {
          startAdaptive(videoEl, qualityMode, pos, wasPaused)
        } else if (!converted && canDirectPlay(videoEl, current, index)) {
          enableAudioTrack(videoEl)
          emitInfo()
        } else {
          converted = true
          convertedOffset = pos
          pickConversionProfile(videoEl, current.session, true)
          startPlaybackSource(videoEl, pos, wasPaused)
        }
      } else if (method === 'quality') {
        if (!current) return
        const pos = resume?.position ?? (convertedOffset + (videoEl.currentTime || 0))
        const wasPaused = resume?.paused ?? videoEl.paused
        if (adaptiveMode && adaptiveState && body !== 'original') {
          if (adaptiveState.switchMode) adaptiveState.switchMode(body)
          else qualityMode = adaptiveState.mode = body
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
