/**
 * 按住剧情窗口快进：长按超过阈值后连续推进，松开立即停。
 *
 * 与参考播放器一致的行为：
 *
 * - 按住 ``holdDelay``（默认 400 ms）后进入快进，每 ``interval``（默认 90 ms）
 *   推进一句，同时由调用方打开脚本快进（定时器按脚本时间重排）；
 * - 移动超过 12 像素或指针跑出宿主范围就取消，避免误触；
 * - 快进期间产生的 click 被吞掉；松开后 350 ms 内的 click 也吞掉，否则松手
 *   会被当成一次普通点击，多推进一句。
 *
 * 计时器与时钟都可注入，测试不必等真实时间。
 */

/** @param {Function} run - 回调。 @param {number} delay - 毫秒。 @returns {number} 句柄。 */
const schedule = (run, delay) => globalThis.setTimeout(run, delay)

/** @param {number} timer - 句柄。 @returns {void} */
const cancel = (timer) => globalThis.clearTimeout(timer)

/** 判定“移动过”的容差（CSS 像素）。 */
const MOVE_SLOP = 12

/** 松开后继续吞掉 click 的时长（毫秒）。 */
const CLICK_SUPPRESS = 350

/** 全部在宿主上捕获的事件。 */
const LISTENERS = [
  ['pointerdown', 'down'],
  ['pointermove', 'move'],
  ['pointerup', 'up'],
  ['pointercancel', 'up'],
  ['lostpointercapture', 'up'],
  ['click', 'click'],
  ['contextmenu', 'context'],
]

export class HoldForward {
  /**
   * @param {HTMLElement} root - 接收指针事件的宿主（剧情舞台）。
   * @param {object} options - 行为参数。
   * @param {(event: PointerEvent) => boolean} options.canStart - 这次按下是否允许开始计时。
   * @param {(active: boolean) => void} options.onChange - 快进开关回调。
   * @param {() => void} options.onAdvance - 每次重复推进。
   * @param {Function} [options.setTimer] - 定时器，默认 ``setTimeout``。
   * @param {Function} [options.clearTimer] - 清除定时器，默认 ``clearTimeout``。
   * @param {() => number} [options.now] - 时钟，默认 ``performance.now``。
   * @param {number} [options.holdDelay=400] - 进入快进前的按住时长（毫秒）。
   * @param {number} [options.interval=90] - 快进重复间隔（毫秒）。
   */
  constructor(root, {
    canStart,
    onChange,
    onAdvance,
    setTimer = schedule,
    clearTimer = cancel,
    now = () => performance.now(),
    holdDelay = 400,
    interval = 90,
  } = {}) {
    this.root = root
    this.canStart = canStart
    this.onChange = onChange
    this.onAdvance = onAdvance
    this.setTimer = setTimer
    this.clearTimer = clearTimer
    this.now = now
    this.holdDelay = holdDelay
    this.interval = interval
    /** 是否已进入快进。 */
    this.active = false
    /** 正在按住的指针 id；未按下为 ``null``。 */
    this.pointer = null
    /** 在这个时刻之前吞掉 click。 */
    this.suppressUntil = 0
    this.origin = [0, 0]
    this.timer = null
    this.repeat = null

    /** @param {PointerEvent} event - 按下。 @returns {void} */
    this.down = (event) => {
      if (event.button !== 0 || event.isPrimary === false) return
      if (this.pointer !== null || !this.canStart?.(event)) return
      this.suppressUntil = 0
      this.pointer = event.pointerId
      this.origin = [event.clientX, event.clientY]
      try {
        this.root.setPointerCapture?.(event.pointerId)
      } catch {
        // 指针捕获在部分环境不可用；没有它只是移出宿主时晚一拍取消。
      }
      this.timer = this.setTimer(() => {
        this.timer = null
        if (this.pointer === null) return
        this.active = true
        // 快进期间产生的 click 全部属于这次按住，一律吞掉。
        this.suppressUntil = Infinity
        this.onChange?.(true)
        this.tick()
      }, this.holdDelay)
    }

    /** @param {PointerEvent} event - 移动。 @returns {void} */
    this.move = (event) => {
      if (event.pointerId !== this.pointer) return
      const rect = this.root.getBoundingClientRect?.()
      if (!rect) return
      const outside = event.clientX < rect.left || event.clientX > rect.right
        || event.clientY < rect.top || event.clientY > rect.bottom
      const moved = !this.active
        && Math.hypot(event.clientX - this.origin[0], event.clientY - this.origin[1]) > MOVE_SLOP
      if (outside || moved) this.stop()
    }

    /** @param {PointerEvent} event - 抬起或取消。 @returns {void} */
    this.up = (event) => {
      if (event.pointerId === this.pointer) this.stop()
    }

    /** @param {MouseEvent} event - 按压结束后浏览器补发的 click。 @returns {void} */
    this.click = (event) => {
      if (this.now() >= this.suppressUntil) return
      this.suppressUntil = 0
      event.preventDefault?.()
      event.stopImmediatePropagation?.()
    }

    /** @param {MouseEvent} event - 右键。 @returns {void} */
    this.context = (event) => {
      if (this.pointer !== null) event.preventDefault?.()
    }

    this.blur = () => this.stop()
    this.visibility = () => {
      if (root.ownerDocument?.hidden) this.stop()
    }

    this.bind(true)
  }

  /**
   * 挂上或摘掉指针监听。
   * @param {boolean} on - true 挂上，false 摘掉。
   * @returns {void}
   */
  bind(on) {
    const method = on ? 'addEventListener' : 'removeEventListener'
    for (const [type, key] of LISTENERS) {
      this.root[method]?.(type, this[key], { capture: true })
    }
    const view = this.root.ownerDocument?.defaultView
    view?.[method]?.('blur', this.blur)
    this.root.ownerDocument?.[method]?.('visibilitychange', this.visibility)
  }

  /** @returns {void} 每 ``interval`` 推进一次，直到松开。 */
  tick() {
    if (!this.active) return
    this.onAdvance?.()
    if (!this.active) return
    this.repeat = this.setTimer(() => this.tick(), this.interval)
  }

  /** @returns {void} 结束按住并恢复 click 判定。 */
  stop() {
    if (this.timer !== null) this.clearTimer(this.timer)
    if (this.repeat !== null) this.clearTimer(this.repeat)
    this.timer = null
    this.repeat = null
    const pointer = this.pointer
    this.pointer = null
    if (this.active) {
      this.active = false
      this.suppressUntil = this.now() + CLICK_SUPPRESS
      this.onChange?.(false)
    }
    try {
      if (pointer !== null) this.root.releasePointerCapture?.(pointer)
    } catch {
      // 指针早已释放时浏览器会抛错；这里不影响状态。
    }
  }

  /** @returns {void} 摘掉监听并结束按住。 */
  destroy() {
    this.stop()
    this.bind(false)
  }
}
