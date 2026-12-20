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

/** 语音播放时背景语音保留的音量比例。 */
const VOICE_DUCK_FACTOR = 0.35
/** @type {Record<string, string[]>} 由某类音频压低的目标类别。 */
const DUCK_TARGETS = { voice: ['bgv'] }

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
    createAudioContext = () => {
      const Context = globalThis.AudioContext || globalThis.webkitAudioContext
      return Context ? new Context() : null
    },
  } = {}) {
    this.createAudio = createAudio
    this.asset = asset
    this.now = now
    this.setTimer = setTimer
    this.clearTimer = clearTimer
    this.createAudioContext = createAudioContext
    // 口型分析用的 WebAudio 上下文按需创建；没有 WebAudio 时保持 undefined，
    // 语音照常播放，只是没有口型。
    this.context = undefined
    this.channels = new Map()
    this.levels = { voice: 1, bgm: 1, bgv: 1, se: 1 }
    this.ducks = new Map()
  }

  /**
   * 计算通道实际音量。
   * @param {object} channel - 通道。
   * @returns {number} 应写入音频元素的音量。
   */
  channelVolume(channel) {
    return Math.min(1, Math.max(0, channel.gain * (this.levels[channel.kind] ?? 1) * this.duckFactor(channel.kind)))
  }

  /**
   * 取某类音频当前受到的 duck 系数。
   * @param {string} kind - 通道类型。
   * @returns {number} duck 系数。
   */
  duckFactor(kind) {
    let factor = 1
    for (const [source, state] of this.ducks) {
      if ((!state.active && state.channels.size === 0) || !DUCK_TARGETS[source]?.includes(kind)) continue
      factor = Math.min(factor, state.factor)
    }
    return factor
  }

  /** @returns {void} 重新计算所有通道的实际音量。 */
  refreshVolumes() {
    for (const channel of this.channels.values()) channel.audio.volume = this.channelVolume(channel)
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
      if (channel.kind === kind) channel.audio.volume = this.channelVolume(channel)
    }
  }

  /**
   * 压低某类音频；可按通道对象登记，避免旧通道结束时解除新通道的 duck。
   * @param {string} kind - 发起 duck 的通道类型。
   * @param {number} factor - 目标音量比例。
   * @param {object|null} [channel=null] - 发起 duck 的具体通道。
   * @returns {void}
   */
  duck(kind, factor, channel = null) {
    const value = Number.isFinite(factor) ? Math.min(1, Math.max(0, factor)) : 1
    const state = this.ducks.get(kind) ?? { active: false, channels: new Set(), factor: value }
    state.factor = value
    if (channel) state.channels.add(channel)
    else state.active = true
    this.ducks.set(kind, state)
    this.refreshVolumes()
  }

  /**
   * 解除某类音频的 duck。
   * @param {string} kind - 发起 duck 的通道类型。
   * @param {object|null} [channel=null] - 需要解除的具体通道；省略时解除全部。
   * @returns {void}
   */
  release(kind, channel = null) {
    const state = this.ducks.get(kind)
    if (!state) return
    if (channel) state.channels.delete(channel)
    else {
      state.active = false
      state.channels.clear()
    }
    if (!state.active && state.channels.size === 0) this.ducks.delete(kind)
    this.refreshVolumes()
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
      channel.audio.volume = this.channelVolume(channel)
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
    const channel = { audio, kind, gain: fade > 0 ? 0 : volume, volume, onEnded: null }
    this.channels.set(tag, channel)
    if (kind === 'voice') {
      channel.onEnded = () => {
        if (this.channels.get(tag) !== channel) return
        this.release('voice', channel)
      }
      if (typeof audio.addEventListener === 'function') audio.addEventListener('ended', channel.onEnded)
      else audio.onended = channel.onEnded
      this.duck('voice', VOICE_DUCK_FACTOR, channel)
      this.attachAnalyser(channel)
    }
    audio.volume = this.channelVolume(channel)
    audio.play().catch(() => {})
    if (fade > 0) this.ramp(channel, volume, fade)
    return channel
  }

  /**
   * 给语音通道接上频谱分析，供动态 CG 的口型使用。
   *
   * 只对语音做：BGM 与音效不驱动口型。没有 WebAudio 或浏览器拒绝时静默跳过，
   * 语音仍按原来的 ``Audio`` 元素播放，不因为分析失败而变哑。
   *
   * @param {object} channel - 语音通道。
   * @returns {void}
   */
  attachAnalyser(channel) {
    if (this.context === undefined) {
      try {
        this.context = this.createAudioContext()
      } catch {
        this.context = null
      }
    }
    const context = this.context
    if (!context || typeof context.createMediaElementSource !== 'function') return
    let source = null
    try {
      source = context.createMediaElementSource(channel.audio)
      const analyser = context.createAnalyser()
      analyser.fftSize = 256
      analyser.smoothingTimeConstant = 0.65
      source.connect(analyser)
      analyser.connect(context.destination)
      channel.source = source
      channel.analyser = analyser
      channel.samples = new Uint8Array(analyser.fftSize)
      context.resume?.().catch(() => {})
    } catch {
      // 分析链建不起来时把声音接回输出，别因为接管了音频源而静音。
      try {
        source?.connect(context.destination)
      } catch {}
      channel.source = source
      channel.analyser = null
    }
  }

  /**
   * 当前语音的响度，0 到 1，供口型开合使用。
   *
   * 用波形数据的均方根近似说话音量；没有说话声时返回 0。没有分析器（无
   * WebAudio、测试环境）也返回 0，调用方据此保持嘴部动画原样。
   *
   * @returns {number} 口型开合程度。
   */
  voiceLevel() {
    const channel = this.channels.get('voice')
    const analyser = channel?.analyser
    if (!analyser || !channel.samples) return 0
    analyser.getByteTimeDomainData(channel.samples)
    let sum = 0
    for (const sample of channel.samples) {
      const value = (sample - 128) / 128
      sum += value * value
    }
    const rms = Math.sqrt(sum / channel.samples.length)
    // 说话声的 RMS 通常不到 0.2，放大后落在口型开合的有效区间；底噪先切掉。
    return Math.min(1, Math.max(0, (rms - 0.01) * 4))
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
    this.release(channel.kind, channel)
    if (channel.onEnded) {
      channel.audio.removeEventListener?.('ended', channel.onEnded)
      if (channel.audio.onended === channel.onEnded) channel.audio.onended = null
    }
    channel.source?.disconnect?.()
    channel.analyser?.disconnect?.()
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
    const channel = this.channels.get('voice')
    if (!channel) return
    this.duck('voice', VOICE_DUCK_FACTOR, channel)
    channel.audio.currentTime = 0
    channel.audio.play().catch(() => {})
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
