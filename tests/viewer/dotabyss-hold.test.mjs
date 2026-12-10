import assert from 'node:assert/strict'
import test from 'node:test'
import { HoldForward } from '../../viewer/app/games/dotabyss/hold-forward.js'

/** 伪造宿主元素：记录监听器，提供指针捕获与矩形。 @returns {object} 宿主替身。 */
function fakeRoot() {
  const handlers = new Map()
  const docHandlers = new Map()
  return {
    handlers,
    docHandlers,
    ownerDocument: {
      hidden: false,
      defaultView: {
        addEventListener(type, fn) { docHandlers.set(type, fn) },
        removeEventListener(type) { docHandlers.delete(type) },
      },
      addEventListener(type, fn) { docHandlers.set(type, fn) },
      removeEventListener(type) { docHandlers.delete(type) },
    },
    getBoundingClientRect: () => ({ left: 0, top: 0, right: 100, bottom: 100 }),
    setPointerCapture() {},
    releasePointerCapture() {},
    hasPointerCapture: () => false,
    addEventListener(type, fn) {
      const list = handlers.get(type) ?? []
      list.push(fn)
      handlers.set(type, list)
    },
    removeEventListener(type, fn) {
      handlers.set(type, (handlers.get(type) ?? []).filter((item) => item !== fn))
    },
    /** @param {string} type - 事件名。 @param {object} event - 事件对象。 @returns {void} */
    emit(type, event) {
      for (const fn of handlers.get(type) ?? []) fn(event)
    },
  }
}

/** 伪造指针事件。 @param {object} [changes] - 覆盖字段。 @returns {object} 事件。 */
function pointer(changes = {}) {
  let prevented = false
  let stopped = false
  return {
    button: 0,
    isPrimary: true,
    pointerId: 1,
    clientX: 50,
    clientY: 50,
    preventDefault() { prevented = true },
    stopImmediatePropagation() { stopped = true },
    get prevented() { return prevented },
    get stopped() { return stopped },
    ...changes,
  }
}

/**
 * 建一个假时钟与定时器队列，便于精确推进。
 * @returns {{setTimer: Function, clearTimer: Function, now: Function, advance: Function, pending: Function}} 时钟。
 */
function fakeClock() {
  const timers = new Map()
  let seq = 0
  let clock = 0
  return {
    setTimer(fn, delay) {
      const id = ++seq
      timers.set(id, { fn, at: clock + delay })
      return id
    },
    clearTimer(id) { timers.delete(id) },
    now: () => clock,
    pending: () => timers.size,
    /** @param {number} ms - 前进的毫秒数。 @returns {void} */
    advance(ms) {
      const until = clock + ms
      for (;;) {
        const due = [...timers.entries()]
          .filter(([, item]) => item.at <= until)
          .sort((left, right) => left[1].at - right[1].at)[0]
        if (!due) break
        clock = due[1].at
        timers.delete(due[0])
        due[1].fn()
      }
      clock = until
    },
  }
}

/**
 * 组装一次按住流程。
 * @param {object} [changes] - 覆盖构造参数。
 * @returns {object} 舞台、时钟与回调记录。
 */
function harness(changes = {}) {
  const root = fakeRoot()
  const clock = fakeClock()
  const events = []
  const hold = new HoldForward(root, {
    canStart: () => true,
    onChange: (active) => events.push(['change', active]),
    onAdvance: () => events.push(['advance']),
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    now: clock.now,
    ...changes,
  })
  return { root, clock, hold, events }
}

test('按住 400ms 进入快进,每 90ms 推进一次,松开立即停', () => {
  const { root, clock, hold, events } = harness()

  root.emit('pointerdown', pointer())
  clock.advance(399)
  // 还没到阈值，什么都没发生。
  assert.deepEqual(events, [])

  clock.advance(1)
  assert.deepEqual(events, [['change', true], ['advance']])
  clock.advance(90)
  assert.equal(events.filter((item) => item[0] === 'advance').length, 2)

  root.emit('pointerup', pointer())
  assert.deepEqual(events.at(-1), ['change', false])
  // 松开后不再推进。
  clock.advance(500)
  assert.equal(events.filter((item) => item[0] === 'advance').length, 2)
  assert.equal(hold.active, false)
})

test('快进期间吞掉 click,松开后 350ms 内的 click 也吞掉', () => {
  const { root, clock, events } = harness()
  root.emit('pointerdown', pointer())
  clock.advance(400)
  assert.deepEqual(events.slice(0, 2), [['change', true], ['advance']])

  const during = pointer()
  root.emit('click', during)
  assert.equal(during.prevented, true)
  assert.equal(during.stopped, true)

  root.emit('pointerup', pointer())
  const justAfter = pointer()
  root.emit('click', justAfter)
  assert.equal(justAfter.prevented, true)

  clock.advance(351)
  const later = pointer()
  root.emit('click', later)
  assert.equal(later.prevented, false)
})

test('按下后移动超过 12 像素就不进入快进,移出宿主则中断快进', () => {
  const { root, clock, hold, events } = harness()

  root.emit('pointerdown', pointer())
  root.emit('pointermove', pointer({ clientX: 63 }))
  clock.advance(400)
  assert.deepEqual(events, [])
  assert.equal(root.handlers.get('pointerup').length, 1)

  root.emit('pointerdown', pointer())
  clock.advance(400)
  assert.deepEqual(events, [['change', true], ['advance']])

  root.emit('pointermove', pointer({ clientX: 140 }))
  assert.deepEqual(events.at(-1), ['change', false])
  assert.equal(hold.active, false)
})

test('未允许开始、非主键与多指按下都不计时', () => {
  const { root, clock, events } = harness({ canStart: (event) => event.clientX > 999 })

  root.emit('pointerdown', pointer())
  root.emit('pointerdown', pointer({ isPrimary: false, pointerId: 2 }))
  root.emit('pointerdown', pointer({ button: 2, pointerId: 3 }))
  clock.advance(2000)
  assert.deepEqual(events, [])

  // 允许开始时同一次按下只保留一个计时器。
  const allowed = harness()
  allowed.root.emit('pointerdown', pointer())
  allowed.root.emit('pointerdown', pointer({ pointerId: 9 }))
  assert.equal(allowed.clock.pending(), 1)
})

test('推进回调里停止后不再排下一次,销毁会摘掉全部监听', () => {
  const root = fakeRoot()
  const clock = fakeClock()
  let hold = null
  let count = 0
  hold = new HoldForward(root, {
    canStart: () => true,
    onChange: () => {},
    onAdvance: () => {
      count += 1
      if (count === 2) hold.stop()
    },
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    now: clock.now,
  })

  root.emit('pointerdown', pointer())
  clock.advance(400)
  clock.advance(90)
  assert.equal(count, 2)
  const after = count
  clock.advance(1000)
  assert.equal(count, after)
  assert.equal(hold.active, false)

  hold.destroy()
  assert.equal(root.handlers.get('pointerdown')?.length ?? 0, 0)
  assert.equal(root.docHandlers.size, 0)
  clock.advance(1000)
  assert.equal(count, after)
})

test('窗口失焦与页面隐藏都会结束快进', () => {
  const { root, clock, hold, events } = harness()
  root.emit('pointerdown', pointer())
  clock.advance(400)
  root.docHandlers.get('blur')()
  assert.deepEqual(events.at(-1), ['change', false])
  assert.equal(hold.active, false)

  root.emit('pointerdown', pointer())
  clock.advance(400)
  root.ownerDocument.hidden = true
  root.docHandlers.get('visibilitychange')()
  assert.equal(hold.active, false)
})
