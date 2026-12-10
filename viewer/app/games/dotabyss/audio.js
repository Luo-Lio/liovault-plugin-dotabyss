/**
 * DOTABYSS 剧情音频：按通道管理语音、BGM、背景语音与音效。
 *
 * 每个通道一条 ``Audio`` 元素，音量与淡入淡出单独控制；页面切到后台时暂停，
 * 回来再续播。文件夹具与格式由资源库决定，这一层只认代际内相对路径。
 *
 * @module viewer/app/games/dotabyss/audio
 */

/** @param {Function} callback - 回调。 @param {number} delay - 毫秒。 @returns {number} 定时器句柄。 */
function defaultSetTimer(callback, delay) {
  return globalThis.setTimeout(callback, delay)
}

/** @param {number} timer - 定时器句柄。 @returns {void} */
function defaultClearTimer(timer) {
  globalThis.clearTimeout(timer)
}

/**
 * 剧情音频管理器。
 */
export class StoryAudio {
  /**
   * @param {object} [options] - 注入项。
   * @param {() => HTMLAudioElement} [options.createAudio] - 建音频元素。
   * @param {(path: string) => string} [options.asset] - 相对路径转地址。
   * @param {() => number} [options.now] - 毫秒时钟。
   * @param {Function} [options.setTimer] - 定时器。
   * @param {Function} [options.clearTimer] - 清定时器。
   */
  constructor({
    createAudio = () => new Audio(),
    asset = (value) => value,
    now = () => performance.now(),
    setTimer = defaultSetTimer,
    clearTimer = defaultClearTimer,
  } = {}) {
    this.createAudio = createAudio
    this.asset = asset
    this.now = now
    this.setTimer = setTimer
    this.clearTimer = clearTimer
    this.channels = new Map()
    this.levels = { voice: 1, bgm: 1, bgv: 1, se: 1 }
  }

  /**
   * 设置某类音频的总音量。
   * @param {'voice'|'bgm'|'bgv'|'se'} kind - 通道类型。
   * @param {number} value - 0 到 1。
   * @returns {void}
   */
  level(kind, value) {
    this.levels[kind] = Math.min(1, Math.max(0, value))
    for (const channel of this.channels.values()) {
      if (channel.kind === kind) channel.audio.volume = channel.gain * this.levels[kind]
    }
  }

  /**
   * 在指定时长内把通道音量渐变到目标值。
   * @param {object} channel - 通道。
   * @param {number} target - 目标增益。
   * @param {number} seconds - 秒数。
   * @returns {Promise<void>} 渐变完成。
   */
  ramp(channel, target, seconds) {
    if (channel.timer) this.clearTimer(channel.timer)
    const from = channel.gain
    const start = this.now()
    let settled
    const done = new Promise((resolve) => {
      settled = resolve
    })
    channel.cancelRamp?.()
    channel.cancelRamp = settled
    const step = () => {
      const progress = seconds > 0 ? Math.min(1, (this.now() - start) / (seconds * 1000)) : 1
      channel.gain = from + (target - from) * progress
      channel.audio.volume = Math.min(1, Math.max(0, channel.gain * this.levels[channel.kind]))
      if (progress < 1) {
        channel.timer = this.setTimer(step, 20)
      } else {
        channel.timer = null
        channel.cancelRamp = null
        settled()
      }
    }
    step()
    return done
  }

  /**
   * 播放一条音频；同名通道先停再换。
   * @param {string} tag - 通道名。
   * @param {string} path - 代际内相对路径。
   * @param {{kind?: string, loop?: boolean, fade?: number, volume?: number}} [options] - 播放参数。
   * @returns {object|null} 通道；没有路径时为 null。
   */
  play(tag, path, { kind = 'voice', loop = false, fade = 0, volume = 1 } = {}) {
    this.stop(tag)
    if (!path) return null
    const audio = this.createAudio()
    audio.src = this.asset(path)
    audio.loop = loop
    audio.preload = 'auto'
    const channel = { audio, kind, gain: fade > 0 ? 0 : volume, volume }
    this.channels.set(tag, channel)
    audio.volume = channel.gain * this.levels[kind]
    audio.play().catch(() => {})
    if (fade > 0) this.ramp(channel, volume, fade)
    return channel
  }

  /**
   * 把某个通道渐变到目标增益。
   * @param {string} tag - 通道名。
   * @param {number} target - 目标增益（0 到 1）。
   * @param {number} [seconds=0] - 渐变秒数。
   * @returns {Promise<void>} 渐变完成；通道不存在时立即返回。
   */
  fade(tag, target, seconds = 0) {
    const channel = this.channels.get(tag)
    if (!channel) return Promise.resolve()
    return this.ramp(channel, Math.min(1, Math.max(0, target)), seconds)
  }

  /**
   * 停止一个通道，可带淡出。
   * @param {string} tag - 通道名。
   * @param {number} [fade=0] - 淡出秒数。
   * @returns {Promise<void>}
   */
  async stop(tag, fade = 0) {
    const channel = this.channels.get(tag)
    if (!channel) return
    if (fade > 0) {
      await this.ramp(channel, 0, fade)
      if (this.channels.get(tag) !== channel) return
    }
    this.channels.delete(tag)
    if (channel.timer) this.clearTimer(channel.timer)
    channel.cancelRamp?.()
    channel.audio.pause()
    channel.audio.removeAttribute('src')
  }

  /** @returns {void} 停止全部通道。 */
  stopAll() {
    for (const tag of [...this.channels.keys()]) this.stop(tag)
  }

  /** @returns {void} 页面不可见时暂停。 */
  pauseAll() {
    for (const channel of this.channels.values()) {
      channel.pausedByPage = !channel.audio.paused && !channel.audio.ended
      channel.audio.pause()
    }
  }

  /** @returns {void} 页面恢复可见时续播。 */
  resumeAll() {
    for (const channel of this.channels.values()) {
      if (!channel.pausedByPage) continue
      channel.pausedByPage = false
      channel.audio.play().catch(() => {})
    }
  }

  /** @returns {void} 重播当前语音。 */
  replayVoice() {
    const audio = this.channels.get('voice')?.audio
    if (!audio) return
    audio.currentTime = 0
    audio.play().catch(() => {})
  }

  /** @returns {boolean} 语音是否正在播放。 */
  get voicePlaying() {
    const audio = this.channels.get('voice')?.audio
    return Boolean(audio) && !audio.paused && !audio.ended
  }

  /** @returns {boolean} 任一音频通道正在播放。 */
  get anyPlaying() {
    for (const channel of this.channels.values()) {
      if (!channel.audio.paused && !channel.audio.ended) return true
    }
    return false
  }
}
