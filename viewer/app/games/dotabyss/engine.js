/**
 * DOTABYSS 剧情命令引擎：按源顺序推进命令流，负责等待、异步演出、跳过与回看。
 *
 * 这一层只做时间与游标，不碰 DOM。表现由注入的适配器执行（舞台、窗口、音频），
 * 因此同一套推进逻辑可以用在整页播放器、预览与测试里。
 *
 * 行为移植自参考实现的 ``story-engine.ts``：对白命令会停下来等用户推进；异步
 * 命令按脚本时间排队；快进把速率提到 8 倍但保留脚本时间轴，松开后立即恢复原速；
 * 回看通过重放命令重建状态，不依赖播放器自己记录撤销栈。
 *
 * @module viewer/app/games/dotabyss/engine
 */

/** @param {() => number} [now] - 秒级时钟。 @returns {() => number} 原时钟。 */
function defaultNow() {
  return performance.now() / 1000
}

/** @param {Function} callback - 回调。 @param {number} delay - 毫秒。 @returns {number} 定时器句柄。 */
function defaultSetTimer(callback, delay) {
  return globalThis.setTimeout(callback, delay)
}

/** @param {number} timer - 定时器句柄。 @returns {void} */
function defaultClearTimer(timer) {
  globalThis.clearTimeout(timer)
}

/** 会显式带时长的命令：取值列位置与参考实现一致。 */
const DURATION_INDEX = new Map([
  ['fade', 2],
  ['window', 1],
  ['bgmstop', 1],
  ['bgvstop', 1],
  ['sestop', 1],
])

/**
 * 取一条命令的等待时长。
 * @param {{op: string, args: unknown[]}} action - 命令。
 * @returns {number} 秒数；缺参数按 0。
 */
function durationOf(action) {
  const index = DURATION_INDEX.get(action.op) ?? 0
  const value = Number(action.args[index])
  return Number.isFinite(value) ? Math.max(0, value) : 0
}

/**
 * 判断一条命令是否是延迟触发的场景动作。
 *
 * 这类动作在推进下一句对白时提交，而不是当成一次性表情；否则回看时会丢掉
 * 整个场景切换。
 * @param {object|undefined} action - 命令。
 * @returns {boolean} 是 ``l2dmotion`` 且动作为 ``SceneNN`` 时返回 true。
 */
function isSceneTrigger(action) {
  return action?.op === 'l2dmotion' && /^Scene\d+$/iu.test(String(action.args[0] ?? '').trim())
}

/**
 * 剧情命令引擎。
 */
export class CommandEngine {
  /**
   * @param {object} program - 命令流程序，必须含 ``commands`` 数组。
   * @param {object} adapter - 表现适配器：``reset/stop/finish/reveal/stopVoice/restoreAudio/execute``。
   * @param {object} [options] - 时钟与回调注入。
   */
  constructor(program, adapter, {
    now = defaultNow,
    setTimer = defaultSetTimer,
    clearTimer = defaultClearTimer,
    onLine = () => {},
    onEnd = () => {},
    onError = () => {},
  } = {}) {
    if (!program || program.version !== 2 || !Array.isArray(program.commands)) {
      throw new Error('剧情命令流格式无效')
    }
    this.program = program
    this.adapter = adapter
    this.now = now
    this.setTimer = setTimer
    this.clearTimer = clearTimer
    this.onLine = onLine
    this.onEnd = onEnd
    this.onError = onError
    // 标签在编译期已校验过存在性，这里仍建索引，运行期不再猜。
    this.labels = new Map()
    program.commands.forEach((action, index) => {
      if (action?.label) this.labels.set(String(action.op).slice(1), index + 1)
    })
    this.rate = 1
    this.started = this.now()
    this.offset = 0
    this.pending = new Set()
    this.operations = new Set()
    this.generation = 0
    this.cursor = 0
    this.line = -1
    this.waiting = false
    this.running = false
    this.ended = false
    this.lineElapsed = 0
    this.readTimes = new Map()
    this.lineTimes = new Map()
    this.advanceTimes = new Map()
    this.clickWait = false
    this.clickPending = null
    this.rebuildTime = null
  }

  /** @returns {number} 脚本时间（秒），快进与回看都以它为准。 */
  get time() {
    return this.rebuildTime ?? (this.now() - this.started) * this.rate + (this.offset || 0)
  }

  /**
   * 切换快进。等待中的定时器按脚本时间重排，松开后不会丢掉延迟演出。
   * @param {boolean} enabled - 是否快进。
   * @returns {void}
   */
  setFastForward(enabled) {
    const rate = enabled ? 8 : 1
    if (rate === this.rate) return
    const time = this.time
    this.offset = time
    this.started = this.now()
    this.rate = rate
    for (const item of this.pending) {
      this.clearTimer(item.timer)
      item.timer = this.setTimer(item.complete, Math.max(0, (item.deadline - time) / rate) * 1000)
    }
  }

  /**
   * 取消等待中的命令。
   * @param {boolean} [stopOnly=false] - 只取消 ``STOP`` 模式，保留 ``CONT`` 与点击等待。
   * @returns {object[]} 被取消的条目，供调用方补执行场景触发。
   */
  cancelPending(stopOnly = false) {
    const cancelled = []
    for (const item of [...this.pending]) {
      if (stopOnly && item.mode !== 'STOP') continue
      this.clearTimer(item.timer)
      this.pending.delete(item)
      if (this.clickPending === item) this.clickPending = null
      item.resolve?.(false)
      cancelled.push(item)
    }
    return cancelled
  }

  /**
   * 结束当前的 ``waitorclick``。
   *
   * 点击只该放行这一个等待，同期排程的延迟演出（例如黑屏中的淡入）必须保留；
   * 早先这里复用 ``cancelPending(true)``，会把延迟淡入一起作废，画面停在黑屏。
   * @returns {boolean} 是否取消了等待中的点击停顿。
   */
  cancelClickWait() {
    const item = this.clickPending
    if (!item) return false
    this.clearTimer(item.timer)
    this.pending.delete(item)
    this.clickPending = null
    item.resolve?.(false)
    return true
  }

  /**
   * 按脚本时间等待。
   * @param {number} seconds - 秒数。
   * @param {number} [generation=this.generation] - 本次运行的代号。
   * @param {string} [mode='STOP'] - 取消模式；``CLICK`` 表示可被点击单独结束。
   * @param {object|null} [action=null] - 关联命令。
   * @returns {Promise<boolean>} 正常到时为 true，被取消为 false。
   */
  delay(seconds, generation = this.generation, mode = 'STOP', action = null) {
    if (!(seconds > 0)) return Promise.resolve(true)
    return new Promise((resolve) => {
      const item = {
        mode,
        resolve,
        action,
        deadline: this.time + seconds,
        complete: null,
        timer: null,
      }
      item.complete = () => {
        this.pending.delete(item)
        if (this.clickPending === item) this.clickPending = null
        resolve(generation === this.generation)
      }
      item.timer = this.setTimer(item.complete, (seconds / this.rate) * 1000)
      this.pending.add(item)
      if (mode === 'CLICK') this.clickPending = item
    })
  }

  /**
   * 从头开始，或从指定对白序号重建。
   * @param {{line?: number}} [options] - 起始对白序号。
   * @returns {Promise<void>}
   */
  async start({ line = 0 } = {}) {
    this.stop()
    const generation = ++this.generation
    this.started = this.now()
    this.offset = 0
    this.readTimes = new Map()
    this.lineTimes = new Map()
    this.advanceTimes = new Map()
    this.cursor = 0
    this.line = -1
    this.waiting = false
    this.ended = false
    await this.adapter.reset?.()
    if (generation !== this.generation) return
    if (line > 0) return this.seek(line, generation)
    return this.run(generation)
  }

  /**
   * 停止并清空所有等待。代际号递增后，旧的异步回调全部失效。
   * @returns {void}
   */
  stop() {
    this.generation += 1
    this.cancelPending()
    this.operations.clear()
    this.waiting = false
    this.running = false
    this.clickWait = false
    this.rebuildTime = null
    this.rate = 1
    this.adapter.stop?.()
  }

  /**
   * 执行一条命令。
   * @param {object} action - 命令。
   * @param {{instant?: boolean, silent?: boolean, time?: number}} [options] - 立即/静默/脚本时间。
   * @returns {Promise<unknown>}
   */
  execute(action, { instant = false, silent = false, time = this.time } = {}) {
    return this.adapter.execute(action, { instant, silent, time })
  }

  /**
   * 安排一条异步命令：先等延迟，再执行。
   * @param {object} action - 异步命令。
   * @param {number} generation - 运行代号。
   * @returns {void}
   */
  schedule(action, generation) {
    const mode = action.skipMode || 'STOP'
    const operation = (async () => {
      if (!await this.delay(action.delay || 0, generation, mode, action)) return
      if (generation !== this.generation) return
      await this.execute(action)
    })()
    this.operations.add(operation)
    operation
      .catch((error) => {
        if (generation === this.generation) this.onError(error)
      })
      .finally(() => this.operations.delete(operation))
  }

  /**
   * 从游标处一直跑到下一条对白或结尾。
   * @param {number} [generation=this.generation] - 运行代号。
   * @returns {Promise<void>}
   */
  async run(generation = this.generation) {
    if (this.running || this.ended || generation !== this.generation) return
    this.running = true
    try {
      let steps = 0
      while (this.cursor < this.program.commands.length && generation === this.generation) {
        // 跳转可能构成环；步数上限按命令数的四倍留出正常回跳余量。
        if (++steps > this.program.commands.length * 4 + 1) throw new Error('剧情脚本出现循环跳转')
        const action = this.program.commands[this.cursor++]
        if (action.label) continue
        if (action.op === 'labeljump') {
          const target = this.labels.get(String(action.args[0] ?? action.target ?? ''))
          if (target === undefined) throw new Error(`剧情跳转目标不存在: ${action.args[0] ?? ''}`)
          this.cursor = target
          continue
        }
        this.readTimes.set(action.source, this.time)
        if (action.dialogue !== undefined) {
          this.line = action.dialogue
          this.waiting = true
          this.lineTimes.set(this.line, this.time)
          await this.execute(action)
          if (generation !== this.generation) return
          this.onLine(action, this.line)
          return
        }
        if (action.async) {
          this.schedule(action, generation)
          continue
        }
        if (action.op === 'wait' || action.op === 'waitorclick') {
          const clickable = action.op === 'waitorclick'
          this.clickWait = clickable
          await this.delay(durationOf(action), generation, clickable ? 'CLICK' : 'STOP')
          this.clickWait = false
          continue
        }
        if (['asyncwait', 'asyncstopwait', 'asyncskipwait'].includes(action.op)) {
          await Promise.all([...this.operations])
          continue
        }
        await this.execute(action)
      }
      if (generation === this.generation) {
        this.ended = true
        this.waiting = false
        this.cancelPending()
        this.adapter.finish?.()
        this.onEnd()
      }
    } catch (error) {
      if (generation === this.generation) {
        this.waiting = false
        this.onError(error)
      }
    } finally {
      if (generation === this.generation) this.running = false
    }
  }

  /**
   * 推进：先补完正在打字的文本，再等下一句。
   * @returns {Promise<void>}
   */
  async next() {
    if (this.ended) return
    if (this.running) {
      // 黑屏 ``waitorclick`` 期间点击只结束这段等待；若顺手取消全部 STOP 排程，
      // 会把一秒后本该执行的淡入一起掐掉，黑屏就再也不会散去。
      if (this.clickWait) this.cancelClickWait()
      return
    }
    // 正在逐字显示时，第一次点击只补全，不跳到下一句。
    if (this.adapter.reveal?.()) return
    if (!this.waiting) {
      this.cancelPending(true)
      return
    }
    const generation = this.generation
    this.advanceTimes.set(this.line, this.time)
    this.waiting = false
    this.running = true
    this.adapter.stopVoice?.()
    try {
      for (const item of this.cancelPending(true)) {
        // 被取消的延迟场景动作要按推进顺序补上，不能当成普通表情丢掉。
        if (isSceneTrigger(item.action)) {
          if (generation !== this.generation) return
          await this.execute(item.action)
        }
      }
    } catch (error) {
      if (generation === this.generation) this.onError(error)
      return
    } finally {
      if (generation === this.generation) this.running = false
    }
    if (generation === this.generation) return this.run(generation)
  }

  /**
   * 重放到指定对白，重建舞台状态。
   * @param {number} line - 目标对白序号。
   * @param {number} [generation] - 内部使用的运行代号。
   * @returns {Promise<void>}
   */
  async seek(line, generation) {
    if (generation === undefined) {
      generation = ++this.generation
      this.cancelPending()
      this.operations.clear()
      this.waiting = false
      this.running = false
      this.clickWait = false
      this.clickPending = null
      this.rebuildTime = null
      this.rate = 1
      await this.adapter.reset?.({ keepActors: true, keepBackground: true })
      if (generation !== this.generation) return
    }
    this.cursor = 0
    this.waiting = false
    this.running = true
    this.ended = false
    try {
      let clock = 0
      let target = null
      const replay = []
      let delayed = []
      // 把到 until 为止的延迟动作放进重放列表；仍在未来的留在 delayed。
      const flush = (until) => {
        for (const item of delayed.filter((entry) => entry.time <= until)) replay.push(item)
        delayed = delayed.filter((item) => item.time > until)
      }
      let steps = 0
      while (this.cursor < this.program.commands.length && generation === this.generation) {
        if (++steps > this.program.commands.length * 4 + 1) throw new Error('剧情脚本出现循环跳转')
        const action = this.program.commands[this.cursor++]
        if (action.label) continue
        if (action.op === 'labeljump') {
          const targetIndex = this.labels.get(String(action.args[0] ?? action.target ?? ''))
          if (targetIndex === undefined) throw new Error(`剧情跳转目标不存在: ${action.args[0] ?? ''}`)
          this.cursor = targetIndex
          continue
        }
        clock = this.readTimes.get(action.source) ?? clock
        flush(clock)
        if (action.dialogue !== undefined) {
          clock = this.lineTimes.get(action.dialogue) ?? clock
          flush(clock)
          if (action.dialogue >= line) {
            target = action
            break
          }
          clock = this.advanceTimes.get(action.dialogue) ?? clock
          flush(clock)
          // 已推进的对白会取消 STOP 模式动作，只保留 CONT；重放时照此还原。
          for (const item of delayed) {
            if (item.action.skipMode !== 'CONT' && isSceneTrigger(item.action)) {
              replay.push({ ...item, time: clock })
            }
          }
          delayed = delayed.filter((item) => item.action.skipMode === 'CONT')
          continue
        }
        if (action.async) {
          delayed.push({ action, time: clock + (action.delay || 0) })
          continue
        }
        if (action.op === 'wait' || action.op === 'waitorclick') {
          clock += durationOf(action)
          continue
        }
        if (['asyncwait', 'asyncstopwait', 'asyncskipwait'].includes(action.op)) {
          clock = Math.max(clock, ...delayed.map((item) => item.time))
          flush(clock)
          continue
        }
        replay.push({ action, time: clock })
        if (DURATION_INDEX.has(action.op)) clock += durationOf(action)
      }
      if (!target) return
      this.rebuildTime = clock
      for (const item of replay.sort((left, right) => left.time - right.time || left.action.source - right.action.source)) {
        if (generation !== this.generation) return
        await this.execute(item.action, { instant: true, silent: true, time: item.time })
      }
      if (generation !== this.generation) return
      await this.adapter.restoreAudio?.()
      if (generation !== this.generation) return
      this.offset = clock
      this.started = this.now()
      this.rebuildTime = null
      for (const item of delayed) {
        this.schedule({ ...item.action, delay: Math.max(0, item.time - clock) }, generation)
      }
      this.line = target.dialogue
      this.waiting = true
      this.lineTimes.set(this.line, clock)
      await this.execute(target, { instant: true })
      if (generation === this.generation) this.onLine(target, this.line)
    } catch (error) {
      if (generation === this.generation) this.onError(error)
    } finally {
      if (generation === this.generation) {
        this.adapter.finishSeek?.()
        this.rebuildTime = null
        this.running = false
      }
    }
  }

  /**
   * 回到上一句。
   * @returns {Promise<void>|undefined}
   */
  previous() {
    if (this.line > 0) return this.seek(this.line - 1)
    return undefined
  }
}
