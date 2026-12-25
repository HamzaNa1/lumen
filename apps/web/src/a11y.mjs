// Semantic Accessibility Mirror for Lumen Web.
// Projects the exact ARIA landmarks, headings, links, buttons, dialogs, cards,
// tables, sliders, comboboxes, tabs, and live regions into the visually-transparent
// #access / #access-overlay DOM layers while Blood `ui` renders 100% of the visuals.

function fmtClock(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const r = s % 60
  const pad = n => (n < 10 ? `0${n}` : `${n}`)
  return h > 0 ? `${h}:${pad(m)}:${pad(r)}` : `${m}:${pad(r)}`
}

function fmtEndsAt(remSec) {
  const d = new Date(Date.now() + Math.max(0, remSec) * 1000)
  const h = d.getHours()
  const m = d.getMinutes()
  return `Ends at ${h}:${m < 10 ? '0' + m : m}`
}

function fmtBufferedAhead(pos, dur, bufEnd) {
  if (dur > 0 && bufEnd >= dur - 0.5) return 'To the end'
  const ahead = Math.max(0, bufEnd - pos)
  return `${ahead.toFixed(1)} s`
}

function fmtRemaining(item) {
  const dur = Number(item?.durationSeconds || (Number(item?.durationMs || 0) / 1000) || 0)
  const pos = Number(item?.resumePositionSeconds ?? item?.watchState?.positionSeconds ?? 0)
  if (dur <= 0 || pos <= 0) return ''
  const rem = Math.max(0, dur - pos)
  if (rem < 60) return 'Under 1m left'
  const mins = Math.round(rem / 60)
  if (mins >= 60) return `${Math.floor(mins / 60)}h ${mins % 60}m left`
  return `${mins}m left`
}

function fmtRootReason(reason) {
  if (reason === 'EMPTY') return 'Folder appears empty'
  if (!reason || reason === 'UNAVAILABLE') return 'Unavailable'
  return reason
}

function isItemWatched(item) {
  if (item?.watchState && typeof item.watchState.completed === 'boolean') return item.watchState.completed
  return !!item?.completed
}

function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag)
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue
    if (k === 'text') node.textContent = String(v)
    else if (k === 'className') node.className = v
    else if (k === 'onClick') node.addEventListener('click', v)
    else if (k === 'onInput') node.addEventListener('input', v)
    else if (k === 'onChange') node.addEventListener('change', v)
    else if (k === 'onKeyDown') node.addEventListener('keydown', v)
    else if (k === 'onSubmit') node.addEventListener('submit', v)
    else if (v === true) node.setAttribute(k, '')
    else node.setAttribute(k, String(v))
  }
  for (const ch of children) {
    if (ch) node.appendChild(typeof ch === 'string' ? document.createTextNode(ch) : ch)
  }
  return node
}

function link(label, path, dispatch, extra = {}) {
  return el('a', {
    href: `/web${path}`,
    text: label,
    ...extra,
    onClick: ev => {
      ev.preventDefault()
      dispatch({ kind: 'nav', path })
    },
  })
}

function btn(label, onClick, extra = {}) {
  return el('button', {
    type: 'button',
    text: label,
    ...extra,
    onClick,
  })
}

function itemRoute(item) {
  const id = item?.id || ''
  switch (item?.kind) {
    case 'show': return `/show/${id}`
    case 'season': return `/season/${id}`
    case 'episode': return `/episode/${id}`
    default: return `/item/${id}`
  }
}

const LANG_OPTIONS = [
  ['', 'Off'],
  ['en', 'English'],
  ['es', 'Spanish'],
  ['fr', 'French'],
  ['de', 'German'],
  ['ja', 'Japanese'],
  ['ko', 'Korean'],
  ['ar', 'Arabic'],
]

const ENCODER_OPTIONS = [
  ['cpu', 'CPU'],
  ['nvenc', 'NVIDIA NVENC'],
  ['qsv', 'Intel Quick Sync'],
  ['amf', 'AMD AMF'],
  ['videotoolbox', 'Apple VideoToolbox'],
  ['vaapi', 'VAAPI'],
]

function makeSelect(label, options, currentVal, isOpen, choiceId, dispatch, disabled = false, focusAfter = null) {
  const cur = options.find(([v]) => v === currentVal) || options[0]
  const curText = cur ? cur[1] : ''
  const wrap = el('div', { className: 'a11y-select' })
  const trigger = btn(curText, () => dispatch({ kind: 'menu', name: 'choice', id: choiceId }), {
    role: 'combobox',
    'aria-label': label,
    'aria-expanded': String(!!isOpen),
    disabled,
    'data-a11y-key': `sel:${choiceId}`,
    onKeyDown: ev => {
      if (ev.key === 'Enter' || ev.key === ' ' || ev.key === 'ArrowDown') {
        ev.preventDefault()
        if (!isOpen) {
          if (focusAfter) focusAfter(`opt:${choiceId}:${cur ? cur[0] : options[0]?.[0] || ''}`)
          dispatch({ kind: 'menu', name: 'choice', id: choiceId })
        }
      }
    },
  })
  wrap.appendChild(trigger)
  if (isOpen) {
    const lb = el('div', { role: 'listbox', 'aria-label': label })
    options.forEach(([val, lbl], idx) => {
      const opt = btn(lbl, () => {
        if (focusAfter) focusAfter(`sel:${choiceId}`)
        dispatch({ kind: 'choice', name: choiceId, value: val })
      }, {
        role: 'option',
        'aria-selected': String(val === currentVal),
        'data-a11y-key': `opt:${choiceId}:${val}`,
        onKeyDown: ev => {
          const all = Array.from(lb.querySelectorAll('[role="option"]'))
          let nextIdx = -1
          if (ev.key === 'ArrowDown') nextIdx = Math.min(all.length - 1, idx + 1)
          else if (ev.key === 'ArrowUp') nextIdx = Math.max(0, idx - 1)
          else if (ev.key === 'Home') nextIdx = 0
          else if (ev.key === 'End') nextIdx = all.length - 1
          else if (ev.key === 'Escape') {
            ev.preventDefault()
            ev.stopPropagation()
            if (focusAfter) focusAfter(`sel:${choiceId}`)
            dispatch({ kind: 'closeMenu' })
            return
          } else if (ev.key === 'Enter' || ev.key === ' ') {
            ev.preventDefault()
            ev.stopPropagation()
            if (focusAfter) focusAfter(`sel:${choiceId}`)
            dispatch({ kind: 'choice', name: choiceId, value: val })
            return
          }
          if (nextIdx >= 0 && all[nextIdx]) {
            ev.preventDefault()
            ev.stopPropagation()
            all[nextIdx].focus()
          }
        },
      })
      lb.appendChild(opt)
    })
    wrap.appendChild(lb)
  }
  return wrap
}

function renderMediaCard(item, dispatch, opts = {}) {
  const id = item?.id || ''
  const title = item?.title || ''
  const kind = item?.kind || ''
  const watched = isItemWatched(item)
  const children = [
    el('button', {
      type: 'button',
      className: 'media-card-open',
      'aria-label': title,
      onClick: () => dispatch({ kind: 'nav', path: itemRoute(item) }),
    }, [el('span', { className: 'media-card-title', text: title })]),
  ]
  if (opts.subtitle) {
    children.push(el('span', { className: 'media-card-sub', text: opts.subtitle }))
  }
  children.push(btn(`Play ${title}`, () => dispatch({ kind: 'action', name: 'play-card', id }), {
    className: 'media-card-play',
    'aria-label': `Play ${title}`,
  }))
  if (kind === 'movie' || kind === 'episode' || kind === 'season') {
    const wLabel = watched ? `Mark ${title} as unwatched` : `Mark ${title} as watched`
    children.push(btn(wLabel, () => {
      if (opts.focusAfter) opts.focusAfter(`watch:${id}`)
      dispatch({ kind: 'action', name: watched ? 'mark-unwatched' : 'mark-watched', id })
    }, {
      'aria-label': wLabel,
      'data-a11y-key': `watch:${id}`,
    }))
  }
  if (opts.allowHide) {
    const hLabel = `Hide ${title} from Continue watching`
    children.push(btn(hLabel, () => {
      if (opts.focusAfter) opts.focusAfter('undo-cw')
      dispatch({ kind: 'action', name: 'hide-cw', id })
    }, { 'aria-label': hLabel, 'data-a11y-key': `hide:${id}` }))
  }
  if (opts.remaining) {
    children.push(el('span', { text: opts.remaining }))
  }
  return el('article', { className: 'media-card' }, children)
}

function renderConnectMirror(s, dispatch) {
  const root = el('div', { className: 'connect-page' })
  if (s.phase === 'unreachable') {
    root.appendChild(el('h1', { text: 'Cannot connect to the server' }))
    if (s.error) root.appendChild(el('p', { role: 'alert', text: s.error }))
    root.appendChild(btn('Retry', () => dispatch({ kind: 'action', name: 'retry-connect' })))
    root.appendChild(btn('Try again', () => dispatch({ kind: 'action', name: 'retry-connect' })))
  } else if (s.phase === 'reconnecting') {
    root.appendChild(el('h1', { text: 'Reconnecting…' }))
    root.appendChild(btn('Cancel', () => dispatch({ kind: 'action', name: 'cancel-login' })))
  } else if (s.phase === 'saved') {
    root.appendChild(el('h1', { text: 'Choose a server' }))
    root.appendChild(btn(s.serverName || 'Sign in', () => dispatch({ kind: 'action', name: 'web-login-open' }), { className: 'server-row-open' }))
  } else if (s.phase === 'login') {
    root.appendChild(el('h1', { text: s.setupRequired ? 'Create the admin account' : 'Sign in' }))
    if (s.formError) root.appendChild(el('div', { role: 'alert', text: s.formError }))
  } else {
    root.appendChild(el('h1', { text: 'Connecting…' }))
  }
  return root
}

const STREAM_LANG_NAMES = {
  en: 'English', eng: 'English',
  fr: 'French', fra: 'French', fre: 'French',
  es: 'Spanish', spa: 'Spanish',
  de: 'German', deu: 'German', ger: 'German',
  ja: 'Japanese', jpn: 'Japanese',
  ko: 'Korean', kor: 'Korean',
  ar: 'Arabic', ara: 'Arabic',
  it: 'Italian', ita: 'Italian',
  pt: 'Portuguese', por: 'Portuguese',
  zh: 'Chinese', zho: 'Chinese', chi: 'Chinese',
  und: 'Unknown',
}

function fmtStreamLabel(s) {
  const code = String(s?.language || '').toLowerCase()
  const lang = STREAM_LANG_NAMES[code] || s?.language || ''
  const parts = [lang, s?.title || ''].filter(Boolean)
  if (s?.isDefault) parts.push('Default')
  if (s?.isForced) parts.push('Forced')
  return parts.length ? parts.join(' · ') : (s?.codec || s?.id || 'Track')
}

function fmtEpNum(ep) {
  const n = Number(ep?.indexNumber || ep?.episodeNumber || 0)
  const end = Number(ep?.indexNumberEnd || 0)
  if (n > 0 && end > n) return `E${n}–${end}`
  if (n > 0) return `E${n}`
  return ''
}

function renderWatchPanel(s, dispatch) {
  if (s.menu !== 'groups') return null
  const w = s.watch || {}
  const panel = el('div', { className: 'watch-group-popover', role: 'dialog', 'aria-label': 'Watch together' })
  if (w.error) panel.appendChild(el('div', { role: 'alert', text: w.error }))
  if (w.active) {
    panel.appendChild(el('h3', { text: w.active.name || 'Watch together' }))
    panel.appendChild(btn('Leave', () => dispatch({ kind: 'action', name: 'watch-leave' })))
  } else {
    const groups = w.groups || []
    for (const g of groups) {
      panel.appendChild(btn(`${g.name} Join`, () => dispatch({ kind: 'action', name: g.hasPassword ? 'watch-unlock' : 'watch-join', id: g.id })))
    }
    panel.appendChild(btn('New group', () => dispatch({ kind: 'action', name: 'watch-mode-create' })))
  }
  return panel
}

function createPlayerMirror(dispatch) {
  let latest = null
  let lastDrawerOpen = false
  const region = el('section', {
    className: 'media-player',
    role: 'region',
    'aria-label': 'Media player',
    'data-status': 'buffering',
  })
  const artHost = el('div', { className: 'media-player-art-host' })
  const header = el('div', { className: 'media-player-header' })
  const statusHost = el('div', { className: 'media-player-status-host' })
  const timeEl = el('span', { className: 'media-player-time', text: '0:00' })
  const sliderIndicator = el('div', { className: 'media-slider-indicator' })
  const sliderThumb = el('div', { className: 'media-slider-thumb' })
  const posInput = el('input', {
    type: 'range',
    min: '0',
    max: '1',
    step: '0.1',
    value: '0',
    'aria-label': 'Playback position',
    'aria-valuenow': '0',
  })
  let ignoreNextRangeInput = false
  posInput.addEventListener('input', ev => {
    if (ignoreNextRangeInput) { ignoreNextRangeInput = false; return }
    dispatch({ kind: 'seek', seconds: Number(ev.target.value) })
  })
  posInput.addEventListener('keydown', ev => {
    const p = latest?.player || {}
    const pos = Number(p.position || 0)
    const dur = Number(p.duration || 0)
    let next = null
    if (ev.key === 'Home') next = 0
    else if (ev.key === 'End') next = dur
    else if (ev.key === 'ArrowLeft') next = Math.max(0, pos - 10)
    else if (ev.key === 'ArrowRight') next = Math.min(dur > 0 ? dur : pos + 10, pos + 10)
    else if (ev.key === 'PageDown') next = Math.max(0, pos - 30)
    else if (ev.key === 'PageUp') next = Math.min(dur > 0 ? dur : pos + 30, pos + 30)
    if (next !== null) {
      ev.preventDefault()
      dispatch({ kind: 'seek', seconds: next })
    }
  })

  const sliderCtrl = el('div', {
    className: 'media-slider-control',
    onClick: ev => {
      const r = sliderCtrl.getBoundingClientRect()
      const dur = Number(latest?.player?.duration || 0)
      if (r.width > 0 && dur > 0) {
        const frac = Math.max(0, Math.min(1, (ev.clientX - r.left) / r.width))
        ignoreNextRangeInput = true
        dispatch({ kind: 'seek', seconds: frac * dur })
      }
    },
  }, [sliderIndicator, sliderThumb, posInput])

  const volInput = el('input', {
    type: 'range',
    min: '0',
    max: '100',
    step: '1',
    value: '100',
    'aria-label': 'Volume',
  })
  const onVolChange = ev => dispatch({ kind: 'volume', volume: Number(ev.target.value) })
  volInput.addEventListener('input', onVolChange)
  volInput.addEventListener('change', onVolChange)
  volInput.addEventListener('keydown', ev => {
    const p = latest?.player || {}
    const vol = p.muted ? 0 : Math.round(p.volume ?? 100)
    let next = null
    if (ev.key === 'Home') next = 0
    else if (ev.key === 'End') next = 100
    else if (ev.key === 'ArrowLeft' || ev.key === 'ArrowDown') next = Math.max(0, vol - 5)
    else if (ev.key === 'ArrowRight' || ev.key === 'ArrowUp') next = Math.min(100, vol + 5)
    if (next !== null) {
      ev.preventDefault()
      dispatch({ kind: 'volume', volume: next })
    }
  })

  const timeToggleBtn = btn('0:00', () => dispatch({ kind: 'action', name: 'player-toggle-time' }), { 'aria-label': 'Show total duration' })
  const endsAtEl = el('span', { className: 'media-player-ends-at' })
  const timeline = el('div', { className: 'media-player-timeline' }, [
    timeEl,
    sliderCtrl,
    timeToggleBtn,
    endsAtEl,
  ])
  const transportHost = el('div', { className: 'media-player-transport' })
  const rightHost = el('div', { className: 'media-player-right' })
  const consoleEl = el('div', { className: 'media-player-console' }, [
    timeline,
    transportHost,
    volInput,
    rightHost,
  ])
  const panelsHost = el('div', { className: 'media-player-panels' })
  region.append(artHost, header, statusHost, consoleEl, panelsHost)

  let lastHeaderKey = ''
  let lastStatusKey = ''
  let lastTransportKey = ''
  let lastRightKey = ''
  let lastPanelsKey = ''

  function update(s) {
    latest = s
    const p = s.player || {}
    const status = p.error ? 'error' : p.blocked ? 'blocked' : p.buffering ? 'buffering' : 'ready'
    const visible = !!(p.controlsVisible || p.paused || p.settingsOpen || p.drawerOpen || p.error || p.blocked)
    region.className = `media-player${visible ? ' controls-visible' : ''}`
    region.setAttribute('data-status', status)
    header.inert = !visible
    consoleEl.inert = !visible

    if (!p.ready && !p.blocked && p.posterUrl) {
      if (!artHost.firstChild || artHost.firstChild.getAttribute('src') !== p.posterUrl) {
        artHost.replaceChildren(el('img', { className: 'media-player-artwork', src: p.posterUrl, alt: '' }))
      }
    } else if (artHost.firstChild) {
      artHost.replaceChildren()
    }

    const wgActive = s.watch?.active
    const wgLen = (wgActive?.members || []).length
    const headerKey = `${!!p.headerPending}|${p.title}|${p.subtitle}|${!!s.capabilities?.watchGroups}|${wgActive?.name || ''}|${wgLen}|${!!p.hasEpisodes}`
    if (headerKey !== lastHeaderKey) {
      lastHeaderKey = headerKey
      header.replaceChildren(
        btn('Back', () => dispatch({ kind: 'action', name: 'player-back' }), { 'aria-label': 'Back' }),
        !p.headerPending ? el('div', { className: 'media-player-title' }, [
          el('h1', { text: p.title || '' }),
          p.subtitle ? el('p', { text: p.subtitle }) : null,
        ]) : null,
        s.capabilities?.watchGroups ? btn(
          wgActive ? `${wgActive.name}, ${wgLen} people` : 'Watch together',
          () => dispatch({ kind: 'menu', name: 'groups' }),
          { className: `watch-group-trigger${wgActive ? ' is-active' : ''}` },
        ) : null,
        !p.headerPending && p.hasEpisodes ? btn('Episodes', () => dispatch({ kind: 'action', name: 'player-drawer' }), { 'aria-label': 'Episodes', 'data-a11y-key': 'pl-episodes' }) : null,
      )
    }

    const statusKey = `${p.error || ''}|${!!p.blocked}`
    if (statusKey !== lastStatusKey) {
      lastStatusKey = statusKey
      statusHost.replaceChildren()
      if (p.error) {
        statusHost.appendChild(el('div', { role: 'alert' }, [
          el('h2', { text: 'Playback failed' }),
          el('p', { text: p.error }),
          btn('Try again', () => dispatch({ kind: 'action', name: 'player-retry' })),
        ]))
      } else if (p.blocked) {
        statusHost.appendChild(btn('Play', () => dispatch({ kind: 'action', name: 'player-play-pause' })))
      }
    }

    const dur = Number(p.duration || 0)
    const pos = Number(p.position || 0)
    const bufEnd = Number(p.bufferedEnd || 0)
    timeEl.textContent = fmtClock(pos)
    const maxStr = String(Math.max(dur, 1))
    if (posInput.max !== maxStr) posInput.max = maxStr
    posInput.value = String(pos)
    const nowStr = String(Math.round(pos))
    if (posInput.getAttribute('aria-valuenow') !== nowStr) posInput.setAttribute('aria-valuenow', nowStr)
    const pct = dur > 0 ? Math.max(0, Math.min(100, (pos / dur) * 100)) : 0
    sliderIndicator.style.width = `${pct}%`
    sliderThumb.style.left = `${pct}%`
    const timeBtnLabel = p.showRemaining ? 'Show total duration' : 'Show remaining time'
    timeToggleBtn.setAttribute('aria-label', timeBtnLabel)
    timeToggleBtn.textContent = p.showRemaining && dur > pos ? `-${fmtClock(dur - pos)}` : fmtClock(dur)
    endsAtEl.textContent = dur > 0 ? fmtEndsAt(Math.max(0, dur - pos)) : ''

    const volVal = String(p.muted ? 0 : Math.round(p.volume ?? 100))
    if (volInput.value !== volVal) volInput.value = volVal

    const chs = p.chapters || []
    const hasChapters = chs.length > 1
    const hasNextCh = hasChapters && chs.some(c => Number(c.startSeconds || 0) > pos + 1.0)
    const hasPrevCh = hasChapters && (pos > 3.0 || chs.some(c => Number(c.startSeconds || 0) < pos - 3.0))
    const transportKey = `${!!p.paused}|${!!p.headerPending}|${hasChapters}|${hasNextCh}|${hasPrevCh}|${p.prevEpisode?.id || ''}|${p.nextEpisode?.id || ''}|${!!p.muted}`
    if (transportKey !== lastTransportKey) {
      lastTransportKey = transportKey
      transportHost.replaceChildren(
        btn('Previous', () => dispatch({ kind: 'action', name: 'player-prev', id: p.prevEpisode?.id || '' }), { 'aria-label': 'Previous' }),
        hasChapters ? btn('Previous chapter', () => dispatch({ kind: 'action', name: 'player-prev-chapter' }), { 'aria-label': 'Previous chapter', disabled: !hasPrevCh }) : null,
        btn(p.paused ? 'Resume playback' : 'Pause playback', () => dispatch({ kind: 'action', name: 'player-play-pause' }), {
          'aria-label': p.paused ? 'Resume playback' : 'Pause playback',
        }),
        hasChapters ? btn('Next chapter', () => dispatch({ kind: 'action', name: 'player-next-chapter' }), { 'aria-label': 'Next chapter', disabled: !hasNextCh }) : null,
        !p.headerPending && p.nextEpisode?.id ? btn('Next episode', () => dispatch({ kind: 'action', name: 'player-episode', id: p.nextEpisode.id }), { 'aria-label': 'Next episode' }) : null,
        btn(p.muted ? 'Unmute' : 'Mute', () => dispatch({ kind: 'action', name: 'player-mute' }), { 'aria-label': p.muted ? 'Unmute' : 'Mute' }),
      )
    }

    const rightKey = `${!!p.settingsOpen}|${!!p.fullscreen}`
    if (rightKey !== lastRightKey) {
      lastRightKey = rightKey
      rightHost.replaceChildren(
        btn('Playback settings', () => dispatch({ kind: 'action', name: 'player-settings' }), {
          'aria-label': 'Playback settings',
          'aria-expanded': String(!!p.settingsOpen),
        }),
        btn(p.fullscreen ? 'Exit fullscreen' : 'Enter fullscreen', () => dispatch({ kind: 'action', name: 'player-fullscreen' }), {
          'aria-label': p.fullscreen ? 'Exit fullscreen' : 'Enter fullscreen',
        }),
      )
    }

    const panelsKey = JSON.stringify({
      so: p.settingsOpen, qm: p.qualityMenuOpen, q: p.quality, aq: p.activeQuality,
      co: s.choiceOpen, sb: p.subtitleBusy, tme: p.trackMemoryError, tw: p.trackWarning,
      aid: p.audioId, subid: p.subtitleId, st: p.streams, menu: s.menu,
      io: p.infoOpen, inf: p.info, cv: p.converted, sid: p.sessionId, cp: s.copiedInfo,
      ba: p.infoOpen ? fmtBufferedAhead(pos, dur, bufEnd) : '',
      w: (p.infoOpen || s.menu === 'groups') ? s.watch : null,
      dr: p.drawerOpen, dsid: p.drawerSeasonId, seasons: p.drawerOpen ? p.seasons : null,
      eps: p.drawerOpen ? p.episodes : null, pid: p.id, paused: p.paused,
    })
    if (panelsKey !== lastPanelsKey) {
      lastPanelsKey = panelsKey
      panelsHost.replaceChildren()
      const wgPanel = renderWatchPanel(s, dispatch)
      if (wgPanel) panelsHost.appendChild(wgPanel)

      if (p.settingsOpen) {
        const panel = el('div', { className: 'media-player-settings-panel' })
        const inf = p.info || {}
        const availRends = Array.isArray(inf.renditions) && inf.renditions.length
          ? inf.renditions
          : [['1080p', '1080p', false], ['720p', '720p', false], ['480p', '480p', false], ['360p', '360p', false]].map(([id, label, mayBuffer]) => ({ id, label, mayBuffer }))
        if (p.qualityMenuOpen) {
          panel.appendChild(btn('Back to settings', () => dispatch({ kind: 'action', name: 'player-quality-close' }), { 'aria-label': 'Back to settings' }))
          const menu = el('div', { role: 'menu', 'aria-label': 'Quality' })
          const qOpts = []
          if (p.directPlayable !== false) {
            qOpts.push(['original', 'Original · Default'])
          }
          if (p.adaptiveAvailable) {
            qOpts.push(['auto', 'Auto'])
            for (const r of availRends) {
              qOpts.push([r.id, r.mayBuffer ? `${r.label || r.id} · May buffer` : (r.label || r.id)])
            }
          }
          for (const [id, lbl] of qOpts) {
            menu.appendChild(btn(lbl, () => dispatch({ kind: 'action', name: 'player-quality', id }), {
              role: 'menuitemradio',
              'aria-checked': String((p.quality || 'original') === id),
            }))
          }
          panel.appendChild(menu)
        } else {
          const qDisp = p.quality === 'original' ? 'Original'
            : p.quality === 'auto' ? (p.activeQuality ? `Auto (${p.activeQuality})` : 'Auto')
            : (p.quality || 'Original')
          panel.appendChild(el('button', {
            type: 'button',
            className: 'media-player-quality-row',
            onClick: () => dispatch({ kind: 'action', name: 'player-quality-open' }),
          }, [
            el('span', { text: 'Quality' }),
            el('span', { className: 'media-player-quality-value', text: qDisp }),
          ]))
          if (p.trackWarning) {
            panel.appendChild(el('div', { role: 'alert', text: p.trackWarning }))
          }
          const streams = p.streams || []
          const audioStreams = streams.filter(x => x.kind === 'audio')
          const subStreams = streams.filter(x => x.kind === 'subtitle')
          if (audioStreams.length) {
            const curAud = audioStreams.find(x => x.id === p.audioId) || audioStreams[0]
            panel.appendChild(btn(fmtStreamLabel(curAud), () => dispatch({ kind: 'menu', name: 'choice', id: 'pl_audio' }), { role: 'combobox', 'aria-label': 'Audio track', 'aria-expanded': String(s.choiceOpen === 'pl_audio') }))
            if (s.choiceOpen === 'pl_audio') {
              const lb = el('div', { role: 'listbox' }, audioStreams.map(as => btn(fmtStreamLabel(as), () => dispatch({ kind: 'choice', name: 'pl_audio', value: as.id }), { role: 'option' })))
              panel.appendChild(lb)
            }
          }
          if (subStreams.length && s.capabilities?.textSubtitles) {
            const curSub = subStreams.find(x => x.id === p.subtitleId)
            const curSubLbl = curSub ? fmtStreamLabel(curSub) : 'Off'
            panel.appendChild(btn(curSubLbl, () => dispatch({ kind: 'menu', name: 'choice', id: 'pl_sub' }), {
              role: 'combobox',
              'aria-label': 'Subtitles',
              'aria-busy': p.subtitleBusy ? 'true' : undefined,
              'aria-expanded': String(s.choiceOpen === 'pl_sub'),
            }))
            if (s.choiceOpen === 'pl_sub') {
              const opts = [{ id: '', label: 'Off' }, ...subStreams.map(ss => ({ id: ss.id, label: fmtStreamLabel(ss) }))]
              panel.appendChild(el('div', { role: 'listbox' }, opts.map(o => btn(o.label, () => dispatch({ kind: 'choice', name: 'pl_sub', value: o.id }), { role: 'option' }))))
            }
          }
          if (p.trackMemoryError) {
            panel.appendChild(el('div', { role: 'alert', text: p.trackMemoryError }))
            panel.appendChild(btn('Retry saving choice', () => dispatch({ kind: 'action', name: 'player-retry-track-save' })))
          }
          panel.appendChild(btn('Playback info', () => dispatch({ kind: 'action', name: 'player-toggle-info' })))
        }
        panelsHost.appendChild(panel)
      }

      if (p.infoOpen) {
        const inf = p.info || {}
        const convFmt = String(inf.format || 'MP4').toUpperCase()
        const streams = p.streams || []
        const curSub = streams.find(x => x.kind === 'subtitle' && x.id === p.subtitleId)
        const curSubLbl = curSub ? fmtStreamLabel(curSub) : 'Off'
        const qInfo = p.quality === 'original' ? 'Original'
          : p.quality === 'auto' ? (p.activeQuality ? `Auto (${p.activeQuality})` : 'Auto')
          : (p.activeQuality || p.quality || 'Original')
        const rows = [
          ['Player', 'HTML video player'],
          ['Play method', inf.playMethod || (p.converted ? `Converting (${convFmt})` : 'Direct play')],
          ['Protocol', inf.protocol || 'HTTP'],
          ['Stream type', inf.streamType || 'Video'],
          ['Quality', qInfo],
          ['Network speed', inf.networkSpeed || ''],
          ['Quality bitrate', inf.qualityBitrate || ''],
          ['Subtitles', curSubLbl],
          ['Buffered ahead', fmtBufferedAhead(pos, dur, bufEnd)],
          ['Player dimensions', inf.playerDimensions || ''],
          ['Video resolution', inf.videoResolution || ''],
          ['Dropped frames', inf.droppedFrames || '0'],
          ['Session ID', p.sessionId || ''],
          ['App version', s.appVersion || ''],
        ]
        if (s.watch?.active) {
          const d = Math.round(Number(s.watch.driftMs || 0))
          const driftStr = d === 0 ? '0 ms' : `${Math.abs(d)} ms ${d > 0 ? 'ahead' : 'behind'}`
          const rt = Math.round(Number(s.watch.roundTrip || 0))
          const off = Math.round(Number(s.watch.clockOffset || 0))
          const grpStatus = s.watch.waitingSummary || (p.paused ? 'Paused' : 'Playing')
          rows.push(
            ['Group', grpStatus],
            ['Connection', s.watch.connected ? 'Connected' : 'Reconnecting'],
            ['Drift', driftStr],
            ['Catch-up seeks', String(s.watch.catchupSeeks || 0)],
            ['Round trip', `${rt} ms (best ${rt} ms)`],
            ['Clock offset', `${off >= 0 ? '+' : ''}${off} ms`],
          )
        }
        const dl = el('dl', {}, rows.filter(([, v]) => v !== '').map(([k, v]) => el('div', {}, [el('dt', { text: k }), el('dd', { text: v })])))
        panelsHost.appendChild(el('aside', { className: 'media-player-info', 'aria-label': 'Playback info' }, [
          btn(s.copiedInfo ? 'Copied playback info' : 'Copy playback info', () => dispatch({ kind: 'action', name: 'player-copy-info' }), { 'aria-label': s.copiedInfo ? 'Copied playback info' : 'Copy playback info' }),
          btn('Close playback info', () => dispatch({ kind: 'action', name: 'player-toggle-info' }), { 'aria-label': 'Close playback info' }),
          s.watch?.active ? el('h3', { text: 'Sync' }) : null,
          dl,
        ]))
      }

      if (p.drawerOpen) {
        const seasons = p.seasons || []
        const seasonOpts = seasons.map(se => [se.id, se.title || `Season ${se.indexNumber || ''}`])
        const drawer = el('aside', { className: 'show-drawer', 'aria-label': 'Episodes' }, [
          btn('Close', () => dispatch({ kind: 'action', name: 'player-drawer' })),
          seasonOpts.length > 5 ? makeSelect('Season', seasonOpts, p.drawerSeasonId || seasonOpts[0][0], s.choiceOpen === 'pl_season', 'pl_season', dispatch) : null,
          ...(p.episodes || []).map(ep => {
            const isCur = ep.id === p.id
            const epCode = fmtEpNum(ep)
            return el('article', { 'aria-current': isCur ? 'true' : undefined }, [
              el('button', {
                type: 'button',
                className: 'media-card-open',
                onClick: () => dispatch({ kind: 'action', name: 'player-episode', id: ep.id }),
              }, [
                el('span', { text: ep.title || '' }),
                epCode ? el('span', { text: epCode }) : null,
              ]),
              btn(`Play ${ep.title || ''}`, () => dispatch({ kind: 'action', name: 'player-episode', id: ep.id }), { 'aria-label': `Play ${ep.title || ''}` }),
            ])
          }),
        ])
        panelsHost.appendChild(drawer)
      }
    }

    if (p.drawerOpen && (!lastDrawerOpen || !panelsHost.contains(document.activeElement))) {
      const curBtn = panelsHost.querySelector('[aria-current="true"] .media-card-open')
      if (curBtn) {
        curBtn.scrollIntoView({ block: 'nearest' })
        if (!lastDrawerOpen || document.activeElement?.tagName === 'BODY' || document.activeElement?.getAttribute?.('aria-label') === 'Episodes') {
          curBtn.focus({ preventScroll: true })
        }
      }
    } else if (!p.drawerOpen && lastDrawerOpen) {
      const epBtn = header.querySelector('[data-a11y-key="pl-episodes"]')
      if (epBtn) epBtn.focus({ preventScroll: true })
    }
    lastDrawerOpen = !!p.drawerOpen
  }

  return { region, update }
}

function groupJobEntries(raw) {
  if (!Array.isArray(raw)) {
    const runs = Array.isArray(raw?.runs) ? raw.runs : []
    return runs.map(r => ({
      runId: r.runId || r.id || '',
      libraryName: r.libraryName || '',
      mode: r.mode || 'scan',
      status: r.status || 'succeeded',
      jobs: Array.isArray(r.jobs) ? r.jobs : [],
    }))
  }
  const byRun = new Map()
  for (const j of raw) {
    const rid = j.runId || j.id || ''
    if (!rid) continue
    let g = byRun.get(rid)
    if (!g) {
      g = { runId: rid, libraryName: j.libraryName || '', mode: j.mode || 'scan', status: 'succeeded', jobs: [] }
      byRun.set(rid, g)
    }
    g.jobs.push(j)
    if (j.status === 'failed') g.status = 'failed'
    else if ((j.status === 'running' || j.status === 'queued') && g.status !== 'failed') g.status = 'running'
  }
  return Array.from(byRun.values())
}

function renderWorkspaceMirror(s, dispatch, vpWidth, focusAfter) {
  const isMobile = vpWidth < 768
  const showNav = !isMobile || !!s.navOpen
  const shell = el('div', { className: 'app-shell', 'data-navigation': String(isMobile && !!s.navOpen) })

  if (isMobile) {
    shell.appendChild(btn('Open navigation', () => {
      focusAfter('close-nav')
      dispatch({ kind: 'mobileNav', open: true })
    }, { 'aria-label': 'Open navigation', 'data-a11y-key': 'open-nav' }))
  }

  if (showNav) {
    const navChildren = [
      isMobile ? btn('Close navigation', () => {
        focusAfter('open-nav')
        dispatch({ kind: 'mobileNav', open: false })
      }, { 'aria-label': 'Close navigation', 'data-a11y-key': 'close-nav' }) : null,
      link('Home', '/', dispatch, { onClick: ev => { ev.preventDefault(); dispatch({ kind: 'mobileNav', open: false }); dispatch({ kind: 'nav', path: '/' }) } }),
      link('Search ⌘K', '/search', dispatch, { onClick: ev => { ev.preventDefault(); dispatch({ kind: 'mobileNav', open: false }); dispatch({ kind: 'nav', path: '/search' }) } }),
      ...(s.libraries || []).map(l => link(l.name, `/library/${l.id}`, dispatch, {
        onClick: ev => { ev.preventDefault(); dispatch({ kind: 'mobileNav', open: false }); dispatch({ kind: 'nav', path: `/library/${l.id}` }) },
      })),
    ]
    if (s.admin) {
      if (s.capabilities?.serverHealth) navChildren.push(link('Server health', '/admin/health', dispatch))
      navChildren.push(
        link('Libraries', '/admin', dispatch),
        link('Users', '/admin/users', dispatch),
        link('Job log', '/admin/jobs', dispatch),
      )
    }
    shell.appendChild(el('nav', { 'aria-label': 'Primary' }, navChildren))
  }

  if (s.capabilities?.watchGroups) {
    const wgLabel = s.watch?.active ? `${s.watch.active.name}, ${(s.watch.active.members || []).length} people` : 'Watch together'
    shell.appendChild(btn(wgLabel, () => dispatch({ kind: 'menu', name: 'groups' }), {
      className: `watch-group-trigger${s.watch?.active ? ' is-active' : ''}`,
    }))
    const wgPanel = renderWatchPanel(s, dispatch)
    if (wgPanel) shell.appendChild(wgPanel)
  }

  shell.appendChild(btn(s.username || 'Account', () => dispatch({ kind: 'menu', name: 'account' }), { className: 'account-trigger' }))
  if (s.menu === 'account') {
    shell.appendChild(el('div', { role: 'menu' }, [
      btn('Settings', () => dispatch({ kind: 'action', name: 'open-settings' }), { role: 'menuitem' }),
      btn(`Sign out of ${s.serverName}…`, () => dispatch({ kind: 'action', name: 'sign-out' }), { role: 'menuitem' }),
    ]))
  }

  const page = el('main', { className: 'page' })
  if (s.path === '/') {
    page.appendChild(el('div', { className: 'page-header' }, [el('h1', { text: 'Home' })]))
    const hasHomeData = !!(s.home && ((s.home.continueWatching || []).length || (s.home.nextUp || []).length || (s.home.latest || []).length))
    if (s.homeError && !hasHomeData) {
      page.appendChild(el('div', { role: 'alert', text: 'Couldn’t load Home' }))
      page.appendChild(btn('Try again', () => dispatch({ kind: 'action', name: 'retry-home' }), { disabled: !!s.homeBusy }))
    } else if (s.homeError) {
      page.appendChild(el('div', { role: 'status' }, [
        el('span', { text: 'Couldn’t refresh Home' }),
        btn('Try again', () => dispatch({ kind: 'action', name: 'retry-home' }), { disabled: !!s.homeBusy }),
      ]))
    }
    if ((s.libraries || []).length === 0 && !s.librariesError) {
      page.appendChild(el('h2', { text: 'No libraries yet' }))
    }
    const hidden = new Set(s.hiddenCw || [])
    const cw = (s.home?.continueWatching || []).filter(i => !hidden.has(i.id))
    if (cw.length) {
      page.appendChild(el('h2', { text: 'Continue watching' }))
      for (const it of cw) page.appendChild(renderMediaCard(it, dispatch, { allowHide: true, remaining: fmtRemaining(it), focusAfter }))
    }
    for (const it of (s.home?.nextUp || [])) page.appendChild(renderMediaCard(it, dispatch, { focusAfter }))
    const availW = Math.max(300, vpWidth - (isMobile ? 48 : 292))
    const visibleCards = Math.max(1, Math.floor((availW + 16) / 164))
    for (const grp of (s.home?.latest || [])) {
      const gItems = grp.items || []
      const shelfKey = `latest_${grp.libraryId}`
      const off = Number(s.shelfOffsets?.[shelfKey] || 0)
      const maxOff = Math.max(0, gItems.length - visibleCards)
      page.appendChild(el('h2', { text: `Latest ${grp.libraryName}` }))
      if (gItems.length > visibleCards) {
        page.appendChild(btn(`Scroll Latest ${grp.libraryName} back`, () => dispatch({ kind: 'action', name: 'shelf-prev', id: shelfKey }), {
          disabled: off <= 0,
        }))
        page.appendChild(btn(`Scroll Latest ${grp.libraryName} forward`, () => dispatch({ kind: 'action', name: 'shelf-next', id: `${shelfKey}:${maxOff}` }), {
          disabled: off >= maxOff,
        }))
      }
      for (const it of gItems) page.appendChild(renderMediaCard(it, dispatch, { focusAfter }))
    }
  } else if (s.path === '/search' || s.section === 'library') {
    const items = s.listing?.items || []
    const lib = (s.libraries || []).find(l => l.id === s.library)
    const isSearch = s.path === '/search'
    page.appendChild(el('div', { className: 'page-header' }, [el('h1', { text: isSearch ? 'Search' : (lib?.name || 'Library') })]))
    if (isSearch && s.search) {
      page.appendChild(btn('Clear search', () => dispatch({ kind: 'action', name: 'clear-search' }), { 'aria-label': 'Clear search' }))
      if (items.length) {
        page.appendChild(el('p', { className: 'results-summary', text: `${items.length}${s.listing?.nextCursor ? '+' : ''} ${items.length === 1 && !s.listing?.nextCursor ? 'result' : 'results'}` }))
      }
    }
    const br = s.browse || {}
    const isMusic = lib?.kind === 'music'
    const activeFilters = (br.sort && br.sort !== 'title') || br.dir === 'desc' || (br.genre && br.genre !== 'all') || (br.avail && br.avail !== 'all') || !!br.unwatched
    if (s.section === 'library' && s.capabilities?.libraryBrowsing) {
      const sortOpts = isMusic ? [['title', 'Title'], ['added', 'Date added']] : [['title', 'Title'], ['added', 'Date added'], ['year', 'Release year'], ['rating', 'Rating']]
      page.appendChild(makeSelect('Sort by', sortOpts, br.sort || 'title', s.choiceOpen === 'browse_sort', 'browse_sort', dispatch, false, focusAfter))
      const rawGenres = s.listing?.genres || []
      if (!isMusic && rawGenres.length) {
        const gOpts = [['all', 'All genres'], ...rawGenres.map(g => [g, g])]
        page.appendChild(makeSelect('Genre', gOpts, br.genre || 'all', s.choiceOpen === 'browse_genre', 'browse_genre', dispatch, false, focusAfter))
      }
      page.appendChild(makeSelect('Availability', [['all', 'Any availability'], ['available', 'Available'], ['unavailable', 'Unavailable']], br.avail || 'all', s.choiceOpen === 'browse_avail', 'browse_avail', dispatch, false, focusAfter))
      if (!isMusic) {
        page.appendChild(el('input', {
          type: 'checkbox',
          checked: br.unwatched ? true : false,
          'aria-label': 'Unwatched',
          'data-a11y-key': 'browse_unwatched',
          onChange: () => {
            focusAfter('browse_unwatched')
            dispatch({ kind: 'toggle', name: 'browse_unwatched' })
          },
        }))
      }
      page.appendChild(btn('Reset', () => dispatch({ kind: 'action', name: 'reset-browse' }), { disabled: !activeFilters }))
    }

    if (!isSearch && s.librariesError && (s.libraries || []).length === 0) {
      page.appendChild(el('p', { text: 'Couldn’t load your libraries' }))
      page.appendChild(btn('Try again', () => dispatch({ kind: 'action', name: 'retry-browse' })))
    } else if (s.listingError && items.length === 0) {
      page.appendChild(el('p', { text: isSearch ? 'Couldn’t search your catalog' : 'Couldn’t load this library' }))
      page.appendChild(btn('Try again', () => dispatch({ kind: 'action', name: 'retry-browse' })))
    } else if (items.length === 0 && !s.listingBusy && !isSearch && activeFilters) {
      page.appendChild(el('p', { text: 'No matching titles' }))
      page.appendChild(btn('Clear filters', () => dispatch({ kind: 'action', name: 'clear-filters' })))
    } else {
      const grid = el('div', { className: 'media-grid' }, items.map(it => {
        let sub = ''
        if (!isSearch && br.sort === 'rating') {
          const score = Number(it.communityRating ?? it.rating ?? 0)
          const rTxt = score > 0 ? `★ ${score.toFixed(1)}` : 'Unrated'
          sub = it.year ? `${it.year} · ${rTxt}` : rTxt
        }
        return renderMediaCard(it, dispatch, { subtitle: sub, focusAfter })
      }))
      page.appendChild(grid)
      if (s.listing?.nextCursor) {
        const footer = el('div', { className: 'load-more-footer' })
        if (br.moreError) {
          footer.appendChild(btn('Try again', () => dispatch({ kind: 'action', name: 'load-more', id: s.listing.nextCursor }), { disabled: !!s.moreBusy }))
        } else {
          footer.appendChild(el('div', { className: 'load-more-sentinel', 'data-cursor': s.listing.nextCursor }, [
            btn('Load more', () => dispatch({ kind: 'action', name: 'load-more', id: s.listing.nextCursor }), { disabled: !!s.moreBusy }),
          ]))
        }
        page.appendChild(footer)
      }
    }
  } else if (['item', 'show', 'season', 'episode'].includes(s.section)) {
    const it = s.item || {}
    if (!it.id) {
      page.appendChild(el('p', { text: 'Couldn’t load this title' }))
      if (s.itemError) page.appendChild(btn('Try again', () => dispatch({ kind: 'action', name: 'refresh-item', id: s.library })))
    } else {
      const hdrChildren = [el('h1', { text: it.title || '' })]
      if (it.kind === 'season' && it.parentId && it.seriesTitle) {
        hdrChildren.unshift(link(it.seriesTitle, `/show/${it.parentId}`, dispatch))
      }
      page.appendChild(el('div', { className: 'page-header' }, hdrChildren))
      const srcs = Array.isArray(it.sources) ? it.sources : []
      const isAvail = it.availability !== 'unavailable' && (srcs.length === 0 || srcs.some(x => x.available))
      const ch = s.children?.items || []
      let playLabel = 'Play'
      let playAction = () => dispatch({ kind: 'action', name: 'play-item', id: it.id })
      if (it.kind === 'episode') {
        const pos = Number(it.resumePositionSeconds ?? it.watchState?.positionSeconds ?? 0)
        const sn = Number(it.seasonNumber || 0)
        const en = Number(it.indexNumber || it.episodeNumber || 0)
        if (pos > 0 && !isItemWatched(it) && sn > 0 && en > 0) playLabel = `Resume S${sn} E${en}`
      } else if (it.kind === 'show') {
        const nu = s.nextUp?.item || (s.nextUp?.id ? s.nextUp : null)
        if (nu?.id) {
          const pos = Number(nu.resumePositionSeconds ?? nu.watchState?.positionSeconds ?? 0)
          const sn = Number(nu.seasonNumber || 0)
          const en = Number(nu.indexNumber || nu.episodeNumber || 0)
          if (pos > 0 && !isItemWatched(nu) && sn > 0 && en > 0) playLabel = `Resume S${sn} E${en}`
          playAction = () => dispatch({ kind: 'action', name: 'play-card', id: nu.id })
        }
      } else if (it.kind === 'season' && ch.length > 0) {
        const resumable = ch.find(e => Number(e.resumePositionSeconds ?? e.watchState?.positionSeconds ?? 0) > 0 && !isItemWatched(e))
        const target = resumable || ch.find(e => !isItemWatched(e)) || ch[0]
        if (resumable) {
          const sn = Number(resumable.seasonNumber || it.indexNumber || 0)
          const en = Number(resumable.indexNumber || resumable.episodeNumber || 0)
          if (sn > 0 && en > 0) playLabel = `Resume S${sn} E${en}`
        }
        if (target?.id) playAction = () => dispatch({ kind: 'action', name: 'play-card', id: target.id })
      }
      const actions = el('div', { className: 'details-actions' }, [
        isAvail
          ? btn(playLabel, playAction)
          : btn('Check again', () => dispatch({ kind: 'action', name: 'refresh-item', id: it.id })),
        (s.admin && (it.kind === 'movie' || it.kind === 'show')) || it.watchState?.hiddenFromContinueWatching
          ? btn(`More options for ${it.title}`, () => dispatch({ kind: 'menu', name: 'item-more', id: it.id }), {
              'aria-label': `More options for ${it.title}`,
              'data-a11y-key': `item-more-${it.id}`,
            })
          : null,
      ])
      page.appendChild(actions)
      if (s.menu === 'item-more' && s.menuId === it.id) {
        page.appendChild(el('div', { role: 'menu' }, [
          s.admin && (it.kind === 'movie' || it.kind === 'show')
            ? btn(it.kind === 'show' ? 'Show settings' : 'Movie settings', () => dispatch({ kind: 'action', name: 'open-match', id: it.id }), {
                role: 'menuitem',
                'data-a11y-key': `item-settings-${it.id}`,
              })
            : null,
          it.watchState?.hiddenFromContinueWatching
            ? btn('Restore to Continue watching', () => dispatch({ kind: 'action', name: 'undo-cw', id: it.id }), {
                role: 'menuitem',
                'data-a11y-key': `item-restore-${it.id}`,
              })
            : null,
        ]))
      }
      if (ch.length) {
        page.appendChild(el('div', { className: 'episode-grid' }, ch.map(c => renderMediaCard(c, dispatch, { focusAfter }))))
      }
      if (s.children?.nextCursor) {
        if (s.browse?.moreError) {
          page.appendChild(el('p', { text: s.browse.moreError }))
          page.appendChild(btn('Try again', () => dispatch({ kind: 'action', name: 'load-more-children', id: `${it.id}:${s.children.nextCursor}` })))
        } else {
          page.appendChild(btn('Load more', () => dispatch({ kind: 'action', name: 'load-more-children', id: `${it.id}:${s.children.nextCursor}` })))
        }
      }
    }
  } else if (s.path === '/downloads') {
    page.appendChild(el('div', { className: 'page-header' }, [el('h1', { text: 'Downloads' })]))
    page.appendChild(el('h2', { text: 'Downloads need the desktop app' }))
  } else if (s.path === '/admin' || s.path.startsWith('/admin/')) {
    if (!s.admin) {
      page.appendChild(el('div', { className: 'page-header' }, [el('h1', { text: 'Administration' })]))
      page.appendChild(el('p', { text: 'Administrator access required' }))
    } else if (s.path === '/admin/users') {
      page.appendChild(el('div', { className: 'page-header' }, [el('h1', { text: 'Users' })]))
      page.appendChild(btn('Add user', () => dispatch({ kind: 'action', name: 'new-user' })))
      const table = el('table', {}, [
        el('tbody', {}, (s.adminUsers || []).map(u => {
          const sc = u.libraryAccess?.scope || 'all'
          const ids = u.libraryAccess?.libraryIds || []
          const acc = sc === 'all' ? 'All libraries' : sc === 'selected' ? (ids.length === 0 ? 'None' : ids.length === 1 ? '1 library' : `${ids.length} libraries`) : 'Unknown access'
          const unknown = acc === 'Unknown access'
          return el('tr', {}, [
            el('td', { text: `${u.displayName || u.username}` }),
            el('td', { text: `@${u.username}` }),
            el('td', { text: acc }),
            el('td', { text: u.isActive ? 'Active' : 'Disabled' }),
            el('td', {}, [btn('Edit', () => dispatch({ kind: 'action', name: 'edit-user', id: u.id }), { disabled: unknown })]),
          ])
        })),
      ])
      page.appendChild(table)
    } else if (s.path === '/admin/health') {
      page.appendChild(el('div', { className: 'page-header' }, [
        el('h1', { text: 'Server health' }),
        btn('Refresh', () => dispatch({ kind: 'action', name: 'refresh-health' })),
      ]))
      page.appendChild(link('View job log', '/admin/jobs', dispatch))
      const h = s.adminHealth || {}
      const validHealth = Array.isArray(h.folders) && !s.healthError
      if (!validHealth) {
        if (s.healthError || Object.keys(h).length > 0) {
          page.appendChild(el('div', { role: 'status', text: 'Server health unavailable' }))
        }
      } else {
        const folders = h.folders || []
        page.appendChild(el('section', { role: 'region', 'aria-label': 'Library folders' }, folders.map(f => {
          const status = !f.enabled ? 'Disabled' : f.isAvailable ? 'Available' : fmtRootReason(f.unavailableReason)
          return el('div', { className: 'folder-row' }, [
            el('span', { text: f.library || f.libraryName || '' }),
            el('span', { text: f.path || '' }),
            el('span', { text: status }),
          ])
        })))
        const sessions = h.playback || h.activePlayback || []
        page.appendChild(el('section', { role: 'region', 'aria-label': 'Active playback' }, sessions.length
          ? sessions.map(p => el('div', {}, [el('span', { text: `${p.title || ''} ${p.displayName || p.username || ''} ${p.state || ''}` })]))
          : [el('p', { text: 'No active playback sessions.' })]))
      }
    } else if (s.path === '/admin/jobs') {
      page.appendChild(el('div', { className: 'page-header' }, [
        el('h1', { text: 'Job log' }),
        btn('Refresh', () => dispatch({ kind: 'action', name: 'refresh-jobs' })),
      ]))
      if (s.jobsError) {
        page.appendChild(el('p', { text: 'Couldn’t load the job log' }))
      } else {
        const runs = groupJobEntries(s.adminJobs)
        const nAll = runs.length
        const nAct = runs.filter(r => r.status === 'running' || r.status === 'queued').length
        const nFail = runs.filter(r => r.status === 'failed').length
        const tabs = [
          ['all', `All ${nAll}`],
          ['active', `Active ${nAct}`],
          ['failed', `Failed ${nFail}`],
        ]
        const tablist = el('div', { role: 'tablist', 'aria-label': 'Filter jobs' })
        tabs.forEach(([id, lbl], idx) => {
          tablist.appendChild(btn(lbl, () => {
            focusAfter(`jtab:${id}`)
            dispatch({ kind: 'action', name: 'job-filter', id })
          }, {
            role: 'tab',
            'aria-selected': String((s.jobFilter || 'all') === id),
            'data-a11y-key': `jtab:${id}`,
            onKeyDown: ev => {
              let ni = -1
              if (ev.key === 'ArrowRight') ni = (idx + 1) % tabs.length
              else if (ev.key === 'ArrowLeft') ni = (idx + tabs.length - 1) % tabs.length
              else if (ev.key === 'Home') ni = 0
              else if (ev.key === 'End') ni = tabs.length - 1
              if (ni >= 0) {
                ev.preventDefault()
                const nid = tabs[ni][0]
                focusAfter(`jtab:${nid}`)
                dispatch({ kind: 'action', name: 'job-filter', id: nid })
              }
            },
          }))
        })
        page.appendChild(tablist)
        const filtered = runs.filter(r => {
          if (s.jobFilter === 'active') return r.status === 'running' || r.status === 'queued'
          if (s.jobFilter === 'failed') return r.status === 'failed'
          return true
        })
        const expanded = new Set(s.expandedRuns || [])
        const table = el('div', { className: 'job-table' }, filtered.map(r => {
          const isExp = expanded.has(r.runId)
          const row = el('div', {}, [
            el('button', {
              type: 'button',
              className: 'job-run-toggle',
              onClick: () => dispatch({ kind: 'action', name: 'toggle-run', id: r.runId }),
            }, [
              el('span', { text: `${r.mode} ${r.libraryName}` }),
              el('span', { text: `${r.jobs.length} ${r.jobs.length === 1 ? 'job' : 'jobs'}` }),
            ]),
          ])
          if (isExp) {
            row.appendChild(el('div', { className: 'job-detail' }, r.jobs.map(j => el('div', {}, [
              el('span', { text: j.operation || j.kind || '' }),
              el('span', { text: j.status || '' }),
              j.errorMessage ? el('span', { text: j.errorMessage }) : null,
            ]))))
          }
          return row
        }))
        page.appendChild(table)
      }
    } else {
      page.appendChild(el('div', { className: 'page-header' }, [el('h1', { text: 'Libraries' })]))
      page.appendChild(btn('New library', () => dispatch({ kind: 'action', name: 'new-library' })))
      const q = (s.libraryFilter || '').trim().toLowerCase()
      const allLibs = (s.adminLibraries || []).filter(l => !q || (l.name || '').toLowerCase().includes(q))
      const off = Number(s.libraryOffset || 0)
      const pageLibs = allLibs.slice(off, off + 20)
      if (allLibs.length > 20) {
        page.appendChild(btn('Previous libraries', () => dispatch({ kind: 'action', name: 'libs-prev' }), { disabled: off <= 0 }))
        page.appendChild(btn('Next libraries', () => dispatch({ kind: 'action', name: 'libs-next' }), { disabled: off + 20 >= allLibs.length }))
      }
      for (const lib of pageLibs) {
        const roots = s.libraryRoots?.[lib.id]
        const rootErr = s.libraryRootsErr?.[lib.id]
        const scan = (s.scans || []).find(sc => sc.libraryId === lib.id)
        const cardChildren = [
          el('h2', { text: lib.name }),
          btn('Scan', () => dispatch({ kind: 'action', name: 'scan-library', id: lib.id })),
        ]
        if (scan?.summary) cardChildren.push(el('div', { role: 'status', text: scan.summary }))
        if (rootErr) {
          cardChildren.push(el('div', { role: 'alert', text: rootErr }))
          cardChildren.push(btn('Retry', () => dispatch({ kind: 'action', name: 'retry-roots', id: lib.id })))
        } else if (Array.isArray(roots)) {
          if (roots.length === 0) {
            cardChildren.push(btn('Choose folder…', () => dispatch({ kind: 'action', name: 'add-root', id: lib.id })))
          } else {
            for (const rt of roots) {
              const st = rt.isAvailable === false ? fmtRootReason(rt.unavailableReason) : ''
              cardChildren.push(el('div', { className: 'folder-row' }, [
                el('span', { text: rt.path || '' }),
                st ? el('span', { text: st }) : null,
                btn(`Change ${lib.name} folder`, () => dispatch({ kind: 'action', name: 'replace-root', id: `${lib.id}:${rt.id}` })),
              ]))
            }
          }
        }
        page.appendChild(el('article', {}, cardChildren))
      }
    }
  }

  if (s.failedVisibilityId) {
    page.appendChild(el('div', { role: 'alert' }, [
      el('span', { text: 'Couldn’t hide from Continue watching.' }),
      btn('Try again', () => {
        focusAfter('undo-cw')
        dispatch({ kind: 'action', name: 'hide-cw', id: s.failedVisibilityId })
      }),
    ]))
  }
  if (s.undoItemId) {
    page.appendChild(el('div', { role: 'status' }, [
      el('span', { text: 'Hidden from Continue watching.' }),
      btn('Undo', () => dispatch({ kind: 'action', name: 'undo-cw', id: s.undoItemId }), { 'data-a11y-key': 'undo-cw' }),
    ]))
  }
  if (s.stale) {
    page.appendChild(el('div', { role: 'status' }, [
      el('span', { text: 'Lumen was updated. Reload to keep using it.' }),
      btn('Reload', () => dispatch({ kind: 'reload' })),
    ]))
  }

  shell.appendChild(page)
  return shell
}

function renderDialogMirror(s, dispatch, focusAfter) {
  if (!s.dialog) return null
  const titles = {
    settings: 'Settings',
    user: s.userEdit?.id ? 'Edit user' : 'Add user',
    folder: s.libraryEdit?.mode === 'replace-root' && s.libraryEdit?.name ? `Change ${s.libraryEdit.name} folder` : 'New library',
    'library-edit': s.libraryEdit?.id ? 'Edit library' : 'New library',
    item: s.match?.kind === 'show' ? 'Show settings' : 'Movie settings',
    logout: `Sign out of ${s.serverName}?`,
    rename: 'Rename server',
  }
  const dlg = el('div', { role: 'dialog', 'aria-label': titles[s.dialog] || 'Dialog' })
  if (s.dialog === 'settings') {
    dlg.appendChild(el('nav', { 'aria-label': 'Settings' }, [
      btn('Playback', () => dispatch({ kind: 'category', name: 'Playback' })),
      btn('About', () => dispatch({ kind: 'category', name: 'About' })),
      s.admin ? btn('General', () => dispatch({ kind: 'category', name: 'General' })) : null,
      s.admin && s.capabilities?.transcoding ? btn('Transcoding', () => dispatch({ kind: 'category', name: 'Transcoding' })) : null,
    ]))
    dlg.appendChild(el('h2', { text: s.category || 'Playback' }))
    if (s.category === 'Playback') {
      const p = s.preferences || {}
      const quals = [['original', 'Original'], ['auto', 'Auto'], ['1080p', '1080p'], ['720p', '720p'], ['480p', '480p']]
      const rg = el('div', { role: 'radiogroup', 'aria-label': 'Quality' })
      quals.forEach(([id, lbl], idx) => {
        rg.appendChild(btn(lbl, () => dispatch({ kind: 'choice', name: 'pref_quality', value: id }), {
          role: 'radio',
          'aria-checked': String((p.quality || 'original') === id),
          'data-a11y-key': `qradio:${id}`,
          disabled: !!p.saving,
          onKeyDown: ev => {
            let ni = -1
            if (ev.key === 'ArrowRight' || ev.key === 'ArrowDown') ni = (idx + 1) % quals.length
            else if (ev.key === 'ArrowLeft' || ev.key === 'ArrowUp') ni = (idx + quals.length - 1) % quals.length
            if (ni >= 0) {
              ev.preventDefault()
              const nid = quals[ni][0]
              focusAfter(`qradio:${nid}`)
              dispatch({ kind: 'choice', name: 'pref_quality', value: nid })
            }
          },
        }))
      })
      dlg.appendChild(rg)
      dlg.appendChild(makeSelect('Preferred audio', LANG_OPTIONS, p.audio || '', s.choiceOpen === 'pref_audio', 'pref_audio', dispatch, !!p.saving, focusAfter))
      dlg.appendChild(makeSelect('Preferred subtitles', LANG_OPTIONS, p.subtitle || '', s.choiceOpen === 'pref_subtitle', 'pref_subtitle', dispatch, !!p.saving, focusAfter))
      if (p.saveError) dlg.appendChild(el('div', { role: 'alert', text: p.saveError }))
      else if (p.saving) dlg.appendChild(el('div', { role: 'status', text: 'Saving changes…' }))
      else if (p.savedNote) dlg.appendChild(el('div', { role: 'status', text: p.savedNote }))
      dlg.appendChild(btn('Discard changes', () => dispatch({ kind: 'action', name: 'prefs-discard' }), { disabled: !p.dirty || !!p.saving }))
      dlg.appendChild(btn(p.saveError ? 'Retry' : 'Save playback settings', () => dispatch({ kind: 'submit', form: 'preferences' }), {
        disabled: (!p.dirty && !p.saveError) || !!p.saving,
      }))
    } else if (s.category === 'About') {
      const addRow = (k, v) => el('div', { className: 'settings-row' }, [
        el('span', { text: k }),
        el('span', { className: 'settings-row-value', text: v }),
      ])
      dlg.appendChild(addRow('App', s.appVersion || ''))
      dlg.appendChild(addRow('Server', s.serverVersion || 'Unknown'))
    } else if (s.category === 'General') {
      if (s.admin) dlg.appendChild(btn('Rename…', () => dispatch({ kind: 'action', name: 'open-rename' })))
    } else if (s.category === 'Transcoding') {
      const tc = s.transcoding || {}
      dlg.appendChild(btn('Enable transcoding', () => dispatch({ kind: 'toggle', name: 'tc_enabled' }), {
        role: 'switch',
        'aria-checked': String(!!tc.enabled),
        disabled: !!tc.saving,
      }))
      dlg.appendChild(makeSelect('Video encoder', ENCODER_OPTIONS, tc.encoder || 'cpu', s.choiceOpen === 'tc_encoder', 'tc_encoder', dispatch, !!tc.saving, focusAfter))
      dlg.appendChild(btn('Allow software video encoding', () => dispatch({ kind: 'toggle', name: 'tc_sw' }), {
        role: 'switch',
        'aria-checked': String(!!tc.softwareVideo),
        disabled: !!tc.saving,
      }))
      if (tc.saveError) dlg.appendChild(el('div', { role: 'alert', text: tc.saveError }))
      else if (tc.saving) dlg.appendChild(el('div', { role: 'status', text: 'Saving changes…' }))
      else if (tc.savedNote) dlg.appendChild(el('div', { role: 'status', text: tc.savedNote }))
      dlg.appendChild(btn('Discard changes', () => dispatch({ kind: 'action', name: 'tc-discard' }), { disabled: !tc.dirty || !!tc.saving }))
      dlg.appendChild(btn(tc.saveError ? 'Retry' : 'Save transcoding settings', () => dispatch({ kind: 'submit', form: 'transcoding' }), {
        disabled: (!tc.dirty && !tc.saveError) || !!tc.saving,
      }))
    }
  } else if (s.dialog === 'user') {
    const ue = s.userEdit || {}
    const isNew = !ue.id
    if (s.formError) dlg.appendChild(el('div', { role: 'alert', text: s.formError }))
    dlg.appendChild(makeSelect('Role', [['user', 'User'], ['admin', 'Administrator']], ue.role || 'user', s.choiceOpen === 'user_role', 'user_role', dispatch, false, focusAfter))
    if (ue.role !== 'admin') {
      dlg.appendChild(makeSelect('Library access', [['all', 'All libraries'], ['selected', 'Selected libraries']], ue.scope || 'all', s.choiceOpen === 'user_scope', 'user_scope', dispatch, false, focusAfter))
      if (ue.scope === 'selected') {
        const libs = s.adminLibraries || []
        if (s.adminLibrariesError) {
          dlg.appendChild(el('div', { role: 'alert', text: s.adminLibrariesError }))
          dlg.appendChild(btn('Try again', () => dispatch({ kind: 'action', name: 'retry-admin-libs' })))
        } else if (s.adminLibrariesLoading && libs.length === 0) {
          dlg.appendChild(el('p', { text: 'Loading libraries…' }))
        } else if (!libs.length) {
          dlg.appendChild(el('p', { text: 'This server has no libraries yet.' }))
        } else {
          for (const l of libs) {
            dlg.appendChild(el('input', {
              type: 'checkbox',
              'aria-label': l.name,
              checked: (ue.libraryIds || []).includes(l.id) ? true : false,
              onChange: () => dispatch({ kind: 'action', name: 'toggle-user-lib', id: l.id }),
            }))
          }
        }
      }
      if (s.capabilities?.downloads) {
        dlg.appendChild(btn('Can download', () => dispatch({ kind: 'toggle', name: 'user_can_dl' }), {
          role: 'switch', 'aria-checked': String(!!ue.canDownload),
        }))
      }
    }
    if (!isNew) {
      dlg.appendChild(btn('Can sign in', () => dispatch({ kind: 'toggle', name: 'user_active' }), {
        role: 'switch', 'aria-checked': String(!!ue.isActive),
      }))
    }
    const libsReady = ue.role === 'admin' || ue.scope === 'all' || (!s.adminLibrariesLoading && !s.adminLibrariesError && (ue.libraryIds || []).length > 0)
    const valid = isNew
      ? (ue.username || '').trim().length > 0 && (ue.password || '').length >= 6 && libsReady
      : (ue.displayName || '').trim().length > 0 && (!(ue.password || '') || ue.password.length >= 6) && libsReady
    dlg.appendChild(btn('Cancel', () => dispatch({ kind: 'closeDialog' })))
    dlg.appendChild(btn(isNew ? 'Add user' : 'Save changes', () => dispatch({ kind: 'submit', form: 'user' }), { disabled: !valid }))
  } else if (s.dialog === 'folder') {
    const le = s.libraryEdit || {}
    if (s.formError) dlg.appendChild(el('div', { role: 'alert', text: s.formError }))
    dlg.appendChild(el('input', {
      type: 'text',
      'aria-label': 'Folder on the server',
      value: le.folderPath || '',
      'data-a11y-key': 'dlg-folder-path',
      onInput: ev => dispatch({ kind: 'field', name: 'folder_path', value: ev.target.value }),
    }))
    dlg.appendChild(btn('Cancel', () => dispatch({ kind: 'closeDialog' })))
    dlg.appendChild(btn(le.mode === 'create' ? 'Next' : 'Use this folder', () => dispatch({ kind: 'action', name: 'confirm-folder' })))
  } else if (s.dialog === 'library-edit') {
    const le = s.libraryEdit || {}
    if (s.formError) dlg.appendChild(el('div', { role: 'alert', text: s.formError }))
    dlg.appendChild(el('input', {
      type: 'text',
      'aria-label': 'Name',
      value: le.name || '',
      'data-a11y-key': 'dlg-lib-name',
      onInput: ev => dispatch({ kind: 'field', name: 'lib_name', value: ev.target.value }),
    }))
    dlg.appendChild(btn('Cancel', () => dispatch({ kind: 'closeDialog' })))
    dlg.appendChild(btn(le.id ? 'Save library' : 'Create library', () => dispatch({ kind: 'submit', form: 'library-edit' })))
  } else if (s.dialog === 'logout') {
    dlg.appendChild(btn('Sign out', () => dispatch({ kind: 'action', name: 'logout' })))
    dlg.appendChild(btn('Cancel', () => dispatch({ kind: 'closeDialog' })))
  } else if (s.dialog === 'item') {
    const m = s.match || {}
    if (m.kind === 'show') {
      dlg.appendChild(el('div', { role: 'tablist' }, [
        btn('TMDb match', () => dispatch({ kind: 'action', name: 'match-tab', id: 'match' }), { role: 'tab', 'aria-selected': String(m.tab !== 'order') }),
        btn('Episode order', () => dispatch({ kind: 'action', name: 'match-tab', id: 'order' }), { role: 'tab', 'aria-selected': String(m.tab === 'order') }),
      ]))
    }
    if (m.error) {
      dlg.appendChild(el('div', { role: 'alert', text: m.error }))
      if (m.tab === 'order') dlg.appendChild(btn('Retry', () => dispatch({ kind: 'action', name: 'match-retry-orders' })))
    }
    if (m.scanStatus) dlg.appendChild(el('div', { role: 'status', text: m.scanStatus }))
    if (m.tab === 'order') {
      const groups = Array.isArray(m.orders?.groups) ? m.orders.groups : []
      const sel = m.selectedOrder || ''
      const cur = m.currentOrder || ''
      const hasCurInGroups = !cur || groups.some(g => g.id === cur)
      if (!m.error) {
        dlg.appendChild(btn('Default order', () => dispatch({ kind: 'action', name: 'pick-order', id: '' }), {
          'aria-pressed': String(sel === ''),
        }))
        if (!hasCurInGroups && cur) {
          dlg.appendChild(btn('Unavailable (current order)', () => {}, {
            'aria-pressed': String(sel === cur),
            disabled: true,
          }))
        }
        for (const g of groups) {
          const gLbl = [g.name, g.description].filter(Boolean).join(' · ')
          dlg.appendChild(btn(gLbl || g.id, () => dispatch({ kind: 'action', name: 'pick-order', id: g.id }), {
            'aria-pressed': String(sel === g.id),
          }))
        }
      }
      const canSaveOrder = !m.loading && !m.error && sel !== cur && (sel === '' || groups.some(g => g.id === sel))
      dlg.appendChild(btn('Save order', () => dispatch({ kind: 'action', name: 'save-order' }), { disabled: !canSaveOrder }))
    } else {
      dlg.appendChild(el('input', {
        type: 'text',
        'aria-label': 'Title or TMDb ID',
        value: m.query || '',
        'data-a11y-key': 'dlg-match-query',
        onInput: ev => dispatch({ kind: 'field', name: 'match_query', value: ev.target.value }),
      }))
      dlg.appendChild(btn('Search', () => dispatch({ kind: 'submit', form: 'match' }), { disabled: !!m.loading }))
      const cands = Array.isArray(m.results?.candidates) ? m.results.candidates : (Array.isArray(m.results?.results) ? m.results.results : [])
      for (const c of cands) {
        const tid = String(c.tmdbId ?? c.id ?? '')
        const lbl = `${c.title || c.name || ''} TMDb ${tid}`
        dlg.appendChild(btn(lbl, () => dispatch({ kind: 'action', name: 'pick-match', id: tid }), {
          'aria-pressed': String(m.selectedId === tid),
        }))
      }
      dlg.appendChild(btn('Use this match', () => dispatch({ kind: 'action', name: 'apply-match' }), { disabled: !!m.loading || !m.selectedId }))
    }
  }
  return dlg
}

export function createSemanticMirror(baseRoot, overlayRoot, dispatch) {
  let lastKey = ''
  let semanticBase = null
  let semanticOver = null
  let playerMirror = null
  let mode = ''
  let pendingFocusKey = ''
  let lastNavOpen = false
  let lastPath = ''
  let lastGridIds = []
  let autoLoadedCursor = ''
  const scrollByPath = new Map()

  function focusAfter(key) {
    pendingFocusKey = key
  }

  let io = null
  if (typeof IntersectionObserver !== 'undefined') {
    io = new IntersectionObserver(entries => {
      for (const ent of entries) {
        if (ent.isIntersecting) {
          const cur = ent.target.dataset.cursor
          if (cur && cur !== autoLoadedCursor) {
            autoLoadedCursor = cur
            requestAnimationFrame(() => dispatch({ kind: 'action', name: 'load-more', id: cur }))
          }
        }
      }
    }, { rootMargin: '80px' })
  }

  function tryPatchListingInPlace(state, vpWidth) {
    if (mode !== 'workspace' || (state.path !== '/search' && state.section !== 'library')) return false
    const existingGrid = semanticBase?.querySelector('.media-grid')
    const items = state.listing?.items || []
    if (!existingGrid || items.length === 0 || lastGridIds.length === 0) return false
    if (items.length < lastGridIds.length) return false
    for (let i = 0; i < lastGridIds.length; i++) {
      if (items[i]?.id !== lastGridIds[i]) return false
    }
    // Check if watchState or subtitle changed on existing items — if so, do full update
    const br = state.browse || {}
    const isSearch = state.path === '/search'
    const cards = existingGrid.children
    for (let i = 0; i < lastGridIds.length; i++) {
      const it = items[i]
      const card = cards[i]
      if (!card) return false
      const wantWatched = isItemWatched(it)
      const hadWatched = card.dataset.watched === '1'
      if (wantWatched !== hadWatched) return false
    }
    // Append any newly loaded items without detaching existing cards
    for (let i = lastGridIds.length; i < items.length; i++) {
      const it = items[i]
      let sub = ''
      if (!isSearch && br.sort === 'rating') {
        const score = Number(it.communityRating ?? it.rating ?? 0)
        const rTxt = score > 0 ? `★ ${score.toFixed(1)}` : 'Unrated'
        sub = it.year ? `${it.year} · ${rTxt}` : rTxt
      }
      const card = renderMediaCard(it, dispatch, { subtitle: sub, focusAfter })
      card.dataset.watched = isItemWatched(it) ? '1' : '0'
      existingGrid.appendChild(card)
    }
    lastGridIds = items.map(it => it?.id || '')
    const h1 = semanticBase.querySelector('.page-header h1')
    if (h1 && !isSearch) {
      const lib = (state.libraries || []).find(l => l.id === state.library)
      if (lib?.name && h1.textContent !== lib.name) h1.textContent = lib.name
    }
    const sum = semanticBase.querySelector('.results-summary')
    if (sum && isSearch && state.search) {
      sum.textContent = `${items.length}${state.listing?.nextCursor ? '+' : ''} ${items.length === 1 && !state.listing?.nextCursor ? 'result' : 'results'}`
    }
    const page = semanticBase.querySelector('main.page')
    let footer = page?.querySelector('.load-more-footer')
    if (state.listing?.nextCursor) {
      if (!footer && page) {
        footer = el('div', { className: 'load-more-footer' })
        page.appendChild(footer)
      }
      if (footer) {
        footer.replaceChildren()
        if (br.moreError) {
          footer.appendChild(btn('Try again', () => dispatch({ kind: 'action', name: 'load-more', id: state.listing.nextCursor }), { disabled: !!state.moreBusy }))
        } else {
          const sent = el('div', { className: 'load-more-sentinel', 'data-cursor': state.listing.nextCursor }, [
            btn('Load more', () => dispatch({ kind: 'action', name: 'load-more', id: state.listing.nextCursor }), { disabled: !!state.moreBusy }),
          ])
          footer.appendChild(sent)
          if (io) io.observe(sent)
        }
      }
    } else if (footer) {
      footer.remove()
    }
    return true
  }

  return function update(rawJson, vpWidth = window.innerWidth) {
    if (!rawJson) return
    let state
    try { state = JSON.parse(rawJson) } catch { return }
    // Avoid rebuilding the workspace DOM on background watch-socket telemetry when the groups panel is closed
    let keyPayload = rawJson
    if (!state.player?.id && state.menu !== 'groups' && !state.watch?.active && state.watch) {
      const stripped = { ...state, watch: null }
      keyPayload = JSON.stringify(stripped)
    }
    const key = `${vpWidth}|${keyPayload}`
    if (key === lastKey) return
    lastKey = key

    const pathChanged = state.path !== lastPath
    if (semanticBase && lastPath && semanticBase.scrollHeight > semanticBase.clientHeight) {
      scrollByPath.set(lastPath, semanticBase.scrollTop)
    }
    if (lastNavOpen && !state.navOpen && !pathChanged && vpWidth < 768 && !pendingFocusKey) {
      pendingFocusKey = 'open-nav'
    }
    lastNavOpen = !!state.navOpen
    if (pathChanged) {
      lastPath = state.path
      autoLoadedCursor = ''
      lastGridIds = []
    }

    if (!semanticBase) {
      semanticBase = document.createElement('div')
      semanticBase.dataset.lumenSemantic = 'base'
      baseRoot.appendChild(semanticBase)
    }
    if (!semanticOver) {
      semanticOver = document.createElement('div')
      semanticOver.dataset.lumenSemantic = 'overlay'
      overlayRoot.appendChild(semanticOver)
    }

    const prevScroll = (pathChanged || lastGridIds.length === 0) ? (scrollByPath.get(state.path) || 0) : semanticBase.scrollTop
    const prevActive = document.activeElement
    const activeKey = pendingFocusKey || prevActive?.dataset?.a11yKey || ''
    const prevRole = (!activeKey && prevActive && (semanticBase.contains(prevActive) || semanticOver.contains(prevActive)))
      ? { tag: prevActive.tagName, role: prevActive.getAttribute('role') || '', label: prevActive.getAttribute('aria-label') || '', text: prevActive.textContent || '' }
      : null
    pendingFocusKey = ''

    if (io) io.disconnect()

    if (state.phase !== 'ready') {
      mode = 'connect'
      playerMirror = null
      lastGridIds = []
      semanticBase.replaceChildren(renderConnectMirror(state, dispatch))
    } else if (state.player?.id) {
      if (mode !== 'player' || !playerMirror) {
        mode = 'player'
        playerMirror = createPlayerMirror(dispatch)
        semanticBase.replaceChildren(playerMirror.region)
      }
      lastGridIds = []
      playerMirror.update(state)
    } else {
      if (!pathChanged && !state.menu && !state.choiceOpen && !state.dialog && tryPatchListingInPlace(state, vpWidth)) {
        // Patched in place without detaching cards
      } else {
        mode = 'workspace'
        playerMirror = null
        autoLoadedCursor = ''
        semanticBase.replaceChildren(renderWorkspaceMirror(state, dispatch, vpWidth, focusAfter))
        const grid = semanticBase.querySelector('.media-grid')
        const items = state.listing?.items || []
        if (grid && items.length) {
          lastGridIds = items.map(it => it?.id || '')
          for (let i = 0; i < grid.children.length && i < items.length; i++) {
            grid.children[i].dataset.watched = isItemWatched(items[i]) ? '1' : '0'
          }
        } else {
          lastGridIds = []
        }
        semanticBase.scrollTop = prevScroll
        if (io) {
          const sent = semanticBase.querySelector('.load-more-sentinel')
          if (sent) io.observe(sent)
        }
      }
    }

    semanticOver.replaceChildren()
    const dlg = renderDialogMirror(state, dispatch, focusAfter)
    if (dlg) semanticOver.appendChild(dlg)

    if (activeKey && mode !== 'player') {
      const target = semanticOver.querySelector(`[data-a11y-key="${activeKey}"]`) || semanticBase.querySelector(`[data-a11y-key="${activeKey}"]`)
      if (target && document.activeElement !== target) {
        target.focus({ preventScroll: true })
      }
    } else if (prevRole && mode !== 'player') {
      const pool = Array.from(semanticOver.querySelectorAll(prevRole.tag)).concat(Array.from(semanticBase.querySelectorAll(prevRole.tag)))
      const match = pool.find(n =>
        (n.getAttribute('role') || '') === prevRole.role &&
        (n.getAttribute('aria-label') || '') === prevRole.label &&
        (n.textContent || '') === prevRole.text,
      )
      if (match && document.activeElement !== match) match.focus({ preventScroll: true })
    }
  }
}
