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
    'data-a11y-key': `nav:${path}`,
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
    'data-control-label': label,
    ...extra,
    onClick,
  })
}

function segmented(key, label, options, selected, pick, focusAfter) {
  const list = el('div', { role: 'tablist', 'aria-label': label })
  const n = options.length
  options.forEach(([id, name], i) => {
    const target = key + ':' + i
    const tab = btn(name, () => {
      focusAfter(target)
      pick(id)
    }, {
      role: 'tab',
      tabindex: id === selected ? 0 : -1,
      'aria-selected': String(id === selected),
      'data-a11y-key': target,
      onKeyDown: ev => {
        let next
        if (ev.key === 'ArrowRight') next = (i + 1) % n
        else if (ev.key === 'ArrowLeft') next = (i + n - 1) % n
        else if (ev.key === 'Home') next = 0
        else if (ev.key === 'End') next = n - 1
        else return
        ev.preventDefault()
        list.children[next].focus()
      },
    })
    tab.addEventListener('focus', () => {
      for (const t of list.children) t.tabIndex = t === tab ? 0 : -1
    })
    list.appendChild(tab)
  })
  return list
}

function pageAction(label, dispatch, name, id = '', disabled = false) {
  const target = 'page:' + name + (id ? ':' + id : '')
  return btn(label, () => dispatch({ kind: 'action', name, id }), { 'data-page-control': target, disabled })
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

function popupButton(label, toggle, attrs) {
  let handledDown = false
  const trigger = btn(label, ev => {
    if (handledDown) { handledDown = false; return }
    if (ev.detail === 0 || ev.pointerType !== 'mouse') toggle()
  }, attrs)
  trigger.addEventListener('pointerdown', ev => {
    if (trigger.disabled || ev.pointerType !== 'mouse' || ev.button !== 0 || ev.ctrlKey) return
    handledDown = true
    ev.preventDefault()
    ev.stopPropagation()
    toggle()
  })
  return trigger
}

function makeSelect(label, options, currentVal, isOpen, choiceId, dispatch, disabled = false, focusAfter = null) {
  const cur = options.find(([v]) => v === currentVal) || options[0]
  const curText = choiceId === 'browse_genre' && currentVal === 'all' ? 'Select an option' : cur?.[1] || ''
  const wrap = el('div', { className: 'a11y-select' })
  const toggle = () => {
    if (focusAfter) focusAfter(isOpen ? `sel:${choiceId}` : `opt:${choiceId}:${cur?.[0] ?? ''}`)
    dispatch({ kind: 'menu', name: 'choice', id: choiceId })
  }
  function typeChoice(ev) {
    if (ev.ctrlKey || ev.metaKey || ev.altKey || ev.key.length !== 1 || ev.key === ' ') return
    ev.preventDefault()
    ev.stopPropagation()
    dispatch({
      kind: 'typeChoice', name: choiceId, text: ev.key, current: cur?.[0], time: Math.floor(ev.timeStamp),
      labels: options.map(o => o[1]), values: options.map(o => o[0]),
    })
  }
  const trigger = popupButton(curText, toggle, {
    role: 'combobox',
    'aria-label': label,
    'aria-expanded': String(!!isOpen),
    disabled,
    'data-a11y-key': `sel:${choiceId}`,
    onKeyDown: ev => {
      if (['Enter', ' ', 'ArrowDown', 'ArrowUp'].includes(ev.key)) {
        ev.preventDefault()
        ev.stopPropagation()
        if (!isOpen) toggle()
      } else typeChoice(ev)
    },
  })
  wrap.appendChild(trigger)
  if (isOpen) {
    const lb = el('div', { role: 'listbox', tabIndex: -1, 'aria-label': label })
    // WebKit sends a pointermove when scrolling changes the option under a stationary mouse.
    lb.addEventListener('pointermove', ev => {
      if (ev.pointerType === 'mouse' && !ev.buttons && ev.movementX === 0 && ev.movementY === 0) ev.stopPropagation()
    })
    lb.addEventListener('keydown', ev => {
      const idx = Array.prototype.indexOf.call(lb.children, ev.target)
      const last = options.length - 1
      let next
      if (ev.key === 'ArrowDown') next = Math.min(idx + 1, last)
      else if (ev.key === 'ArrowUp') next = idx < 0 ? last : Math.max(idx - 1, 0)
      else if (ev.key === 'Home') next = 0
      else if (ev.key === 'End') next = last
      else if (ev.key === 'Escape' || ev.key === 'Tab') {
        if (ev.key === 'Escape') ev.preventDefault()
        if (ev.key !== 'Tab' || !lb.closest('[aria-modal=true]')) ev.stopPropagation()
        if (focusAfter) focusAfter(`sel:${choiceId}`)
        dispatch({ kind: 'escape' })
        return
      } else if (ev.key === 'Enter' || ev.key === ' ') {
        ev.preventDefault()
        ev.stopPropagation()
        if (idx >= 0) lb.children[idx].click()
        return
      } else return typeChoice(ev)
      ev.preventDefault()
      ev.stopPropagation()
      lb.children[next]?.focus({ preventScroll: true })
      dispatch({ kind: 'highlightChoice', index: next })
    })
    options.forEach(([val, lbl]) => {
      const opt = btn(lbl, () => {
        if (focusAfter) focusAfter(`sel:${choiceId}`)
        dispatch({ kind: 'choice', name: choiceId, value: val })
      }, {
        role: 'option',
        tabIndex: -1,
        'aria-selected': String(val === currentVal),
        'data-a11y-key': `opt:${choiceId}:${val}`,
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
  const drawer = !!opts.drawer
  const play = () => dispatch({ kind: 'action', name: drawer ? 'player-episode' : 'play-card', id })
  const watched = isItemWatched(item)
  const children = [
    el('button', {
      type: 'button',
      className: 'media-card-open',
      'aria-label': drawer && item.subtitle ? `${title} ${item.subtitle}` : title,
      onClick: drawer ? play : () => dispatch({ kind: 'nav', path: itemRoute(item) }),
    }, [el('span', { className: 'media-card-title', text: title })]),
  ]
  if (opts.subtitle) {
    children.push(el('span', { className: 'media-card-sub', text: opts.subtitle }))
  }
  if (!drawer && (kind === 'movie' || kind === 'episode' || kind === 'season')) {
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
  children.push(btn(`Play ${title}`, play, {
    className: 'media-card-play',
    'aria-label': `Play ${title}`,
  }))
  if (opts.remaining) {
    children.push(el('span', { text: opts.remaining }))
  }
  return el('article', {
    className: 'media-card', 'aria-current': opts.current ? 'true' : undefined,
    'data-media-path': drawer ? `episode:${id}` : itemRoute(item),
    'data-landscape': String(drawer || kind === 'episode'), 'data-hide': String(!!opts.allowHide),
  }, children)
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

function watchPanelKey(s) {
  if (s.menu !== 'groups') return null
  const w = s.watch
  // Playback and buffer updates must not replace a pressed Leave button.
  return w?.active ? [w.active.id, w.active.name, w.connected, w.error] : w
}

function renderWatchPanel(s, dispatch) {
  if (s.menu !== 'groups') return null
  const w = s.watch || {}
  const panel = el('div', { className: 'watch-group-popover', role: 'dialog', 'aria-label': 'Watch together' })
  if (w.error) panel.appendChild(el('div', { role: 'alert', text: w.error }))
  if (w.active) {
    panel.appendChild(el('h3', { text: w.active.name || 'Watch together' }))
    panel.appendChild(btn('Leave', () => dispatch({ kind: 'action', name: 'watch-leave' }), { disabled: !w.connected }))
  } else if (w.mode === 'create') {
    panel.appendChild(btn('Cancel', () => dispatch({ kind: 'action', name: 'watch-mode-list' })))
    panel.appendChild(btn('Create group', () => dispatch({ kind: 'submit', form: 'watch-create' }), { disabled: !w.canCreate }))
  } else {
    for (const g of w.groups || []) {
      panel.appendChild(btn(`${g.name} Join`, () => dispatch({
        kind: 'action', name: g.hasPassword ? 'watch-unlock' : 'watch-join', id: g.id,
      }), { disabled: !w.connected, 'data-a11y-key': 'watch-join:' + g.id }))
      if (w.unlocking === g.id) {
        panel.appendChild(btn('Join', () => dispatch({ kind: 'submit', form: 'watch-join-pw' }), { disabled: !w.canJoin }))
      }
    }
    panel.appendChild(btn('New group', () => dispatch({ kind: 'action', name: 'watch-mode-create' }), { disabled: !w.connected }))
  }
  return panel
}

function sliderKey(ev, value, max, horizontal, change) {
  if (ev.altKey || ev.metaKey || ev.ctrlKey) return
  const arrow = ev.shiftKey ? 10 : 1
  let next
  switch (ev.key) {
    case 'Home': next = 0; break
    case 'End': next = max; break
    case 'ArrowLeft': next = value - (ev.shiftKey ? 10 : horizontal); break
    case 'ArrowRight': next = value + (ev.shiftKey ? 10 : horizontal); break
    case 'ArrowDown': next = Math.round(value - arrow); break
    case 'ArrowUp': next = Math.round(value + arrow); break
    case 'PageDown': next = Math.round(value - 10); break
    case 'PageUp': next = Math.round(value + 10); break
    default: return
  }
  ev.preventDefault()
  change(Math.max(0, Math.min(max, next)))
}

function createPlayerMirror(dispatch, focusAfter, scrollTo) {
  let latest = null
  let focusCurrent = false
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
    step: '1',
    value: '0',
    'aria-label': 'Playback position',
    'aria-valuenow': '0',
  })
  posInput.addEventListener('input', ev => {
    dispatch({ kind: 'seek', seconds: Number(ev.target.value) })
  })
  posInput.addEventListener('keydown', ev => {
    const p = latest?.player || {}
    sliderKey(ev, Number(p.position || 0), Number(p.duration || 0), 10,
      seconds => dispatch({ kind: 'seek', seconds }))
  })

  const sliderCtrl = el('div', {
    className: 'media-slider-control',
    'data-control-label': 'Playback position',
  }, [sliderIndicator, sliderThumb, posInput])

  const volInput = el('input', {
    type: 'range',
    min: '0',
    max: '100',
    step: '1',
    value: '100',
    'aria-label': 'Volume',
    'data-control-label': 'Volume',
  })
  const onVolChange = ev => dispatch({ kind: 'volume', volume: Number(ev.target.value) })
  volInput.addEventListener('input', onVolChange)
  volInput.addEventListener('change', onVolChange)
  volInput.addEventListener('keydown', ev => {
    const p = latest?.player || {}
    sliderKey(ev, Math.round(p.volume ?? 100), 100, 1,
      volume => dispatch({ kind: 'volume', volume }))
  })

  const timeToggleBtn = btn('0:00', () => dispatch({ kind: 'action', name: 'player-toggle-time' }), { 'data-a11y-key': 'pl-time', 'aria-label': 'Show total duration' })
  const endsAtEl = el('span', { className: 'media-player-ends-at' })
  const timeline = el('div', { className: 'media-player-timeline' }, [
    timeEl,
    sliderCtrl,
    timeToggleBtn,
    endsAtEl,
  ])
  function transportButton(key, name, label, episode) {
    return btn(label, () => dispatch({
      kind: 'action', name, id: episode ? latest.player[episode]?.id || '' : '',
    }), { 'data-a11y-key': key, 'aria-label': label })
  }
  function showAfter(button, previous, visible) {
    if (visible && !button.parentNode) previous.after(button)
    else if (!visible && button.parentNode) button.remove()
  }
  function labelButton(button, label) {
    if (button.textContent === label) return
    button.textContent = label
    button.dataset.controlLabel = label
    button.setAttribute('aria-label', label)
  }

  const upNextTitle = el('strong')
  const countdown = el('span')
  const upNext = el('aside', { className: 'media-player-up-next', 'aria-label': 'Up next', 'data-a11y-key': 'pl-up-next' }, [
    upNextTitle,
    transportButton('pl-start-now', 'player-episode', 'Start now', 'nextEpisode'),
    countdown,
  ])
  const previous = transportButton('pl-prev_ep', 'player-prev', 'Previous', 'prevEpisode')
  const prevChapter = transportButton('pl-prev_ch', 'player-prev-chapter', 'Previous chapter')
  const playPause = transportButton('pl-play_pause', 'player-play-pause', 'Resume playback')
  const nextChapter = transportButton('pl-next_ch', 'player-next-chapter', 'Next chapter')
  const nextEpisode = transportButton('pl-next_ep', 'player-episode', 'Next episode', 'nextEpisode')
  const mute = transportButton('pl-mute', 'player-mute', 'Mute')
  const transportHost = el('div', { className: 'media-player-transport' }, [previous, playPause, mute])
  const settings = btn('Playback settings', () => dispatch({ kind: 'action', name: 'player-settings' }), {
    'data-a11y-key': 'pl-cfg', 'aria-label': 'Playback settings',
  })
  const fullscreen = btn('Enter fullscreen', () => dispatch({ kind: 'action', name: 'player-fullscreen' }), {
    'data-a11y-key': 'pl-fs', 'aria-label': 'Enter fullscreen',
  })
  const rightHost = el('div', { className: 'media-player-right' }, [settings, fullscreen])
  const consoleEl = el('div', { className: 'media-player-console' }, [
    timeline,
    transportHost,
    volInput,
    rightHost,
  ])
  const copyInfo = btn('', () => dispatch({ kind: 'action', name: 'player-copy-info' }), { 'data-a11y-key': 'pl-copy-info' })
  const infoRows = el('div', { className: 'playback-report', 'data-a11y-key': 'pl-info-report' })
  const infoPanel = el('aside', { className: 'media-player-info', 'data-a11y-key': 'pl-info-panel', 'aria-label': 'Playback info' }, [
    infoRows,
    copyInfo,
    btn('Close playback info', () => dispatch({ kind: 'action', name: 'player-toggle-info' }), { 'data-a11y-key': 'pl-close-info', 'aria-label': 'Close playback info' }),
  ])
  let infoLabels = ''
  let infoValues = []
  function updateReport(sections) {
    // Keep selections in unrelated rows intact when live counters change.
    const labels = JSON.stringify(sections.map(s => [s.title, ...s.rows.map(([k]) => k)]))
    if (labels !== infoLabels) {
      infoLabels = labels
      infoRows.replaceChildren(el('strong', { text: 'Playback info' }), ...sections.map(s => el('section', {}, [
        el('h2', { text: s.title }),
        el('dl', {}, s.rows.map(([k]) => el('div', {}, [el('dt', { text: k }), el('dd')]))),
      ])))
      infoValues = infoRows.querySelectorAll('dd')
    }
    let i = 0
    for (const section of sections) {
      for (const [, value] of section.rows) {
        const cell = infoValues[i++]
        if (cell.textContent !== value) cell.textContent = value
      }
    }
  }
  const panelsHost = el('div', { className: 'media-player-panels' })
  region.append(artHost, header, statusHost, consoleEl, panelsHost)

  let lastHeaderKey = ''
  let lastStatusKey = ''
  let lastPanelsKey = ''
  const qualityValue = el('span', { className: 'media-player-quality-value' })

  function update(s) {
    latest = s
    const p = s.player || {}
    const status = p.error ? 'error' : p.blocked ? 'blocked' : !p.ready ? 'loading' : p.buffering ? 'buffering' : 'ready'
    const inactive = status === 'loading' || status === 'error'
    const visible = p.controlsVisible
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
      header.replaceChildren(...[
        btn('Back', () => dispatch({ kind: 'action', name: 'player-back' }), { 'data-a11y-key': 'pl-back', 'aria-label': 'Back' }),
        !p.headerPending ? el('div', { className: 'media-player-title' }, [
          el('h1', { text: p.title || '' }),
          p.subtitle ? el('p', { text: p.subtitle }) : null,
        ]) : null,
        s.capabilities?.watchGroups ? btn(
          wgActive ? `${wgActive.name}, ${wgLen} people` : 'Watch together',
          () => dispatch({ kind: 'menu', name: 'groups' }),
          { 'data-a11y-key': 'pl-wg', className: `watch-group-trigger${wgActive ? ' is-active' : ''}` },
        ) : null,
        !p.headerPending && p.hasEpisodes ? btn('Episodes', ev => {
          focusCurrent = ev.detail === 0
          dispatch({ kind: 'action', name: 'player-drawer' })
        }, { 'aria-label': 'Episodes', 'aria-controls': 'episodes', 'data-a11y-key': 'pl-episodes' }) : null,
      ].filter(Boolean))
    }

    const statusKey = status + (p.error || '')
    if (statusKey !== lastStatusKey) {
      lastStatusKey = statusKey
      statusHost.replaceChildren()
      if (p.error) {
        statusHost.appendChild(el('div', { role: 'alert' }, [
          el('h2', { text: 'Playback failed' }),
          el('p', { text: p.error }),
          btn('Try again', () => dispatch({ kind: 'action', name: 'player-retry' })),
        ]))
      } else if (status === 'loading') {
        statusHost.appendChild(el('span', { role: 'status', text: 'Starting playback…' }))
      } else if (p.blocked) {
        statusHost.appendChild(btn('Play', () => dispatch({ kind: 'action', name: 'player-play-pause' })))
      }
    }

    const dur = Number(p.duration || 0)
    const pos = inactive ? 0 : Number(p.position || 0)
    posInput.disabled = inactive || dur <= 0
    volInput.disabled = inactive
    timeToggleBtn.disabled = dur <= 0
    timeEl.textContent = fmtClock(pos)
    const maxStr = String(Math.max(dur, 1))
    if (posInput.max !== maxStr) posInput.max = maxStr
    posInput.value = String(pos)
    const nowStr = String(pos)
    if (posInput.getAttribute('aria-valuenow') !== nowStr) posInput.setAttribute('aria-valuenow', nowStr)
    const pct = dur > 0 ? Math.max(0, Math.min(100, (pos / dur) * 100)) : 0
    sliderIndicator.style.width = `${pct}%`
    sliderThumb.style.left = `${pct}%`
    const timeBtnLabel = p.showRemaining ? 'Show total duration' : 'Show remaining time'
    timeToggleBtn.setAttribute('aria-label', timeBtnLabel)
    // WebKit cancels a held click if the ticking clock replaces the pressed text node.
    const timeLabel = dur <= 0 ? '--:--' : p.showRemaining ? `-${fmtClock(Math.max(0, dur - pos))}` : fmtClock(dur)
    if (timeToggleBtn.firstChild.data !== timeLabel) timeToggleBtn.firstChild.data = timeLabel
    endsAtEl.textContent = !inactive && dur > 0 ? fmtEndsAt(Math.max(0, dur - pos)) : ''

    const volVal = String(Math.round(p.volume ?? 100))
    if (volInput.value !== volVal) volInput.value = volVal
    if (volInput.getAttribute('aria-valuenow') !== volVal) volInput.setAttribute('aria-valuenow', volVal)

    const chs = p.chapters || []
    const hasChapters = chs.length > 1
    const hasNextCh = hasChapters && chs.some(c => Number(c.startSeconds || 0) > pos + 1.0)
    const hasPrevCh = hasChapters && (pos > 3.0 || chs.some(c => Number(c.startSeconds || 0) < pos - 3.0))
    showAfter(prevChapter, previous, hasChapters)
    showAfter(nextChapter, playPause, hasChapters)
    showAfter(infoPanel, statusHost, p.infoOpen)
    showAfter(upNext, p.infoOpen ? infoPanel : statusHost, !!p.upNext)
    if (p.upNext) {
      if (upNextTitle.textContent !== p.nextEpisode.title) upNextTitle.textContent = p.nextEpisode.title
      if (countdown.textContent !== p.upNext) countdown.textContent = p.upNext
    }
    showAfter(nextEpisode, hasChapters ? nextChapter : playPause, !p.headerPending && p.nextEpisode?.id)
    prevChapter.disabled = inactive || !hasPrevCh
    nextChapter.disabled = inactive || !hasNextCh
    previous.disabled = playPause.disabled = nextEpisode.disabled = mute.disabled = inactive
    labelButton(playPause, inactive || p.paused ? 'Resume playback' : 'Pause playback')
    labelButton(mute, p.muted || p.volume <= 0 ? 'Unmute' : 'Mute')

    settings.setAttribute('aria-expanded', String(!!p.settingsOpen))
    labelButton(fullscreen, p.fullscreen ? 'Exit fullscreen' : 'Enter fullscreen')

    if (p.infoOpen) {
      labelButton(copyInfo, p.infoCopy)
      updateReport(p.infoSections)
    }

    if (qualityValue.textContent !== p.qualityLabel) qualityValue.textContent = p.qualityLabel
    const panelsKey = JSON.stringify({
      inactive, so: p.settingsOpen, qm: p.qualityMenuOpen, q: p.quality,
      co: s.choiceOpen, sb: p.subtitleBusy, tme: p.trackMemoryError, tw: p.trackWarning, tn: p.trackNotice, su: p.subtitlesUnavailable,
      aid: p.audioId, subid: p.subtitleId, menu: s.menu,
      audio: p.audioOptions, subtitles: p.subtitleOptions,
      choices: p.qualityMenuOpen ? p.qualityChoices : p.qualityChoices.length > 0,
      w: watchPanelKey(s),
      dr: p.drawerOpen, dsid: p.drawerSeasonId, seasons: p.drawerOpen ? p.seasons : null,
      drawerError: p.drawerError, drawerLoading: p.drawerLoading,
      eps: p.drawerOpen ? p.episodeGroups : null, pid: p.id,
    })
    if (panelsKey !== lastPanelsKey) {
      lastPanelsKey = panelsKey
      const opener = header.querySelector('[data-a11y-key="pl-episodes"]')
      opener?.setAttribute('aria-expanded', String(!!p.drawerOpen))
      const returnFocus = !p.drawerOpen && panelsHost.querySelector('.show-drawer:focus-within')
      panelsHost.replaceChildren()
      if (returnFocus) opener?.focus({ preventScroll: true })
      const wgPanel = renderWatchPanel(s, dispatch)
      if (wgPanel) panelsHost.appendChild(wgPanel)

      if (p.settingsOpen) {
        const panel = el('div', { className: 'media-player-settings-panel' })
        if (p.qualityMenuOpen) {
          panel.appendChild(btn('Back to settings', () => dispatch({ kind: 'action', name: 'player-quality-close' }), { 'aria-label': 'Back to settings', 'data-a11y-key': 'player-quality-close' }))
          const menu = el('div', { role: 'menu', 'aria-label': 'Quality' })
          for (const { id, label, detail, mayBuffer } of p.qualityChoices) {
            const lbl = [label, detail, mayBuffer && 'May buffer'].filter(Boolean).join(' · ')
            menu.appendChild(btn(lbl, () => dispatch({ kind: 'action', name: 'player-quality', id }), {
              role: 'menuitemradio',
              'data-a11y-key': `quality:${id}`,
              'aria-checked': String((p.quality || 'original') === id),
            }))
          }
          panel.appendChild(menu)
        } else {
          if (p.qualityChoices.length) panel.appendChild(el('button', {
            type: 'button',
            className: 'media-player-quality-row',
            'data-a11y-key': 'pl-quality',
            onClick: () => dispatch({ kind: 'action', name: 'player-quality-open' }),
          }, [
            el('span', { text: 'Quality' }),
            qualityValue,
          ]))
          const warning = p.trackWarning || p.trackNotice
          if (warning) panel.appendChild(el('div', { role: p.trackWarning ? 'alert' : 'note', text: warning }))
          const audio = p.audioOptions, subtitles = p.subtitleOptions
          if (audio.length) {
            panel.appendChild(makeSelect('Audio track', audio, p.audioId || audio[0][0],
              s.choiceOpen === 'pl_audio', 'pl_audio', dispatch, inactive, focusAfter))
          }
          if (subtitles.length) {
            const select = makeSelect('Subtitles', subtitles, p.subtitleId || '',
              s.choiceOpen === 'pl_sub', 'pl_sub', dispatch, inactive, focusAfter)
            if (p.subtitleBusy) select.firstElementChild.setAttribute('aria-busy', 'true')
            panel.appendChild(select)
          }
          if (!audio.length && !subtitles.length && !warning) {
            panel.appendChild(el('p', { text: 'This file has no alternate audio or subtitle tracks.' }))
          }
          if (s.capabilities?.trackMemory && !s.offline) {
            const reset = (id, name) => btn(name, () => dispatch({ kind: 'action', name: 'player-reset-track', id }),
              { 'data-a11y-key': `player-reset-${id}`, disabled: inactive })
            if (!audio.length) panel.appendChild(reset('audio', 'Audio: Use my settings'))
            if (p.subtitlesUnavailable) panel.appendChild(reset('subtitle', 'Subtitles: Use my settings'))
          }
          if (p.trackMemoryError) {
            panel.appendChild(el('div', { role: 'alert', text: p.trackMemoryError }))
            panel.appendChild(btn('Retry saving choice', () => dispatch({ kind: 'action', name: 'player-retry-track-save' })))
          }
          panel.appendChild(btn('Playback info', () => dispatch({ kind: 'action', name: 'player-toggle-info' }), { 'data-a11y-key': 'pl-info' }))
        }
        panelsHost.appendChild(panel)
      }

      if (p.drawerOpen) {
        const seasons = p.seasons || []
        const seasonOpts = seasons.map(se => [se.id, se.title || `Season ${se.indexNumber || ''}`])
        const drawer = el('aside', { className: 'show-drawer', 'aria-label': 'Episodes', id: 'episodes' }, [
          btn('Close episodes', () => dispatch({ kind: 'action', name: 'player-drawer' }), { 'data-a11y-key': 'player-drawer' }),
          seasonOpts.length ? makeSelect('Season', seasonOpts, p.drawerSeasonId || seasonOpts[0][0], s.choiceOpen === 'pl_season', 'pl_season', dispatch, false, focusAfter) : null,
          p.drawerError ? el('div', { role: 'alert' }, [
            el('span', { text: p.drawerError }),
            btn('Try again', () => dispatch({ kind: 'action', name: 'player-retry-episodes' })),
          ]) : p.drawerLoading ? el('div', { role: 'status', text: 'Loading episodes…' }) : null,
          el('div', {
            className: 'show-drawer-body',
            'data-a11y-key': 'pl-episode-list',
          }, [el('div', { className: 'media-grid' }, p.episodeGroups.map((group, i) =>
            el('section', { className: 'show-drawer-season' }, [
              group.title ? el('h3', { text: group.title, 'data-page-control': 'episode:heading-' + i }) : null,
              ...group.episodes.map(ep => renderMediaCard(ep, dispatch, {
                drawer: true, current: ep.id === p.id, subtitle: ep.subtitle,
              })),
            ])
          ))]),
        ])
        panelsHost.append(el('div', { className: 'show-drawer-scrim', 'aria-hidden': 'true' }), drawer)
      }
    }
  }

  function positionDrawer(layout, blocked) {
    const body = panelsHost.querySelector('.show-drawer-body[data-aligned]')
    if (!body) return
    positionMedia(body, layout, blocked)
    observeScroll(body, scrollTo)
    if (focusCurrent) {
      const current = body.querySelector('[aria-current=true][data-positioned] .media-card-open')
      if (current) {
        focusCurrent = false
        current.focus({ preventScroll: true })
      }
    }
  }

  return { region, update, positionDrawer }
}

function libraryLinks(libraries, dispatch) {
  return (libraries || []).map(l => link(l.name, `/library/${l.id}`, dispatch))
}

function renderWorkspaceShell(s, dispatch, vpWidth, focusAfter) {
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
      el('div', { 'data-library-links': '' }, libraryLinks(s.libraries, dispatch)),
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
    shell.appendChild(popupButton(wgLabel, () => dispatch({ kind: 'menu', name: 'groups' }), {
      'data-a11y-key': 'groups', className: `watch-group-trigger${s.watch?.active ? ' is-active' : ''}`,
    }))
    const wgPanel = renderWatchPanel(s, dispatch)
    if (wgPanel) shell.appendChild(wgPanel)
  }

  shell.appendChild(popupButton(s.username || 'Account', () => dispatch({ kind: 'menu', name: 'account' }), { 'data-a11y-key': 'account', className: 'account-trigger' }))
  if (s.menu === 'account') {
    shell.appendChild(el('div', { role: 'menu' }, [
      btn('Settings', () => dispatch({ kind: 'action', name: 'open-settings' }), { 'data-a11y-key': 'open-settings', role: 'menuitem' }),
      btn(`Sign out of ${s.serverName}…`, () => dispatch({ kind: 'action', name: 'sign-out' }), { 'data-a11y-key': 'sign-out', role: 'menuitem' }),
    ]))
  }

  return shell
}

function updateHealthPage(page, s) {
  const h = s.adminHealth || {}
  const validHealth = Array.isArray(h.folders) && !s.healthError
  page.querySelector('[data-health-refresh]').disabled = !!s.healthBusy
  page.querySelector('[data-health-jobs]').hidden = !validHealth
  const details = page.querySelector('[data-health-details]')
  details.replaceChildren()
  if (!validHealth) {
    if (s.healthError || Object.keys(h).length > 0) {
      details.appendChild(el('div', { role: 'status', text: 'Server health unavailable' }))
    }
  } else {
    details.appendChild(el('section', { role: 'region', 'aria-label': 'Library folders' }, h.folders.map(f => {
      const status = !f.enabled ? 'Disabled' : f.isAvailable ? 'Available' : fmtRootReason(f.unavailableReason)
      return el('div', { className: 'folder-row' }, [
        el('span', { text: f.library || f.libraryName || '' }),
        el('span', { text: f.path || '' }),
        el('span', { text: status }),
      ])
    })))
    const sessions = h.playback || h.activePlayback || []
    details.appendChild(el('section', { role: 'region', 'aria-label': 'Active playback' }, sessions.length
      ? sessions.map(p => el('div', {}, [el('span', { text: `${p.title || ''} ${p.displayName || p.username || ''} ${p.state || ''}` })]))
      : [el('p', { text: 'No active playback sessions.' })]))
    const devices = h.devices || h.connectedDevices || []
    details.appendChild(el('section', { role: 'region', 'aria-label': 'Connected devices' }, devices.length
      ? devices.map(device => el('div', {}, [
          el('strong', { text: device.device || device.deviceName }),
          el('span', { text: [device.viewer || device.displayName || device.username, device.platform].filter(Boolean).join(' · ') }),
          el('span', { text: 'Connected' }),
        ]))
      : [el('p', { text: 'No devices connected.' })]))
  }
}

function renderLibraryList(s, dispatch, list = el('div', { 'data-admin-libraries': '' })) {
  const q = (s.libraryFilter || '').trim().toLowerCase()
  const allLibs = (s.adminLibraries || []).filter(l => !q || (l.name || '').toLowerCase().includes(q))
  const off = Number(s.libraryOffset || 0)
  const pageLibs = allLibs.slice(off, off + 20)
  const pageKey = JSON.stringify([off, allLibs.length, pageLibs.map(lib => lib.id)])
  if (list.pageKey !== pageKey) {
    list.pageKey = pageKey
    list.replaceChildren()
    if (allLibs.length > 20) {
      list.appendChild(pageAction('Previous libraries', dispatch, 'libs-prev', '', off <= 0))
      list.appendChild(pageAction('Next libraries', dispatch, 'libs-next', '', off + 20 >= allLibs.length))
    }
  }
  // A different library's roots can arrive while a folder button is pressed.
  const cards = list.querySelectorAll('article')
  for (const [index, lib] of pageLibs.entries()) {
    const roots = s.libraryRoots?.[lib.id]
    const rootErr = s.libraryRootsErr?.[lib.id]
    const scan = (s.scans || []).find(sc => sc.libraryId === lib.id)
    const expanded = s.menu === 'lib-more' && s.menuId === lib.id
    const cardKey = JSON.stringify([lib.name, lib.isEnabled, roots, rootErr, scan?.status, scan?.summary, expanded])
    if (cards[index]?.cardKey === cardKey) continue
    const cardChildren = [
      el('h2', { text: lib.name }),
      pageAction(scan?.status === 'running' ? 'Scanning…' : 'Scan', dispatch, 'scan-library', lib.id,
        !lib.isEnabled || !roots?.length || scan?.status === 'running'),
      popupButton('More options for ' + lib.name, () => dispatch({ kind: 'menu', name: 'lib-more', id: lib.id }), {
        'data-page-control': 'page:lib-more:' + lib.id, 'aria-haspopup': 'menu', 'aria-expanded': String(expanded),
      }),
    ]
    if (scan?.summary) cardChildren.push(el('div', { role: 'status', text: scan.summary }))
    if (rootErr) {
      cardChildren.push(el('div', { role: 'alert', text: rootErr }))
      cardChildren.push(pageAction('Retry', dispatch, 'retry-roots', lib.id))
    } else if (Array.isArray(roots)) {
      if (roots.length === 0) {
        cardChildren.push(pageAction('Choose folder…', dispatch, 'add-root', lib.id, !lib.isEnabled))
      } else {
        for (const rt of roots) {
          const st = rt.isAvailable === false ? fmtRootReason(rt.unavailableReason) : ''
          cardChildren.push(el('div', { className: 'folder-row' }, [
            el('span', { text: rt.path || '' }),
            st ? el('span', { text: st }) : null,
            pageAction('Change ' + lib.name + ' folder', dispatch, 'replace-root', lib.id + ':' + rt.id),
            pageAction('Remove ' + rt.path, dispatch, 'remove-root', lib.id + ':' + rt.id, roots.length <= 1),
          ]))
        }
      }
    }
    if (roots?.length) cardChildren.push(pageAction('Add another folder', dispatch, 'add-root', lib.id, !lib.isEnabled))
    const card = el('article', {}, cardChildren)
    card.cardKey = cardKey
    if (cards[index]) cards[index].replaceWith(card)
    else list.appendChild(card)
  }
  return list
}

function renderWorkspacePage(s, dispatch, focusAfter) {
  const page = el('main', { className: 'page' })
  if (s.path === '/') {
    page.appendChild(el('div', { className: 'page-header' }, [el('h1', { text: 'Home' })]))
    const libraries = s.home?.libraries?.length ? s.home.libraries : s.libraries
    const showShelves = s.home || !(s.homeBusy || s.homeError)
    if (s.homeError && !s.home) {
      page.appendChild(el('div', { role: 'alert', text: 'Couldn’t load Home' }))
      page.appendChild(btn('Try again', () => dispatch({ kind: 'action', name: 'retry-home' }),
        { 'data-retry-page': '', disabled: !!s.homeBusy }))
    } else if (s.homeError) {
      page.appendChild(el('div', { role: 'status' }, [
        el('span', { text: 'Couldn’t refresh Home' }),
        btn('Try again', () => dispatch({ kind: 'action', name: 'retry-home' }), { disabled: !!s.homeBusy }),
      ]))
    }
    if (showShelves && !libraries?.length && !s.librariesError) {
      page.appendChild(el('h2', { text: 'No libraries yet' }))
    }
    const shelf = (key, title) => {
      page.appendChild(el('h2', { text: title }))
      for (const [direction, name] of [['back', 'shelf-prev'], ['forward', 'shelf-next']]) {
        const button = btn(`Scroll ${title} ${direction}`, () => {
          dispatch({ kind: 'action', name, id: key + ':' + button.dataset.offset })
        }, { 'data-page-control': `page:${name}:${key}`, hidden: true })
        page.appendChild(button)
      }
    }
    const hidden = new Set(s.hiddenCw || [])
    const cw = (s.home?.continueWatching || []).filter(i => !hidden.has(i.id))
    if (cw.length) {
      shelf('cw', 'Continue watching')
      for (const it of cw) page.appendChild(renderMediaCard(it, dispatch, { allowHide: true, remaining: fmtRemaining(it), focusAfter }))
    }
    if (s.home?.nextUp?.length) shelf('next', 'Watch Next')
    for (const it of (s.home?.nextUp || [])) page.appendChild(renderMediaCard(it, dispatch, { focusAfter }))
    if (s.home?.continueListening?.length) shelf('listen', 'Continue listening')
    for (const it of (s.home?.continueListening || [])) page.appendChild(renderMediaCard(it, dispatch, { focusAfter }))
    if (showShelves && libraries?.length) shelf('my_media', 'My Media')
    for (const grp of (s.home?.latest || [])) {
      if (!grp.items?.length) continue
      shelf('latest_' + grp.libraryId, 'Latest ' + grp.libraryName)
      for (const it of grp.items) page.appendChild(renderMediaCard(it, dispatch, { focusAfter }))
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
      const descending = br.dir === 'desc'
      page.appendChild(btn(descending ? 'Sort ascending' : 'Sort descending', () => {
        focusAfter('browse_dir')
        dispatch({ kind: 'choice', name: 'browse_dir', value: descending ? 'asc' : 'desc' })
      }, { 'data-a11y-key': 'browse_dir' }))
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
      page.appendChild(btn('Try again', () => dispatch({ kind: 'action', name: 'retry-browse' }),
        { 'data-retry-page': '', disabled: !!s.listingBusy }))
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
    if (!it.id && s.itemBusy) {
      page.appendChild(el('div', { role: 'status', 'aria-label': 'Loading', text: 'Loading' }))
    } else if (!it.id) {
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
      let playAction = ['movie', 'episode', 'track'].includes(it.kind)
        ? () => dispatch({ kind: 'action', name: 'play-item', id: it.id })
        : null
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
          ? playAction && btn(playLabel, playAction, { 'data-a11y-key': 'detail-play' })
          : btn('Check again', () => dispatch({ kind: 'action', name: 'refresh-item', id: it.id }), { 'data-a11y-key': 'detail-play' }),
        (s.admin && (it.kind === 'movie' || it.kind === 'show')) || it.watchState?.hiddenFromContinueWatching
          ? popupButton(`More options for ${it.title}`, () => dispatch({ kind: 'menu', name: 'item-more', id: it.id }), {
              'aria-label': `More options for ${it.title}`,
              'data-a11y-key': `item-more-${it.id}`,
              'aria-haspopup': 'menu', 'aria-expanded': String(s.menu === 'item-more' && s.menuId === it.id),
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
      page.usersKey = JSON.stringify(s.adminUsers)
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
            el('td', {}, [pageAction('Edit', dispatch, 'edit-user', u.id, unknown)]),
          ])
        })),
      ])
      page.appendChild(table)
    } else if (s.path === '/admin/health') {
      page.appendChild(el('div', { className: 'page-header' }, [
        el('h1', { text: 'Server health' }),
        btn('Refresh', () => dispatch({ kind: 'action', name: 'refresh-health' }), { 'data-health-refresh': '' }),
      ]))
      page.appendChild(link('View job log', '/admin/jobs', dispatch, { 'data-health-jobs': '' }))
      page.appendChild(el('div', { 'data-health-details': '' }))
      updateHealthPage(page, s)
    } else if (s.path === '/admin/jobs') {
      page.appendChild(el('div', { className: 'page-header' }, [
        el('h1', { text: 'Job log' }),
        btn('Refresh', () => dispatch({ kind: 'action', name: 'refresh-jobs' })),
      ]))
      if (s.jobsError) {
        page.appendChild(el('p', { text: 'Couldn’t load the job log' }))
      } else {
        page.appendChild(segmented('jfilter', 'Filter jobs', s.jobTabs, s.jobFilter,
          id => dispatch({ kind: 'action', name: 'job-filter', id }), focusAfter))
        const expanded = new Set(s.expandedRuns || [])
        const table = el('div', { className: 'job-table' }, s.adminJobs.map(r => {
          const isExp = expanded.has(r.runId)
          const row = el('div', {}, [
            el('button', {
              type: 'button',
              className: 'job-run-toggle',
              'aria-expanded': String(isExp),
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
      page.appendChild(renderLibraryList(s, dispatch))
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

  return page
}

function pendingSettings(dlg, value, loadingLabel, retryAction, dispatch) {
  if (value.loadError) {
    dlg.appendChild(el('div', { role: 'alert', text: value.loadError }))
    dlg.appendChild(btn('Retry', () => dispatch({ kind: 'action', name: retryAction })))
  } else {
    dlg.appendChild(el('div', { role: 'status', text: loadingLabel }))
  }
  return dlg
}

function updateEncoderTest(dlg, tc) {
  const test = dlg.querySelector('[data-a11y-key="action:test-encoder"]')
  if (test) {
    test.disabled = tc.saving || tc.testRunning
    const result = dlg.querySelector('[data-encoder-result]')
    result.hidden = !tc.testMessage
    result.setAttribute('role', tc.testFailed ? 'alert' : 'status')
    if (result.textContent !== tc.testMessage) result.textContent = tc.testMessage
  }
  dlg.querySelector('[data-a11y-key="save:transcoding"]').disabled =
    (!tc.dirty && !tc.saveError) || tc.saving || tc.saveBlocked
}

function renderDialogMirror(root, s, dispatch, focusAfter) {
  if (!s.dialog) {
    delete root.dataset.dialog
    root.removeAttribute('tabindex')
    root.removeAttribute('role')
    root.removeAttribute('aria-label')
    root.removeAttribute('aria-modal')
    return null
  }
  const titles = {
    settings: 'Settings',
    user: s.userEdit?.id ? 'Edit user' : 'Add user',
    folder: s.libraryEdit?.mode === 'replace-root' ? 'Change ' + s.libraryEdit.name + ' folder'
      : s.libraryEdit?.mode === 'add-root' ? 'Add a folder to ' + s.libraryEdit.name : 'New library',
    'library-edit': s.libraryEdit?.id ? 'Edit library' : 'New library',
    item: s.match?.kind === 'show' ? 'Show settings' : 'Movie settings',
    logout: `Sign out of ${s.serverName}?`,
    rename: 'Rename server',
  }
  // The host mounts the editable fields as siblings of the semantic actions.
  root.dataset.dialog = s.dialog
  root.tabIndex = -1
  root.setAttribute('role', 'dialog')
  root.setAttribute('aria-label', titles[s.dialog] || 'Dialog')
  root.setAttribute('aria-modal', 'true')
  const dlg = el('div')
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
      if (!s.capabilities?.trackMemory && !s.capabilities?.qualityMemory) {
        dlg.appendChild(el('p', { text: 'This server does not support saved audio and subtitle settings.' }))
        return dlg
      }
      if (!p.loaded) return pendingSettings(dlg, p, 'Loading audio and subtitle settings…', 'retry-prefs', dispatch)
      dlg.appendChild(makeSelect('Preferred audio', p.audioOptions, p.audio || '', s.choiceOpen === 'pref_audio', 'pref_audio', dispatch, !!p.saving, focusAfter))
      dlg.appendChild(makeSelect('Preferred subtitles', p.subtitleOptions, p.subtitle || '', s.choiceOpen === 'pref_subtitle', 'pref_subtitle', dispatch, !!p.saving, focusAfter))
      const quals = p.qualityOptions
      const rg = el('div', { role: 'radiogroup', 'aria-label': 'Quality' })
      quals.forEach(([id, lbl], idx) => {
        const checked = (p.quality || 'original') === id
        rg.appendChild(btn(lbl, () => dispatch({ kind: 'choice', name: 'pref_quality', value: id }), {
          role: 'radio',
          'aria-checked': String(checked),
          tabIndex: checked ? 0 : -1,
          'data-a11y-key': `qradio:${id}`,
          disabled: !!p.saving,
          onKeyDown: ev => {
            let ni = -1
            if (ev.key === 'ArrowRight' || ev.key === 'ArrowDown') ni = (idx + 1) % quals.length
            else if (ev.key === 'ArrowLeft' || ev.key === 'ArrowUp') ni = (idx + quals.length - 1) % quals.length
            if (ni >= 0) {
              ev.preventDefault()
              ev.stopPropagation()
              const nid = quals[ni][0]
              focusAfter(`qradio:${nid}`)
              dispatch({ kind: 'choice', name: 'pref_quality', value: nid })
            }
          },
        }))
      })
      if (quals.length) dlg.appendChild(rg)
      if (p.saveError) dlg.appendChild(el('div', { role: 'alert', text: p.saveError }))
      else if (p.saving) dlg.appendChild(el('div', { role: 'status', text: 'Saving changes…' }))
      else if (p.savedNote) dlg.appendChild(el('div', { role: 'status', text: p.savedNote }))
      dlg.appendChild(btn('Discard changes', () => dispatch({ kind: 'action', name: 'prefs-discard' }), { disabled: !p.dirty || !!p.saving }))
      dlg.appendChild(btn(p.saveError ? 'Retry' : 'Save playback settings', () => dispatch({ kind: 'submit', form: 'preferences' }), {
        'data-a11y-key': 'save:preferences',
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
      if (!tc.loaded) return pendingSettings(dlg, tc, 'Loading transcoding settings…', 'retry-transcode', dispatch)
      dlg.appendChild(btn('Enable transcoding', () => dispatch({ kind: 'toggle', name: 'tc_enabled' }), {
        role: 'switch',
        'data-a11y-key': 'toggle:tc_enabled',
        'aria-checked': String(!!tc.enabled),
        disabled: !!tc.saving,
      }))
      dlg.appendChild(makeSelect('Video encoder', tc.encoderOptions, tc.encoder || 'cpu', s.choiceOpen === 'tc_encoder', 'tc_encoder', dispatch, !!tc.saving, focusAfter))
      if (tc.encoderWarning) dlg.appendChild(el('div', { role: 'alert', text: tc.encoderWarning }))
      if (tc.encoderTest) {
        dlg.appendChild(btn('Test encoder', () => dispatch({ kind: 'action', name: 'test-encoder' }), {
          'data-a11y-key': 'action:test-encoder',
        }))
        dlg.appendChild(el('div', { 'data-encoder-result': '' }))
      }
      dlg.appendChild(btn('Allow software video encoding', () => dispatch({ kind: 'toggle', name: 'tc_sw' }), {
        role: 'switch',
        'data-a11y-key': 'toggle:tc_sw',
        'aria-checked': String(!!tc.softwareVideo),
        disabled: !!tc.saving,
      }))
      if (tc.saveError) dlg.appendChild(el('div', { role: 'alert', text: tc.saveError }))
      else if (tc.saving) dlg.appendChild(el('div', { role: 'status', text: 'Saving changes…' }))
      else if (tc.savedNote) dlg.appendChild(el('div', { role: 'status', text: tc.savedNote }))
      dlg.appendChild(btn('Discard changes', () => dispatch({ kind: 'action', name: 'tc-discard' }), { disabled: !tc.dirty || !!tc.saving }))
      dlg.appendChild(el('form', {
        id: 'transcoding-settings',
        onSubmit: ev => {
          ev.preventDefault()
          dispatch({ kind: 'submit', form: 'transcoding' })
        },
      }, [btn(tc.saveError ? 'Retry' : 'Save transcoding settings', null, {
        type: 'submit',
        'data-a11y-key': 'save:transcoding',
      })]))
      updateEncoderTest(dlg, tc)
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
          'data-a11y-key': 'toggle:user_can_dl',
          role: 'switch', 'aria-checked': String(!!ue.canDownload),
        }))
      }
    }
    if (!isNew) {
      dlg.appendChild(btn('Can sign in', () => dispatch({ kind: 'toggle', name: 'user_active' }), {
        'data-a11y-key': 'toggle:user_active',
        role: 'switch', 'aria-checked': String(!!ue.isActive),
      }))
    }
    dlg.appendChild(btn('Cancel', () => dispatch({ kind: 'closeDialog' })))
    dlg.appendChild(btn(isNew ? 'Add user' : 'Save changes', () => dispatch({ kind: 'submit', form: 'user' }), { disabled: !ue.canSave }))
  } else if (s.dialog === 'folder') {
    const le = s.libraryEdit || {}
    if (s.formError) dlg.appendChild(el('div', { role: 'alert', text: s.formError }))
    if (s.capabilities?.libraryFolders) {
      const directory = le.dir || {}
      const browse = id => dispatch({ kind: 'action', name: 'browse-dir', id })
      const trail = el('nav', { 'aria-label': 'Folder path' })
      trail.appendChild(btn('Up one folder', () => browse(directory.parent), { disabled: !directory.parent, 'data-a11y-key': 'browse-dir' }))
      const crumbs = directory.trail || []
      const home = crumbs.findIndex(c => c.path === directory.home)
      for (let i = Math.max(0, home); i < crumbs.length; i++) {
        const c = crumbs[i]
        trail.appendChild(btn(i === home ? '~' : c.name, () => browse(c.path), {
          'data-a11y-key': 'crumb:' + i, 'aria-current': le.folderPath === c.path ? 'location' : null,
        }))
      }
      dlg.appendChild(trail)
      if (le.dirError) {
        dlg.appendChild(el('div', { role: 'alert', text: le.dirError }))
        dlg.appendChild(btn('Go to home folder', () => browse('')))
      }
      for (const [i, dir] of (le.dirError ? [] : directory.directories || []).entries()) {
        dlg.appendChild(btn(dir.name, () => browse(dir.path), {
          'data-a11y-key': 'browse-dir:' + i,
        }))
      }
    }
    dlg.appendChild(btn('Cancel', () => dispatch({ kind: 'closeDialog' })))
    const label = le.mode === 'create' ? 'Next' : le.mode === 'add-root' ? 'Add folder' : 'Use this folder'
    dlg.appendChild(btn(label, () => dispatch({ kind: 'action', name: 'confirm-folder' }), { disabled: !le.canConfirm }))
  } else if (s.dialog === 'library-edit') {
    const le = s.libraryEdit || {}
    if (s.formError) dlg.appendChild(el('div', { role: 'alert', text: s.formError }))
    dlg.appendChild(btn('Cancel', () => dispatch({ kind: 'closeDialog' })))
    dlg.appendChild(btn(le.id ? 'Save library' : 'Create library', () => dispatch({ kind: 'submit', form: 'library-edit' })))
  } else if (s.dialog === 'logout') {
    dlg.appendChild(btn('Sign out', () => dispatch({ kind: 'action', name: 'logout' })))
    dlg.appendChild(btn('Cancel', () => dispatch({ kind: 'closeDialog' })))
  } else if (s.dialog === 'item') {
    const m = s.match || {}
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

// Pointer targets and keyboard focus must follow the painted cards, including
// mixed portrait/landscape shelves and cards clipped by the scroll viewport.
function positionMedia(root, layout, blocked, rebuilt = false) {
  const cards = root.querySelectorAll('article[data-media-path], [data-page-control]')
  const [offset, most, places] = layout
  const height = root.getBoundingClientRect().height + most
  const grid = root.querySelector('.media-grid')
  if (grid) {
    grid.style.height = height + 'px'
    const more = root.querySelector('.load-more-footer')
    if (more) more.style.top = height - 96 + 'px'
  }
  const page = root.querySelector('main.page')
  if (page && root.querySelector('[data-page-control]')) page.style.height = height + 'px'
  const byPath = new Map()
  const arrows = new Map()
  for (const [path, ...rect] of places) {
    if (path.startsWith('page:shelf-')) {
      const [type, name, key, offset, disabled] = path.split(':')
      arrows.set(`${type}:${name}:${key}`, { rect, offset, disabled: !!disabled })
      continue
    }
    if (!byPath.has(path)) byPath.set(path, [])
    byPath.get(path).push(rect)
  }
  for (const card of cards) {
    const control = card.dataset.pageControl
    const arrow = arrows.get(control)
    if (control?.startsWith('page:shelf-')) {
      card.hidden = !arrow
      card.disabled = !arrow || arrow.disabled
      if (arrow) card.dataset.offset = arrow.offset
    }
    const rect = arrow?.rect || byPath.get(control || card.dataset.mediaPath)?.shift()
    if (!rect) {
      card.removeAttribute('data-positioned')
      continue
    }
    const [x, y, w, h, id] = rect
    const style = card.style
    card.dataset.cardId = id
    if (!card.hasAttribute('data-positioned')) card.dataset.positioned = ''
    style.left = x + 'px'
    style.top = y + 'px'
    style.width = w + 'px'
    style.height = h + 'px'
    if (card.dataset.pageControl) continue
    const landscape = card.dataset.landscape === 'true'
    style.setProperty('--play-y', w * (landscape ? 0.28125 : 0.75) + 'px')
  }
  root.toggleAttribute('data-covered', blocked)
  applyScrollOffset(root, offset, rebuilt)
}

function applyScrollOffset(root, offset, rebuilt = false) {
  if (rebuilt || root._layoutOffset !== Math.round(offset)) {
    root.scrollTop = offset
    root._layoutOffset = root.scrollTop
  }
}

function observeScroll(box, scrollTo, choice = false) {
  if (box.onscroll) return
  box.onscroll = () => {
    if (box.isConnected && box.scrollTop !== box._layoutOffset) {
      box._layoutOffset = box.scrollTop
      scrollTo(box.scrollTop, choice)
    }
  }
}

// A semantic control must receive the pointer at the same place as its canvas counterpart.
function positionControls(root, places, layout, scrollTo) {
  const offset = layout[0]
  const list = layout[5]
  const box = root.querySelector('.a11y-select [role=listbox]')
  if (box && list) {
    const [x, y, w, h, top, index] = list
    if (index != null && box._activeIndex !== index && box.contains(document.activeElement)) {
      const target = index < 0 ? box : box.children[index]
      target?.focus({ preventScroll: true })
    }
    box._activeIndex = index
    Object.assign(box.style, { left: x + 'px', top: y + 'px', width: w + 'px', height: h + 'px' })
    observeScroll(box, scrollTo, true)
    applyScrollOffset(box, top)
  }
  for (const node of root.querySelectorAll('[data-a11y-key], [data-control-label]')) {
    if (node.closest('article.media-card, .load-more-footer, [data-page-control], .a11y-select [role=listbox]')) continue
    const key = node.dataset.a11yKey || 'label:' + node.dataset.controlLabel
    const rect = places.get(key)
    if (!rect) {
      if (node.hasAttribute('data-aligned')) {
        node.removeAttribute('data-aligned')
        for (const property of ['left', 'top', 'width', 'height']) node.style.removeProperty(property)
      }
      continue
    }
    let [x, y, w, h] = rect
    const style = node.style
    if (!node.hasAttribute('data-aligned')) node.dataset.aligned = ''
    const panel = places.get('pl-info-panel')
    if (panel && node.parentElement?.classList.contains('media-player-info')) {
      x -= panel[0]
      y += offset - panel[1]
      if (key === 'pl-info-report') {
        // A drag just before a label should select that row. Include the bottom
        // inset so tabbing to an offscreen button uses the same scroll extent.
        style.paddingLeft = x + 'px'
        w += x
        x = 0
        h += y
      }
    }
    style.left = x + 'px'
    style.top = y + 'px'
    style.width = w + 'px'
    style.height = h + 'px'
  }
  const info = root.querySelector('.media-player-info[data-aligned]')
  if (info) {
    observeScroll(info, scrollTo)
    applyScrollOffset(info, offset)
  }
}

// Focus travels through the browser's semantic tree, which is transparent over the canvas.
function keyboardFocus(overlayRoot, dispatch) {
  const ring = el('div', { className: 'keyboard-focus', 'aria-hidden': 'true', hidden: true })
  overlayRoot.appendChild(ring)
  let lastCard = ''
  let lastPlay = false
  let pending = false

  function paint() {
    pending = false
    const node = document.activeElement
    const visible = node?.matches(':focus-visible') && node.closest('[data-lumen-semantic]')
    const card = visible && node.closest('article[data-positioned]')
    const id = card?.dataset?.cardId || ''
    const play = !!card && node.classList.contains('media-card-play')
    if (id !== lastCard || play !== lastPlay) {
      lastCard = id
      lastPlay = play
      dispatch({ kind: 'cardFocus', card: id, play })
    }
    ring.hidden = !visible || node.matches('[role=option], input[type=range]') || !(card || node.hasAttribute('data-aligned') || node.hasAttribute('data-page-control'))
    if (ring.hidden) return
    const { left, top, width, height } = node.getBoundingClientRect()
    const drawer = !node.closest('.show-drawer') && node.closest('.media-player')?.querySelector('.show-drawer')
    const viewport = node.closest('.media-player-info, .show-drawer-body')?.getBoundingClientRect()
    const above = viewport ? Math.max(-4, viewport.top - top) : -4
    const right = drawer ? Math.max(-4, left + width - drawer.getBoundingClientRect().left) : -4
    ring.style.clipPath = above > -4 || right > -4 ? `inset(${above}px ${right}px -4px -4px)` : ''
    const poster = card && node.classList.contains('media-card-open')
    const checkbox = node.type === 'checkbox'
    const toggle = node.getAttribute('role') === 'switch'
    const w = toggle ? 32 : checkbox ? 16 : width
    const h = poster ? width * (card.dataset.landscape === 'true' ? 0.5625 : 1.5) : toggle ? 18 : checkbox ? 16 : height
    const select = node.getAttribute('role') === 'combobox'
    ring.classList.toggle('select-focus', select)
    const playerIcon = !card && node.tagName === 'BUTTON' && width === height && node.closest('.media-player')
    const radius = toggle ? '999px'
      : node.getAttribute('role') === 'tab' ? '6px'
      : node.closest('[data-dialog=settings] nav') ? '7px'
      : node.dataset.a11yKey === 'sel:browse_sort' ? '8px 0 0 8px'
      : node.dataset.a11yKey === 'pl-time' ? '0'
      : playerIcon || (card && !poster) ? '50%' : checkbox ? '4px' : '8px'
    Object.assign(ring.style, {
      left: (toggle ? left + width - w : left) + 'px',
      top: (checkbox || toggle ? top + (height - h) / 2 : top) + 'px',
      width: w + 'px', height: h + 'px', borderRadius: radius,
      backgroundColor: playerIcon && !node.matches(':hover') ? 'rgba(255,255,255,.16)' : '',
    })
  }
  function schedule() {
    if (!pending) {
      pending = true
      queueMicrotask(paint)
    }
  }
  document.addEventListener('focusin', schedule)
  document.addEventListener('focusout', schedule)
  return schedule
}

export function createSemanticMirror(baseRoot, overlayRoot, dispatch, scrollTo) {
  const updateFocus = keyboardFocus(overlayRoot, dispatch)
  let lastKey = ''
  let semanticBase = null
  let semanticOver = null
  let playerMirror = null
  let mode = ''
  let pendingFocusKey = ''
  let lastNavOpen = false
  let lastPath = ''
  let lastLibraries = ''
  let lastGeometry = ''
  let lastGridIds = []
  let lastGridKey = ''
  let lastShellKey = ''
  let lastMatchKey = ''
  let lastMatchTab = ''
  let lastEncoderKey = ''
  let autoLoadedCursor = ''

  function focusAfter(key) {
    pendingFocusKey = key
  }

  function updateLibraryLinks(libraries) {
    semanticBase.querySelector('[data-library-links]')?.replaceChildren(...libraryLinks(libraries, dispatch))
  }

  function updateDialog(state) {
    const tc = state.dialog === 'settings' && state.category === 'Transcoding' && state.transcoding
    // A test can finish between pointerdown and click on Save, Discard or a switch.
    const encoderKey = tc?.loaded && tc.encoderTest && JSON.stringify([state.admin, state.capabilities?.transcoding,
      state.choiceOpen, { ...tc, testRunning: null, testMessage: null, testFailed: null, saveBlocked: null }])
    if (encoderKey && encoderKey === lastEncoderKey) {
      updateEncoderTest(semanticOver, tc)
      return
    }
    lastEncoderKey = encoderKey
    const match = state.dialog === 'item' ? state.match : null
    const key = match && JSON.stringify(match)
    if (key && key === lastMatchKey) return
    lastMatchKey = key
    const body = renderDialogMirror(overlayRoot, state, dispatch, focusAfter)
    const tab = match?.kind === 'show' ? match.tab || 'match' : ''
    // A late episode-order response must not detach a tab between pointer down and click.
    if (tab && tab === lastMatchTab) {
      semanticOver.lastElementChild.replaceWith(body)
      return
    }
    lastMatchTab = tab
    semanticOver.replaceChildren()
    if (tab) {
      semanticOver.appendChild(segmented('match_tabs', 'Item settings', [['match', 'TMDb match'], ['order', 'Episode order']],
        tab, id => dispatch({ kind: 'action', name: 'match-tab', id }), focusAfter))
    }
    if (body) semanticOver.appendChild(body)
  }

  let io = null
  function observePages() {
    if (typeof IntersectionObserver === 'undefined') return
    io = new IntersectionObserver(entries => {
      for (const ent of entries) {
        if (ent.isIntersecting) {
          const cur = ent.target.dataset.cursor
          if (cur && cur !== autoLoadedCursor) {
            autoLoadedCursor = cur
            requestAnimationFrame(() => {
              if (ent.target.isConnected && ent.target.dataset.cursor === cur) {
                dispatch({ kind: 'action', name: 'load-more', id: cur })
              } else if (autoLoadedCursor === cur) autoLoadedCursor = ''
            })
          }
        }
      }
    }, { root: semanticBase, rootMargin: '0px 0px 600px' })
  }

  function tryPatchPageInPlace(state, vpWidth) {
    if (mode !== 'workspace') return false
    if (state.admin && state.path === '/admin') {
      renderLibraryList(state, dispatch, semanticBase.querySelector('[data-admin-libraries]'))
      return true
    }
    if (state.admin && state.path === '/admin/users') {
      // Home can finish loading between pressing and releasing Edit.
      return semanticBase.querySelector('main.page').usersKey === JSON.stringify(state.adminUsers)
    }
    if (state.admin && state.path === '/admin/health') {
      // A periodic refresh can finish while the job log link is pressed.
      updateHealthPage(semanticBase.querySelector('main.page'), state)
      return true
    }
    const home = state.path === '/'
    if (!home && state.path !== '/search' && state.section !== 'library') return false
    const items = state.listing?.items || []
    if (home ? !state.home && state.homeError : items.length === 0 && state.listingError && !state.librariesError) {
      const retry = semanticBase.querySelector('[data-retry-page]')
      if (!retry) return false
      retry.disabled = !!(home ? state.homeBusy : state.listingBusy)
      return true
    }
    if (home) return false
    const existingGrid = semanticBase.querySelector('.media-grid')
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

  let failedScroll = 0
  return function update(state, vpWidth, layout, controls) {
    if (!state) return
    const active = state.watch?.active
    let keyPayload = { ...state, watch: [active?.name, active?.members?.length, watchPanelKey(state)] }
    // A late sidebar or episode response must not detach a pressed control on an unchanged page.
    if (state.path !== '/' && state.section !== 'library' && !state.dialog) {
      keyPayload = {
        ...keyPayload, libraries: null, librariesError: '',
        children: state.item?.id ? state.children : null,
        nextUp: state.item?.id ? state.nextUp : null,
      }
    }
    const libraries = JSON.stringify(state.libraries)
    const librariesChanged = libraries !== lastLibraries
    lastLibraries = libraries
    const key = `${vpWidth}|${JSON.stringify(keyPayload)}`
    const blocked = !!(state.dialog || state.menu || state.choiceOpen || state.navOpen)
    const places = new Map()
    for (const control of controls) {
      if (control.value && !control.value.startsWith('/')) places.set(control.value, control.rect)
      if (control.name) {
        const label = 'label:' + control.name
        places.set(label, places.has(label) ? null : control.rect)
      }
    }
    for (const [key, x, y, w, h] of layout[2]) {
      if (key.startsWith('pl-') || key.startsWith('sel:')) places.set(key, [x, y - layout[0], w, h])
    }
    const geometry = JSON.stringify([layout, [...places]])
    if (key === lastKey && geometry === lastGeometry && !librariesChanged) return
    lastGeometry = geometry
    updateFocus()
    if (key === lastKey) {
      if (mode === 'workspace') {
        if (librariesChanged) updateLibraryLinks(state.libraries)
        positionMedia(semanticBase, layout, blocked)
      }
      positionControls(semanticBase, places, layout, scrollTo)
      positionControls(semanticOver, places, layout, scrollTo)
      if (state.player?.drawerOpen) playerMirror?.positionDrawer(layout, blocked)
      return
    }
    lastKey = key

    const pathChanged = state.path !== lastPath
    if (overlayRoot.dataset.dialog === 'settings' && !state.dialog && !pathChanged && !pendingFocusKey) {
      pendingFocusKey = 'account'
    }
    if (lastNavOpen && !state.navOpen && !pathChanged && vpWidth < 768 && !pendingFocusKey) {
      pendingFocusKey = 'open-nav'
    }
    lastNavOpen = !!state.navOpen
    if (pathChanged) {
      failedScroll = 0
      lastPath = state.path
      autoLoadedCursor = ''
      lastGridIds = []
    }

    if (!pathChanged && state.listingError && lastGridIds.length) failedScroll = semanticBase.scrollTop
    if (failedScroll && state.listing?.items?.length && layout[1]) {
      scrollTo(failedScroll)
      failedScroll = 0
    }

    if (!semanticBase) {
      semanticBase = document.createElement('div')
      semanticBase.dataset.lumenSemantic = 'base'
      const syncScroll = () => {
        if (mode === 'workspace' && semanticBase._layoutOffset !== semanticBase.scrollTop) {
          semanticBase._layoutOffset = semanticBase.scrollTop
          scrollTo(semanticBase.scrollTop)
        }
      }
      semanticBase.addEventListener('scroll', syncScroll)
      // A focused card can be activated before its scroll event is delivered.
      semanticBase.addEventListener('click', syncScroll, true)
      baseRoot.appendChild(semanticBase)
      observePages()
    }
    if (!semanticOver) {
      semanticOver = document.createElement('div')
      semanticOver.dataset.lumenSemantic = 'overlay'
      overlayRoot.appendChild(semanticOver)
    }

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
        playerMirror = createPlayerMirror(dispatch, focusAfter, scrollTo)
        semanticBase.replaceChildren(playerMirror.region)
      }
      lastGridIds = []
      playerMirror.update(state)
    } else {
      // Reusing the grid is safe only while the surrounding controls stay the same.
      const lib = state.section === 'library' && state.libraries?.find(l => l.id === state.library)
      const shellKey = JSON.stringify([vpWidth < 768, state.navOpen, state.admin, state.capabilities,
        state.username, state.serverName, state.menu, keyPayload.watch])
      const keepShell = mode === 'workspace' && shellKey === lastShellKey
      const gridKey = JSON.stringify([vpWidth, state.path, state.browse, state.choiceOpen, state.dialog,
        state.query, state.error, state.listing?.genres, lib?.kind === 'music',
        state.failedVisibilityId, state.undoItemId, state.stale])
      if (keepShell && librariesChanged) updateLibraryLinks(state.libraries)
      if (keepShell && gridKey === lastGridKey && tryPatchPageInPlace(state, vpWidth)) {
        if (librariesChanged) {
          const heading = semanticBase.querySelector('.page-header h1')
          if (heading && lib?.name && heading.textContent !== lib.name) heading.textContent = lib.name
        }
      } else {
        mode = 'workspace'
        playerMirror = null
        autoLoadedCursor = ''
        // A Home response can arrive between pointerdown and pointerup on a navigation link.
        const page = renderWorkspacePage(state, dispatch, focusAfter)
        if (keepShell) semanticBase.querySelector('main.page').replaceWith(page)
        else {
          const shell = renderWorkspaceShell(state, dispatch, vpWidth, focusAfter)
          shell.appendChild(page)
          semanticBase.replaceChildren(shell)
          lastShellKey = shellKey
        }
        lastGridKey = gridKey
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
        if (io) {
          const sent = semanticBase.querySelector('.load-more-sentinel')
          if (sent) io.observe(sent)
        }
      }
    }

    if (mode === 'workspace') positionMedia(semanticBase, layout, blocked, true)
    updateDialog(state)
    positionControls(semanticBase, places, layout, scrollTo)
    positionControls(semanticOver, places, layout, scrollTo)
    if (state.player?.drawerOpen) playerMirror?.positionDrawer(layout, blocked)

    if (activeKey && (mode !== 'player' || activeKey.startsWith('sel:') || activeKey.startsWith('opt:'))) {
      const selector = `[data-a11y-key="${CSS.escape(activeKey)}"]`
      const target = semanticOver.querySelector(selector) || semanticBase.querySelector(selector)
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
