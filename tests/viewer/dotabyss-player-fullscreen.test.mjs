import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import { createPlayerFullscreen } from '../../viewer/app/games/dotabyss/player-fullscreen.js'

const viewerRoot = new URL('../../viewer/app/games/dotabyss/', import.meta.url)
const html = readFileSync(new URL('index.html', viewerRoot), 'utf8')
const css = readFileSync(new URL('page.css', viewerRoot), 'utf8')
const pageJs = readFileSync(new URL('page.js', viewerRoot), 'utf8')

function fakeTarget() {
  const listeners = new Map()
  return {
    addEventListener(type, listener, options = false) {
      if (!listeners.has(type)) listeners.set(type, new Set())
      const capture = options === true || Boolean(options?.capture)
      listeners.get(type).add({ listener, capture })
    },
    removeEventListener(type, listener, options = false) {
      const capture = options === true || Boolean(options?.capture)
      const entries = listeners.get(type)
      for (const entry of entries ?? []) {
        if (entry.listener === listener && entry.capture === capture) entries.delete(entry)
      }
    },
    dispatch(type, values = {}) {
      const event = {
        ...values,
        type,
        defaultPrevented: false,
        propagationStopped: false,
        preventDefault() { this.defaultPrevented = true },
        stopPropagation() { this.propagationStopped = true },
      }
      const entries = [...(listeners.get(type) ?? [])]
      for (const entry of entries.filter((item) => item.capture)) entry.listener(event)
      if (!event.propagationStopped) {
        for (const entry of entries.filter((item) => !item.capture)) entry.listener(event)
      }
      return event
    },
    listeners,
  }
}

function makePlayer({ requestFullscreen, exitFullscreen, idleMs } = {}) {
  const doc = fakeTarget()
  const classNames = new Set()
  const attributes = new Map()
  const body = {
    style: { position: 'relative', top: '3px', left: '8px', right: '9px', width: '98%', overflow: 'clip' },
  }
  const scrollCalls = []
  doc.body = body
  doc.fullscreenElement = null
  doc.webkitFullscreenElement = null
  doc.exitFullscreen = exitFullscreen
  doc.defaultView = {
    scrollY: 127,
    scrollTo(x, y) { scrollCalls.push([x, y]) },
  }
  const root = {
    classList: {
      add(name) { classNames.add(name) },
      remove(...names) { for (const name of names) classNames.delete(name) },
      contains(name) { return classNames.has(name) },
      toggle(name, force) {
        const next = force === undefined ? !classNames.has(name) : Boolean(force)
        if (next) classNames.add(name)
        else classNames.delete(name)
        return next
      },
    },
    requestFullscreen,
  }
  const button = {
    setAttribute(name, value) { attributes.set(name, value) },
    getAttribute(name) { return attributes.get(name) ?? null },
  }
  const controller = createPlayerFullscreen({ root, document: doc, body, button, idleMs })
  return { controller, doc, root, button, body, classNames, scrollCalls }
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

test('全屏：先进入影院态，原生成功只作增强，原生退出后解除影院态', async () => {
  let requests = 0
  const player = makePlayer({
    requestFullscreen: async function () {
      requests += 1
      assert.ok(player.root.classList.contains('is-cinema'))
      assert.equal(player.body.style.position, 'fixed')
      player.doc.fullscreenElement = player.root
      player.doc.dispatch('fullscreenchange')
    },
  })

  await player.controller.toggle()
  assert.equal(requests, 1)
  assert.ok(player.root.classList.contains('is-cinema'))
  assert.ok(player.root.classList.contains('is-fullscreen'))
  assert.equal(player.doc.fullscreenElement, player.root)
  assert.equal(player.button.getAttribute('aria-label'), '退出全屏')
  assert.equal(player.button.getAttribute('aria-pressed'), 'true')
  assert.equal(player.body.style.position, 'fixed')

  player.doc.fullscreenElement = null
  player.doc.dispatch('fullscreenchange')
  assert.equal(player.root.classList.contains('is-cinema'), false)
  assert.equal(player.root.classList.contains('is-fullscreen'), false)
  assert.equal(player.button.getAttribute('aria-label'), '全屏')
  assert.equal(player.button.getAttribute('aria-pressed'), 'false')
  assert.equal(player.body.style.position, 'relative')
  assert.deepEqual(player.scrollCalls, [[0, 127]])
  player.controller.destroy()
})

test('全屏：控件栏空闲后隐藏，移动、点击或按键重新显示，退出全屏恢复常显', async () => {
  const player = makePlayer({ idleMs: 15 })
  assert.equal(player.root.classList.contains('is-controls-hidden'), false)

  await player.controller.toggle()
  assert.equal(player.root.classList.contains('is-controls-hidden'), false, '刚进入全屏时先显示控件')
  await wait(40)
  assert.equal(player.root.classList.contains('is-controls-hidden'), true, '空闲后隐藏控件栏')

  player.doc.dispatch('pointermove')
  assert.equal(player.root.classList.contains('is-controls-hidden'), false, '鼠标移动重新显示')
  await wait(40)
  assert.equal(player.root.classList.contains('is-controls-hidden'), true)

  player.doc.dispatch('pointerdown')
  assert.equal(player.root.classList.contains('is-controls-hidden'), false, '屏幕点击重新显示')
  await wait(40)
  assert.equal(player.root.classList.contains('is-controls-hidden'), true)

  player.doc.dispatch('keydown', { key: 'ArrowRight' })
  assert.equal(player.root.classList.contains('is-controls-hidden'), false, '按键重新显示')

  player.controller.exit()
  assert.equal(player.root.classList.contains('is-controls-hidden'), false, '退出全屏后控件常显')
  await wait(40)
  assert.equal(player.root.classList.contains('is-controls-hidden'), false, '非全屏下不自动隐藏')
  player.controller.destroy()
})

test('全屏：原生 API 不存在或拒绝时，空的原生事件不退出伪全屏', async () => {
  for (const requestFullscreen of [
    undefined,
    () => { throw new Error('synchronous denial') },
    async () => { throw new Error('promise rejection') },
  ]) {
    const player = makePlayer({ requestFullscreen })
    await player.controller.toggle()
    assert.ok(player.root.classList.contains('is-cinema'))
    assert.equal(player.body.style.overflow, 'hidden')

    player.doc.dispatch('fullscreenchange')
    player.doc.dispatch('webkitfullscreenchange')
    assert.ok(player.root.classList.contains('is-cinema'))
    assert.equal(player.button.getAttribute('aria-pressed'), 'true')

    await player.controller.toggle()
    assert.equal(player.root.classList.contains('is-cinema'), false)
    assert.equal(player.root.classList.contains('is-fullscreen'), false)
    assert.equal(player.button.getAttribute('aria-pressed'), 'false')
    assert.equal(player.body.style.overflow, 'clip')
    assert.deepEqual(player.scrollCalls, [[0, 127]])
    player.controller.destroy()
  }
})

test('全屏：webkitfullscreenchange 进入后再退出会清理影院态', async () => {
  const player = makePlayer()
  await player.controller.toggle()
  player.doc.webkitFullscreenElement = player.root
  player.doc.dispatch('webkitfullscreenchange')
  assert.ok(player.root.classList.contains('is-cinema'))

  player.doc.webkitFullscreenElement = null
  player.doc.dispatch('webkitfullscreenchange')
  assert.equal(player.root.classList.contains('is-cinema'), false)
  assert.equal(player.body.style.overflow, 'clip')
  assert.equal(player.button.getAttribute('aria-pressed'), 'false')
  player.controller.destroy()
})

test('全屏：Escape 退出影院态并阻止页面级关闭逻辑', async () => {
  const player = makePlayer()
  let pageClosed = false
  player.doc.addEventListener('keydown', () => { pageClosed = true })
  await player.controller.toggle()

  const event = player.doc.dispatch('keydown', { key: 'Escape' })
  assert.equal(event.defaultPrevented, true)
  assert.equal(event.propagationStopped, true)
  assert.equal(pageClosed, false)
  assert.equal(player.root.classList.contains('is-cinema'), false)
  assert.equal(player.body.style.position, 'relative')
  assert.equal([...player.doc.listeners.get('keydown') ?? []].filter((entry) => entry.capture).length, 0)
  player.controller.destroy()
})

test('全屏：destroy 移除原生与 Escape 监听并恢复 body 状态', async () => {
  const player = makePlayer()
  await player.controller.toggle()
  assert.equal(player.doc.listeners.get('fullscreenchange')?.size, 1)
  assert.equal(player.doc.listeners.get('webkitfullscreenchange')?.size, 1)
  assert.equal(player.doc.listeners.get('keydown')?.size, 1)
  assert.equal(player.doc.listeners.get('pointermove')?.size, 1)

  player.controller.destroy()
  assert.equal(player.doc.listeners.get('fullscreenchange')?.size, 0)
  assert.equal(player.doc.listeners.get('webkitfullscreenchange')?.size, 0)
  assert.equal(player.doc.listeners.get('keydown')?.size, 0)
  assert.equal(player.doc.listeners.get('pointermove')?.size, 0)
  assert.equal(player.root.classList.contains('is-cinema'), false)
  assert.equal(player.root.classList.contains('is-fullscreen'), false)
  assert.equal(player.button.getAttribute('aria-pressed'), 'false')
  assert.equal(player.body.style.overflow, 'clip')
  assert.deepEqual(player.scrollCalls, [[0, 127]])
})

test('全屏：销毁与进行中的原生退出合并为一次请求', async () => {
  let exitRequests = 0
  const player = makePlayer({
    requestFullscreen: async () => { player.doc.fullscreenElement = player.root },
    exitFullscreen: async () => { exitRequests += 1 },
  })
  await player.controller.toggle()
  player.controller.exit()
  player.controller.destroy()
  assert.equal(exitRequests, 1)
})

test('页面：手机控制栏保留全屏入口，影院样式占满视口并保留 16:9 舞台', () => {
  assert.match(html, /data-role="fullscreen"[^>]*aria-label="全屏"[^>]*aria-pressed="false"/u)
  assert.doesNotMatch(css, /\[data-role="fullscreen"\][^{]*\{[^}]*display\s*:\s*none/u)
  assert.match(css, /\.pa-player\.is-cinema[\s\S]{0,160}z-index:\s*110/u)
  assert.match(css, /height:\s*100vh;\s*height:\s*100dvh/u)
  assert.match(css, /\.pa-player\.is-fullscreen[\s\S]{0,240}aspect-ratio:\s*16\s*\/\s*9/u)
  assert.match(css, /\.pa-ctrl\s*\{[^}]*min-width:\s*32px[^}]*flex:\s*0\s+1\s+42px/u)
  assert.match(pageJs, /import\s+\{\s*createPlayerFullscreen\s*\}\s+from\s+'\.\/player-fullscreen\.js'/u)
  assert.match(pageJs, /fullscreen\.destroy\(\)[\s\S]{0,50}destroyEngine\(\)/u)
  assert.match(pageJs, /exitFullscreen:\s*\(\)\s*=>\s*fullscreen\.exit\(\)/u)
  assert.match(pageJs, /function destroyEngine\(\)\s*\{\s*fullscreen\.exit\(\)\s*player\?\.destroy\(\)/u)
  assert.match(pageJs, /function resetVisuals\(\)\s*\{\s*destroyEngine\(\)/u)
  assert.match(css, /\.pa-player\.is-fullscreen \.pa-controls\s*\{[^}]*transition:\s*opacity/u)
  assert.match(css, /\.pa-player\.is-fullscreen \.pa-controls\s*\{[^}]*z-index:\s*12[^}]*background:\s*rgba\(8,\s*5,\s*18,\s*\.86\)/u, '全屏控件条为不透明浮层，压在剧情内容之上')
  assert.match(css, /@media\s*\(min-aspect-ratio:\s*16\s*\/\s*9\)[\s\S]{0,240}\.pa-player\.is-fullscreen \.pa-dialogue\s*\{\s*bottom:\s*64px/u)
  assert.match(css, /\.pa-player\.is-fullscreen\.is-controls-hidden \.pa-controls\s*\{[^}]*opacity:\s*0[^}]*pointer-events:\s*none/u)
  assert.match(css, /\.pa-player\.is-fullscreen \.pa-player-notice\s*\{[^}]*transition:\s*opacity/u)
  assert.match(css, /\.pa-player\.is-fullscreen\.is-controls-hidden \.pa-player-notice\s*\{[^}]*opacity:\s*0/u)
})
