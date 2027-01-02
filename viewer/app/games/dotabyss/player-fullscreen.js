const FULLSCREEN_CLASS = 'is-fullscreen'
const CINEMA_CLASS = 'is-cinema'
const CONTROLS_HIDDEN_CLASS = 'is-controls-hidden'
const BODY_STYLE_PROPERTIES = Object.freeze(['position', 'top', 'left', 'right', 'width', 'overflow'])
const CONTROL_ACTIVITY_EVENTS = Object.freeze(['pointermove', 'pointerdown', 'touchstart', 'click'])

/** @param {{root: HTMLElement, document: Document, body?: HTMLElement, button: HTMLButtonElement, idleMs?: number}} options - Fullscreen dependencies. */
export function createPlayerFullscreen({ root, document: doc, body = doc?.body, button, idleMs = 3000 } = {}) {
  if (!root?.classList || !doc?.addEventListener || !doc?.removeEventListener
    || !body?.style || !button?.setAttribute) {
    throw new TypeError('播放器全屏控制器缺少 root、document、body 或 button。')
  }

  let cinemaActive = false
  let nativeActive = false
  let destroyed = false
  let requestToken = 0
  let bodySnapshot = null
  let nativeExitPending = false
  let controlsActive = false
  let controlsHideTimer = null
  const controlsIdle = Number.isFinite(idleMs) && idleMs >= 0 ? idleMs : 3000
  const view = doc.defaultView
  const setTimer = typeof view?.setTimeout === 'function' ? view.setTimeout.bind(view) : setTimeout
  const clearTimer = typeof view?.clearTimeout === 'function' ? view.clearTimeout.bind(view) : clearTimeout

  function clearControlsTimer() {
    if (controlsHideTimer === null) return
    clearTimer(controlsHideTimer)
    controlsHideTimer = null
  }

  function hideControls() {
    controlsHideTimer = null
    if (!controlsActive || destroyed) return
    root.classList.add(CONTROLS_HIDDEN_CLASS)
  }

  function showControls() {
    if (!controlsActive || destroyed) return
    root.classList.remove(CONTROLS_HIDDEN_CLASS)
    clearControlsTimer()
    controlsHideTimer = setTimer(hideControls, controlsIdle)
  }

  function resetControls() {
    clearControlsTimer()
    root.classList.remove(CONTROLS_HIDDEN_CLASS)
  }

  function syncControls(active) {
    if (active === controlsActive) return
    controlsActive = active
    if (active) showControls()
    else resetControls()
  }

  function onControlActivity() {
    if (controlsActive) showControls()
  }

  function hasNativeFullscreen() {
    return doc.fullscreenElement === root || doc.webkitFullscreenElement === root
  }

  function syncState() {
    if (destroyed) return
    const active = cinemaActive || hasNativeFullscreen()
    root.classList.toggle(FULLSCREEN_CLASS, active)
    button.setAttribute('aria-label', active ? '退出全屏' : '全屏')
    button.setAttribute('aria-pressed', active ? 'true' : 'false')
    syncControls(active)
  }

  function lockBody() {
    if (bodySnapshot) return
    const view = doc.defaultView
    const rawScrollY = Number(view?.scrollY ?? view?.pageYOffset ?? 0)
    const scrollY = Number.isFinite(rawScrollY) ? rawScrollY : 0
    const styles = Object.fromEntries(BODY_STYLE_PROPERTIES.map((property) => [property, body.style[property]]))
    bodySnapshot = { scrollY, styles }
    body.style.position = 'fixed'
    body.style.top = `${-scrollY}px`
    body.style.left = '0'
    body.style.right = '0'
    body.style.width = '100%'
    body.style.overflow = 'hidden'
  }

  function unlockBody() {
    if (!bodySnapshot) return
    const snapshot = bodySnapshot
    bodySnapshot = null
    for (const property of BODY_STYLE_PROPERTIES) body.style[property] = snapshot.styles[property]
    const view = doc.defaultView
    if (typeof view?.scrollTo === 'function') {
      try {
        view.scrollTo(0, snapshot.scrollY)
      } catch {
        // Some embedded WebViews expose scrollTo but reject calls during teardown.
      }
    }
  }

  function onEscape(event) {
    if (controlsActive) showControls()
    if (!cinemaActive || event.key !== 'Escape') return
    event.preventDefault()
    event.stopPropagation()
    exit()
  }

  function setCinema(active) {
    if (cinemaActive === active) return
    cinemaActive = active
    if (active) {
      lockBody()
      root.classList.add(CINEMA_CLASS)
      doc.addEventListener('keydown', onEscape, true)
    } else {
      doc.removeEventListener('keydown', onEscape, true)
      root.classList.remove(CINEMA_CLASS)
      unlockBody()
    }
    syncState()
  }

  function requestNativeExit() {
    if (nativeExitPending) return
    const exitFullscreen = typeof doc.exitFullscreen === 'function'
      ? () => doc.exitFullscreen()
      : (typeof doc.webkitExitFullscreen === 'function' ? () => doc.webkitExitFullscreen() : null)
    if (!exitFullscreen) return
    try {
      const request = exitFullscreen()
      nativeExitPending = true
      Promise.resolve(request).catch(() => {}).finally(() => { nativeExitPending = false })
    } catch {
      nativeExitPending = false
      // Native fullscreen is only an enhancement; the page-level control already exited.
    }
  }

  function exit() {
    if (destroyed) return
    const shouldExitNative = hasNativeFullscreen()
    requestToken += 1
    nativeActive = false
    setCinema(false)
    if (shouldExitNative) requestNativeExit()
    syncState()
  }

  function enter() {
    if (destroyed) return Promise.resolve(false)
    const token = ++requestToken
    setCinema(true)
    if (typeof root.requestFullscreen !== 'function') return Promise.resolve(true)

    let request
    try {
      request = root.requestFullscreen()
    } catch {
      return Promise.resolve(true)
    }
    return Promise.resolve(request).then(() => {
      if (hasNativeFullscreen()) nativeActive = true
      if (destroyed || token !== requestToken || !cinemaActive) {
        if (hasNativeFullscreen()) requestNativeExit()
        return false
      }
      syncState()
      return true
    }, () => true)
  }

  function toggle() {
    if (cinemaActive || hasNativeFullscreen()) {
      exit()
      return Promise.resolve(false)
    }
    return enter()
  }

  function onFullscreenChange() {
    if (destroyed) return
    if (hasNativeFullscreen()) {
      nativeExitPending = false
      nativeActive = true
      syncState()
      return
    }
    nativeExitPending = false
    if (nativeActive) {
      nativeActive = false
      if (cinemaActive) setCinema(false)
    }
    syncState()
  }

  function destroy() {
    if (destroyed) return
    const shouldExitNative = hasNativeFullscreen()
    destroyed = true
    requestToken += 1
    nativeActive = false
    doc.removeEventListener('fullscreenchange', onFullscreenChange)
    doc.removeEventListener('webkitfullscreenchange', onFullscreenChange)
    doc.removeEventListener('keydown', onEscape, true)
    for (const type of CONTROL_ACTIVITY_EVENTS) doc.removeEventListener(type, onControlActivity)
    clearControlsTimer()
    controlsActive = false
    cinemaActive = false
    root.classList.remove(CINEMA_CLASS, FULLSCREEN_CLASS, CONTROLS_HIDDEN_CLASS)
    unlockBody()
    button.setAttribute('aria-label', '全屏')
    button.setAttribute('aria-pressed', 'false')
    if (shouldExitNative) requestNativeExit()
  }

  nativeActive = hasNativeFullscreen()
  doc.addEventListener('fullscreenchange', onFullscreenChange)
  doc.addEventListener('webkitfullscreenchange', onFullscreenChange)
  for (const type of CONTROL_ACTIVITY_EVENTS) doc.addEventListener(type, onControlActivity, { passive: true })
  syncState()

  return { toggle, exit, destroy }
}
