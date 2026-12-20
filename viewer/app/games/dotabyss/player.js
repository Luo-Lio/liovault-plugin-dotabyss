/**
 * DOTABYSS 播放器：把命令流接到舞台、文本与音频，并管理自动播放与快进。
 *
 * 这一层是参考实现 ``story-player.ts`` 的移植版，先覆盖背景、立绘、相机、转场、
 * 音效、文本、Live2D、原生窗口与点击粒子；没实现的命令不会静默消失，统一记进
 * ``unhandled``，由页面显示数量。
 *
 * @module viewer/app/games/dotabyss/player
 */

import { CommandEngine } from './engine.js'
import { StoryAudio } from './audio.js'
import { StoryScene } from './scene.js'
import { GlyphPainter, NativeWindow } from './nativeui.js'
import { StoryUi } from './storyui.js'
import { LiveStage } from './live2d.js'
import { DotabyssClickEffect } from './click-effect.js'
import { registerPausable } from '../../core/media-session.js'
import { DEFAULT_MOSAIC_SCALE, live2dPixelBudget, normalizeMosaicScale } from '../../core/playback-settings.js'
import { parseLive2d, parsePortraitScene, parseWindow } from './dotabyss-catalog.js'

const DESIGN_WIDTH = 1920
const WINDOW_CACHE_LIMIT = 4
const parsedWindowCache = new Map()
const pendingWindowLoads = new Map()
/** 自动播放时每句停留的毫秒数。 */
const AUTO_WAIT = 1400
/** 逐字显示每个字的间隔（毫秒）。 */
const TYPE_INTERVAL = 24
/** 淡入淡出覆盖层的颜色名；脚本只给三个固定色。 */
const COLORS = { black: '#000000', white: '#ffffff', red: '#ff0000' }
/**
 * 原生对话框的最小视口宽度（CSS 像素）。
 *
 * 原版界面按 1920×1080 设计，缩到手机宽度后对话框文字只剩 11～12 px，
 * 菜单按钮更是画在画布里、触摸点不到。窄屏改用页面自己的文本框与控件。
 */
export const NATIVE_WINDOW_MIN_WIDTH = 640

/**
 * 该视口宽度下是否使用原生对话框。
 * @param {unknown} width - 视口宽度（CSS 像素）。
 * @returns {boolean} 宽度够宽（或读不到宽度）时为 true。
 */
export function prefersNativeWindow(width) {
  const value = Number(width)
  return !(Number.isFinite(value) && value < NATIVE_WINDOW_MIN_WIDTH)
}

/** @param {unknown} value - 参数。 @returns {boolean} 是否开启。 */
function enabled(value) {
  return /^(on|true|1)$/iu.test(String(value ?? ''))
}

/** @param {unknown} value - 参数。 @param {number} [fallback=0] - 缺省值。 @returns {number} 有限数值。 */
function number(value, fallback = 0) {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : fallback
}

/**
 * 把脚本正文还原成可上屏的纯文本。
 * @param {unknown} value - 原始单元格。
 * @returns {string} 去标记、换行已还原的文本。
 */
export function plainStoryText(value) {
  return String(value ?? '')
    .replace(/<user>/giu, '你')
    .replace(/<br\s*\/?\s*>/giu, '\n')
    .replace(/<\/?(?:color|size|b|i|ruby|rt|font|emoji)(?:=[^>]*)?>/giu, '')
    .replace(/<[^<>]{1,64}>/gu, '')
    .replace(/\\n/gu, '\n')
    .replace(/\r/gu, '')
    .trim()
}

/**
 * 把代际相对路径拼成同源地址。
 * @param {string} base - 代际根地址（以 ``/`` 结尾）。
 * @param {string} path - 代际内相对路径。
 * @returns {string} 编码后的地址。
 */
export function assetUrl(base, path) {
  const root = base.endsWith('/') ? base : `${base}/`
  return root + String(path).split('/').map((part) => encodeURIComponent(part)).join('/')
}

/** 清空原生窗口文档缓存。 */
export function clearDotabyssWindowCache() {
  parsedWindowCache.clear()
  pendingWindowLoads.clear()
}

/**
 * 以完整 URL 读取并复用已校验的窗口文档。
 * @param {string} url - 代际内窗口文档的完整 URL。
 * @param {() => Promise<object>} load - 读取并校验文档。
 * @returns {Promise<object>} 校验后的窗口文档。
 */
function cachedWindow(url, load) {
  if (parsedWindowCache.has(url)) return Promise.resolve(parsedWindowCache.get(url))
  const pending = pendingWindowLoads.get(url)
  if (pending) return pending

  const request = Promise.resolve().then(load).then((parsed) => {
    if (pendingWindowLoads.get(url) === request) {
      pendingWindowLoads.delete(url)
      parsedWindowCache.set(url, parsed)
      while (parsedWindowCache.size > WINDOW_CACHE_LIMIT) {
        parsedWindowCache.delete(parsedWindowCache.keys().next().value)
      }
    }
    return parsed
  }, (error) => {
    if (pendingWindowLoads.get(url) === request) pendingWindowLoads.delete(url)
    throw error
  })
  pendingWindowLoads.set(url, request)
  return request
}

/**
 * DOTABYSS 播放器。
 */
export class DotabyssPlayer {
  /**
   * @param {object} options - 播放参数。
   * @param {HTMLElement} options.host - 舞台宿主（现有 ``.pa-frame``）。
   * @param {object} options.nodes - 文本节点：``text/dialogue/speaker/line/narration``。
   * @param {object} options.program - 命令流程序。
   * @param {object} options.story - 目录条目（标题、系列等）。
   * @param {string} options.assetBase - 代际根地址。
   * @param {string} [options.sceneBase] - 派生目录根；分层立绘与原生窗口文档在这里。
   * @param {string|null} [options.windowPath] - 原生对话框文档的派生相对路径；为空时只用 CSS 文本框。
   * @param {boolean} [options.nativeWindow=true] - 是否启用原生对话框；窄屏关闭它，改用页面文本与控件。
   * @param {object} [options.live2d] - 动态 CG 模型表：``l2dshow`` 的参数 → 派生文档路径。
   * @param {boolean} [options.smooth] - 流畅模式：降低 Live2D 像素预算并关闭泛光与色差。
   * @param {number} [options.mosaicScale] - 马赛克强度档位：1 标准，0.5 弱码，0.25 更弱。
   * @param {number} [options.live2dScale] - 动态 CG 取景缩放：1 原版，小于 1 拉远看全。
   * @param {Function} [options.fetchImpl] - 可注入 fetch。
   * @param {(name: string) => string} [options.translateName] - 仅用于对白说话人显示的名称转换。
   * @param {(text: string) => string} [options.translateStoryText] - 剧情正文的显示转换。
   * @param {(title: string) => string} [options.translateStoryTitle] - 标题覆盖层的显示转换。
   * @param {Function} [options.onLine] - 每句对白回调。
   * @param {Function} [options.onEnd] - 播放结束回调。
   * @param {Function} [options.onError] - 错误回调。
   * @param {Function} [options.onUnhandled] - 未实现命令回调。
   * @param {Function} [options.onMissingAudio] - 音频尚未导出的回调。
   * @param {Function} [options.onWindowNotice] - 原生窗口不可用、退回 CSS 文本框时的提示回调。
   * @param {Function} [options.onLive2dNotice] - 动态 CG 不可用或动作缺失时的提示回调。
   */
  constructor({
    host,
    nodes,
    program,
    story,
    assetBase,
    sceneBase = assetBase,
    windowPath = null,
    nativeWindow = true,
    live2d = {},
    smooth = false,
    mosaicScale = DEFAULT_MOSAIC_SCALE,
    live2dScale = 1,
    fetchImpl = globalThis.fetch,
    translateName = (name) => name,
    translateStoryText = (text) => text,
    translateStoryTitle = (title) => title,
    onLine = () => {},
    onEnd = () => {},
    onError = () => {},
    onUnhandled = () => {},
    onMissingAudio = () => {},
    onWindowNotice = () => {},
    onLive2dNotice = () => {},
  }) {
    this.host = host
    this.nodes = nodes
    this.program = program
    this.story = { ...story, program, actors: program.actors ?? {} }
    this.assetBase = assetBase
    this.sceneBase = sceneBase
    this.windowPath = windowPath
    this.nativeWindow = nativeWindow !== false
    this.onWindowNotice = onWindowNotice
    this.window = null
    this.windowNote = ''
    this.windowVisible = true
    // 原版菜单/弹窗；原生窗口导出失败时保持 null，播放层退回页面按钮。
    this.ui = null
    this.uiVisible = true
    // 点击粒子；窗口文档没有 click 字段时保持 null。
    this.click = null
    this.painter = null
    this.textInterval = TYPE_INTERVAL
    // 弹窗打开期间暂停自动播放；参考实现的 StoryUi 也通过 hold.stop() 做同一件事。
    this.holdActive = false
    this.hold = {
      stop: () => { this.holdActive = true },
      start: () => { this.holdActive = false; this.lineAt = performance.now() },
    }
    this.live2d = live2d
    // 流畅模式在建播放器时定档：LiveStage 首次显示模型时按它选预算与后期。
    // 切换档位由页面重挂播放器完成，不在播放中热改渲染缓冲。
    this.smooth = Boolean(smooth)
    // 马赛克档位只改块大小，可以在播放中热切；不重建渲染缓冲。
    this.mosaicScale = normalizeMosaicScale(mosaicScale)
    // 动态 CG 取景缩放；只重算相机，不重建渲染缓冲。
    this.live2dScale = Number.isFinite(Number(live2dScale)) && Number(live2dScale) > 0
      ? Math.min(3, Math.max(0.25, Number(live2dScale)))
      : 1
    this.onLive2dNotice = onLive2dNotice
    this.translateName = typeof translateName === 'function' ? translateName : (name) => name
    this.translateStoryText = typeof translateStoryText === 'function' ? translateStoryText : (text) => text
    this.translateStoryTitle = typeof translateStoryTitle === 'function' ? translateStoryTitle : (title) => title
    this.live = null
    this.live2dId = ''
    this.live2dNote = ''
    // 绑定成普通函数：直接把 window.fetch 存成方法再 ``this.fetchImpl(...)`` 调用
    // 会让 this 变成播放器实例，浏览器抛 "Illegal invocation"。
    this.fetchImpl = (input, init) => fetchImpl(input, init)
    this.onLine = onLine
    this.onEnd = onEnd
    this.onError = onError
    this.onUnhandled = onUnhandled
    this.onMissingAudio = onMissingAudio
    this.token = 0
    this.animations = new Set()
    this.auto = false
    this.fastForward = false
    this.typing = false
    this.fullText = ''
    this.textSource = ''
    this.speakerRaw = ''
    this.speakerName = ''
    this.narrationMode = false
    this.line = -1
    this.lineAt = performance.now()
    this.typeTimer = 0
    this.unhandledCommands = new Map()
    this.missingAudio = new Map()
    this.silentAudio = new Map()
    this.destroyed = false
    this.pausedByPage = false
    this.seekRebuilding = false
    this.seekBackgroundTouched = false
    this.mount()
    this.audio = new StoryAudio({ asset: (path) => this.asset(path) })
    this.unregisterMedia = registerPausable({
      isPlaying: () => this.auto || this.audio.anyPlaying,
      pause: () => this.pauseMedia(),
      resume: () => this.resumeMedia(),
    })
    this.engine = new CommandEngine(program, {
      reset: (options) => this.reset(options),
      stop: () => this.stopVisuals(),
      finishSeek: () => this.finishSeek(),
      finish: () => this.audio.stopAll(),
      reveal: () => this.reveal(),
      stopVoice: () => {
        this.audio.stop('voice')
        this.audio.stop('log-voice')
      },
      restoreAudio: () => this.restoreAudio(),
      execute: (action, options) => this.execute(action, options),
    }, {
      onLine: (action, line) => {
        this.line = line
        this.lineAt = performance.now()
        this.onLine(action, line)
      },
      onEnd: () => {
        this.typing = false
        this.onEnd()
      },
      onError: (error) => this.onError(error),
    })
    this.autoTimer = globalThis.setInterval(() => this.tickAuto(), 120)
  }

  /** @returns {void} 页面失焦或隐藏时暂停剧情音频与自动推进。 */
  pauseMedia() {
    this.pausedByPage = true
    this.audio.pauseAll()
  }

  /** @returns {void} 页面恢复前台时续播由页面暂停的音频。 */
  resumeMedia() {
    this.pausedByPage = false
    this.audio.resumeAll()
  }

  /**
   * 建舞台 DOM，并缩放到宿主宽度。
   * @returns {void}
   */
  mount() {
    const doc = this.host.ownerDocument
    const stage = doc.createElement('div')
    stage.className = 'dotabyss-stage'
    const background = doc.createElement('img')
    background.className = 'dotabyss-background'
    background.alt = ''
    background.hidden = true
    const camera = doc.createElement('div')
    camera.className = 'dotabyss-camera'
    const fade = doc.createElement('div')
    fade.className = 'dotabyss-fade'
    stage.append(background, camera, fade)
    this.host.prepend(stage)
    this.stage = stage
    this.back = background
    this.camera = camera
    this.fade = fade
    this.scene = new StoryScene(this)
    // 动态 CG 在角色之上、特效之下；剧本在播 CG 前会收掉立绘。
    const motion = doc.createElement('div')
    motion.className = 'dotabyss-model'
    motion.hidden = true
    this.camera.insertBefore(motion, this.scene.effects)
    this.motion = motion
    const fit = () => {
      const width = stage.getBoundingClientRect().width
      if (!width) return
      stage.style.setProperty('--dotabyss-unit', `${width / DESIGN_WIDTH}px`)
    }
    this.fit = fit
    if (typeof ResizeObserver === 'function') {
      this.observer = new ResizeObserver(fit)
      this.observer.observe(stage)
    } else {
      globalThis.addEventListener?.('resize', fit)
    }
    globalThis.requestAnimationFrame?.(fit) ?? fit()
  }

  /**
   * 代际相对路径 → 同源地址。
   * @param {string} path - 相对路径。
   * @returns {string} 地址。
   */
  asset(path) {
    return assetUrl(this.assetBase, path)
  }

  /**
   * 读取代际内的 JSON（后续的原生窗口等）。
   * @param {string} path - 相对路径。
   * @param {string} [base] - 地址根；缺省用代际根。
   * @returns {Promise<object>} 已解析文档。
   */
  async fetchJson(path, base = this.assetBase) {
    const response = await this.fetchImpl(assetUrl(base, path), { cache: 'no-store', credentials: 'same-origin' })
    if (!response.ok) throw new Error(`素材读取失败(HTTP ${response.status}): ${path}`)
    return response.json()
  }

  /**
   * 读取并校验原生窗口文档；相同代际 URL 在播放器间共用解析结果。
   * @returns {Promise<object>} 校验后的窗口文档。
   */
  loadParsedWindow() {
    const path = assetUrl(this.sceneBase, this.windowPath)
    const url = new URL(path, globalThis.location?.href ?? 'http://localhost/').href
    return cachedWindow(url, async () => {
      const doc = await this.fetchJson(this.windowPath, this.sceneBase)
      return parseWindow(doc, {
        generation: this.program.generation,
        source: this.program.source,
      })
    })
  }

  /**
   * 读取并校验分层立绘场景。
   * @param {string} path - 派生目录内的相对路径。
   * @returns {Promise<{width: number, height: number, layers: object[]}>} 白名单场景。
   */
  async portraitScene(path) {
    const doc = await this.fetchJson(path, this.sceneBase)
    return parsePortraitScene(doc, {
      generation: this.program.generation,
      source: this.program.source,
    })
  }

  /**
   * 动画一段样式；立即模式直接落样式，不建动画对象。
   * @param {HTMLElement} element - 目标。
   * @param {object} properties - 目标样式。
   * @param {number} duration - 秒数。
   * @param {boolean} instant - 是否立即。
   * @returns {Promise<void>}
   */
  async animate(element, properties, duration, instant) {
    const token = this.token
    if (instant || !(duration > 0) || typeof element.animate !== 'function') {
      Object.assign(element.style, properties)
      return
    }
    const before = Object.fromEntries(
      Object.keys(properties).map((key) => [key, getComputedStyle(element)[key]]),
    )
    const animation = element.animate([before, properties], {
      duration: duration * 1000,
      fill: 'forwards',
      easing: 'linear',
    })
    this.animations.add(animation)
    await animation.finished.catch(() => {})
    this.animations.delete(animation)
    if (token === this.token) Object.assign(element.style, properties)
    animation.cancel()
  }

  /**
   * 开始播放：先取原生对话框素材，失败就退回 CSS 文本框并记下原因。
   * @param {{line?: number}} [options] - 起始对白序号；重挂播放器时用来回到原位。
   * @returns {Promise<void>}
   */
  async start({ line = 0 } = {}) {
    this.unhandledCommands.clear()
    this.missingAudio.clear()
    await this.loadWindow()
    return this.engine.start({ line })
  }

  /**
   * 读取并校验原生对话框文档，成功后建渲染器。
   *
   * 文档缺失、身份不符或素材读不出来都会退回 CSS 文本框；退回是可见状态，
   * 由 `onWindowNotice` 报给页面，不静默降级。
   * @returns {Promise<void>}
   */
  async loadWindow() {
    if (this.window || this.windowNote) return
    // 窄屏主动用页面文本框：不建原生窗口，也不再报「原生对话框未启用」。
    if (!this.nativeWindow) {
      await this.loadClickOnly()
      return
    }
    if (!this.windowPath) {
      this.noteWindow('这一代没有导出原生对话框')
      return
    }
    try {
      const parsed = await this.loadParsedWindow()
      this.window = new NativeWindow(this.stage, parsed, { asset: (path) => this.asset(path) })
      this.window.setAdult(false)
      this.ui = new StoryUi(this, parsed)
      this.installClickEffect(parsed.click)
    } catch (error) {
      this.noteWindow(error?.message ?? String(error))
    }
  }

  /**
   * 窄屏只取窗口文档里的点击粒子，不建原生窗口。
   *
   * 特效参数和原生对话框同在一份文档里；窄屏不用对话框，但点按的粒子仍该有。
   * 读不到或文档不完整时静默跳过——这不是缺件，页面文本框照常工作。
   *
   * @returns {Promise<void>}
   */
  async loadClickOnly() {
    if (!this.windowPath) return
    try {
      const parsed = await this.loadParsedWindow()
      this.installClickEffect(parsed.click)
    } catch {
      // 窄屏本来就不依赖原生对话框；特效读不到也不提示缺件。
    }
  }

  /**
   * 记录原版界面缺件的原因并通知页面。
   * @param {string} reason - 缺失说明。
   * @returns {void}
   */
  noteUiNotice(reason) {
    this.onWindowNotice(reason)
  }

  /**
   * 接上点击粒子：参数来自窗口文档的 ``click`` 字段。
   *
   * 粒子画在舞台层上，指针事件由宿主按钮收（舞台层本身不接收指针）。
   * 弹窗打开、剧情窗口隐藏或播放器销毁时不出特效，避免点在弹层上还在背后炸粒子。
   *
   * @param {object|null} click - 已校验的特效参数。
   * @returns {void}
   */
  installClickEffect(click) {
    this.click?.destroy()
    this.click = null
    if (!click) return
    this.click = new DotabyssClickEffect(click, {
      asset: (path) => this.asset(path),
      root: this.host,
      stage: this.stage,
      enabled: () => !this.destroyed && this.windowVisible && !this.ui?.modal,
    })
  }

  /**
   * 用原版字体把一段文字画进元素（章节标题、居中等宽字幕）。
   * @param {HTMLElement} element - 目标元素。
   * @param {string} value - 文本。
   * @param {object} style - 文字样式。
   * @param {number} width - 可用宽（设计稿单位）。
   * @param {number} height - 可用高（设计稿单位）。
   * @returns {void}
   */
  paintNativeText(element, value, style, width, height) {
    const fonts = this.window?.doc?.fonts
    if (fonts && Object.keys(fonts).length) {
      this.painter ??= new GlyphPainter((path) => this.asset(path), fonts)
      // 字体遮罩是异步载入的；先记下这次绘制，遮罩到位后重画一遍，否则标题
      // 会一直停在系统字体上，和图集里的字形对不上。
      this.nativeText = { element, value: String(value ?? ''), style, width, height }
      if (!this.nativeHook) {
        this.nativeHook = () => this.repaintNativeText()
        this.painter.onReady(this.nativeHook)
      }
    }
    this.repaintNativeText()
  }

  /** @returns {void} 重画当前的原版字体文本；遮罩就绪或内容变化时调用。 */
  repaintNativeText() {
    const pending = this.nativeText
    if (!pending || !this.painter) return
    if (!pending.element.isConnected) return
    this.painter.paint(
      pending.element,
      pending.value,
      this.painter.fontFor(pending.style?.font ?? null),
      pending.style,
      pending.width,
      pending.height,
    )
  }

  /**
   * 记录原生窗口不可用的原因并通知页面。
   * @param {string} reason - 失败原因。
   * @returns {void}
   */
  noteWindow(reason) {
    this.windowNote = reason
    this.onWindowNotice(reason)
  }

  /**
   * 记录动态 CG 不可用的原因并通知页面。
   * @param {string} reason - 失败原因。
   * @returns {void}
   */
  noteLive2d(reason) {
    this.live2dNote = reason
    this.onLive2dNotice(reason)
  }

  /**
   * 载入并显示一段动态 CG；同一模型重复 `l2dshow` 不重新加载。
   * @param {string} id - 模型 id，如 `l2d_10010100012`。
   * @param {number} [time] - 脚本时间（秒）。
   * @returns {Promise<void>}
   */
  async showLive2d(id, time = this.engine.time) {
    if (!id) throw new Error('l2dshow 缺少模型参数')
    if (this.live?.active && this.live2dId === id) return
    const path = this.live2d?.[id]
    if (!path) throw new Error(`这一代没有导出动态 CG:${id}`)
    const doc = await this.fetchJson(path, this.sceneBase)
    const parsed = parseLive2d(doc, {
      generation: this.program.generation,
      source: this.program.source,
    })
    this.live ??= new LiveStage({
      layer: this.motion,
      asset: (item) => this.asset(item),
      fetchJson: (item) => this.fetchJson(item),
      clock: () => this.engine.time,
      pixelBudget: live2dPixelBudget(this.smooth),
      postProcess: !this.smooth,
      mosaicScale: this.mosaicScale,
      frameScale: this.live2dScale,
      // 口型只在语音真的在播时接管；没有声音就交还表情动画。
      mouth: () => (this.audio?.voicePlaying ? this.audio.voiceLevel() : null),
    })
    await this.live.show(parsed, { time })
    this.live2dId = id
    // 材质表缺失或材质渲染装不上时，舞台会退回普通混合并给出原因；
    // 这是玩家能看见的差异，必须进提示，不能静默降级。
    this.noteLive2d(this.live.materialNote || '')
  }

  /**
   * 重置舞台与文本；引擎每次开始或回看都会调用。
   * @returns {void}
   */
  reset({ keepActors = false, keepBackground = false } = {}) {
    this.token += 1
    for (const animation of this.animations) animation.cancel()
    this.animations.clear()
    this.silentAudio.clear()
    this.scene.reset({ keepActors })
    this.live?.hide()
    this.live2dId = ''
    this.audio?.stopAll()
    this.windowVisible = true
    this.holdActive = false
    this.ui?.closeModal(true)
    this.ui?.toggleMenu(false)
    this.ui?.setUiVisible(true)
    this.hideText()
    this.fade.style.background = '#000000'
    this.fade.style.opacity = '0'
    this.seekRebuilding = keepBackground
    this.seekBackgroundTouched = false
    if (!keepBackground) {
      this.back.hidden = true
      this.back.removeAttribute('src')
    }
  }

  /** @returns {void} 完成 seek 状态提交并清除未引用演员。 */
  finishSeek() {
    this.scene.finishSeek()
    if (this.seekRebuilding && !this.seekBackgroundTouched) {
      this.back.hidden = true
      this.back.removeAttribute('src')
    }
    this.seekRebuilding = false
    this.seekBackgroundTouched = false
  }

  /** @returns {void} 停掉舞台表现但保留引擎状态。 */
  stopVisuals() {
    this.scene.reset()
    this.audio.stopAll()
  }

  /** @returns {void} 恢复静默重放后留下的 BGM/BGV 最终状态。 */
  restoreAudio() {
    const states = [...this.silentAudio.entries()]
    this.silentAudio.clear()
    for (const [tag, state] of states) {
      this.audio.play(tag, state.path, {
        kind: state.kind,
        loop: state.loop,
        volume: state.volume,
      })
    }
  }

  /**
   * 推进：正在打字时先补全，否则等下一句。
   * @returns {void}
   */
  advance() {
    void this.engine.next()
  }

  /** @returns {void} 回到上一句。 */
  previous() {
    void this.engine.previous()
  }

  /**
   * 开关自动播放。
   * @param {boolean} value - 是否自动。
   * @returns {void}
   */
  setAuto(value) {
    this.auto = Boolean(value)
    if (this.auto) this.lineAt = performance.now()
    this.ui?.syncAuto()
  }

  /**
   * 切换马赛克强度档位；只改 Live2D 马赛克块大小，可热切。
   * @param {number} value - 1 标准，0.5 弱码，0.25 更弱。
   * @returns {void}
   */
  setMosaicScale(value) {
    this.mosaicScale = normalizeMosaicScale(value)
    this.live?.setMosaicScale(this.mosaicScale)
  }

  /**
   * 调整动态 CG 的取景缩放；只重算相机，可在播放中热切。
   * @param {number} value - 1 原版，小于 1 拉远看全，大于 1 推近。
   * @returns {void}
   */
  setLive2dScale(value) {
    const scale = Number(value)
    if (!Number.isFinite(scale) || scale <= 0) return
    this.live2dScale = Math.min(3, Math.max(0.25, scale))
    this.live?.setFrameScale(this.live2dScale)
  }

  /**
   * 开关快进。快进时补全文本并停语音，与参考播放器一致。
   * @param {boolean} value - 是否快进。
   * @returns {void}
   */
  setFastForward(value) {
    this.fastForward = Boolean(value)
    this.engine.setFastForward(this.fastForward)
    if (!this.fastForward) return
    this.reveal()
    this.audio.stop('voice')
    for (const animation of this.animations) animation.finish?.()
  }

  /** @returns {boolean} 是否正在逐字显示。 */
  reveal() {
    if (!this.typing) return false
    globalThis.clearTimeout(this.typeTimer)
    this.typing = false
    this.writeText(this.fullText)
    this.window?.setMarker(!this.narrationMode)
    return true
  }

  /** @returns {void} 自动播放计时。 */
  tickAuto() {
    if (!this.auto || this.pausedByPage || this.holdActive || this.fastForward || this.typing || this.engine.ended) return
    if (!this.engine.waiting || document.hidden || this.audio.voicePlaying) return
    if (performance.now() - this.lineAt <= AUTO_WAIT) return
    void this.engine.next()
  }

  /**
   * 显示一句对白或旁白。
   * @param {object} action - 对白命令。
   * @param {boolean} instant - 是否跳过逐字。
   * @returns {void}
   */
  showText(action, instant) {
    globalThis.clearTimeout(this.typeTimer)
    const narration = ['messagetextcenter', 'messagetextunder'].includes(action.op)
    const speakerRaw = action.speaker === '<user>' ? 'プレイヤー' : String(action.speaker ?? '')
    const speaker = String(this.translateName(speakerRaw) ?? speakerRaw)
    this.textSource = String(action.text ?? '')
    const text = this.displayBodyText(this.textSource)
    // 章节标题与对白共用一层覆盖层：第一句对白出现时标题必须让位，否则会
    // 一直停在画面中央（参考实现同样在台词开始时收起 overlay）。
    if (!narration) this.scene.overlay.hidden = true
    this.fullText = text
    this.speakerRaw = speakerRaw
    this.speakerName = speaker
    this.narrationMode = narration
    // 有原生窗口时对白交给它画；旁白（居中/底部大字）仍走 CSS 覆盖层，因为
    // 原生窗口只有对话框版面，没有居中文案的位置。
    const native = Boolean(this.window) && !narration
    if (native) this.window.setMarker(false)
    if (this.window) {
      if (narration) {
        // 居中旁白期间清空窗口正文，免得旧台词留在框里。
        this.window.setSpeaker('')
        this.window.setBody('')
      } else {
        this.window.showLine({ speaker, text: instant ? text : '' })
        // 剧本用 `window off` 关掉对话框后仍可能继续输出文字；原版这时也看不见，
        // 所以要尊重上一条 window 命令，不能每句都强行把窗口展开。
        if (!this.windowVisible) this.window.layer.hidden = true
      }
    }
    this.nodes.text.hidden = native
    this.nodes.dialogue.hidden = narration
    this.nodes.narration.hidden = !narration
    if (narration) {
      this.nodes.narration.dataset.position = action.op === 'messagetextunder' ? 'bottom' : 'center'
      this.nodes.narration.textContent = ''
    } else if (!native) {
      this.nodes.speaker.hidden = !speaker
      this.nodes.speaker.textContent = speaker
      this.nodes.line.textContent = ''
      this.nodes.line.className = 'pa-line' + (text.includes('\n') ? ' is-multiline' : '')
    }
    this.typing = !instant && this.textInterval > 0 && text.length > 1
    if (!this.typing) {
      this.writeText(text)
      this.window?.setMarker(!narration)
      return
    }
    let at = 0
    const letters = [...text]
    const token = this.token
    const type = () => {
      if (token !== this.token) return
      at += 1
      this.writeText(letters.slice(0, at).join(''))
      if (at < letters.length && this.typing) {
        this.typeTimer = globalThis.setTimeout(type, this.textInterval)
      } else {
        this.typing = false
        this.writeText(text)
        this.window?.setMarker(!narration)
      }
    }
    type()
  }

  /** @param {string} source - 脚本正文。 @returns {string} 清理标记并按当前词典转换的正文。 */
  displayBodyText(source) {
    const plain = plainStoryText(source)
    const exact = String(this.translateStoryText(source) ?? source)
    return plainStoryText(exact !== source ? exact : this.translateStoryText(plain) ?? plain)
  }

  /** @returns {void} 按当前词典刷新已显示的正文、标题与说话人。 */
  refreshTranslation() {
    const speaker = String(this.translateName(this.speakerRaw) ?? this.speakerRaw)
    this.speakerName = speaker
    this.window?.setSpeaker(speaker)
    this.nodes.speaker.textContent = speaker
    this.nodes.speaker.hidden = !speaker || this.narrationMode
    this.fullText = this.displayBodyText(this.textSource)
    globalThis.clearTimeout(this.typeTimer)
    this.typing = false
    this.nodes.line.className = 'pa-line' + (this.fullText.includes('\n') ? ' is-multiline' : '')
    this.writeText(this.fullText)
    this.window?.setMarker(!this.narrationMode)
    this.scene?.refreshTranslation()
    this.ui?.refreshTranslations()
  }

  /**
   * 把文本写进当前文本节点。
   * @param {string} value - 文本。
   * @returns {void}
   */
  writeText(value) {
    if (this.window && !this.narrationMode) {
      this.window.setBody(value)
      return
    }
    if (this.nodes.narration.hidden) this.nodes.line.textContent = value
    else this.nodes.narration.textContent = value
  }

  /** @returns {void} 隐藏文本面板。 */
  hideText() {
    globalThis.clearTimeout(this.typeTimer)
    this.typing = false
    this.window?.hide()
    this.window?.setMarker(false)
    this.nodes.text.hidden = true
    this.nodes.dialogue.hidden = true
    this.nodes.narration.hidden = true
    this.textSource = ''
    this.fullText = ''
    this.speakerRaw = ''
    this.nodes.speaker.textContent = ''
    this.nodes.line.textContent = ''
    this.nodes.narration.textContent = ''
  }

  /**
   * 记一条播放层尚未实现的命令。
   * @param {string} op - 命令名。
   * @returns {void}
   */
  markUnhandled(op, count = true) {
    if (!count) return
    this.unhandledCommands.set(op, (this.unhandledCommands.get(op) ?? 0) + 1)
    this.onUnhandled(op, this.unhandledCommands.get(op))
  }

  /**
   * 执行一条命令；舞台层先处理，剩下归播放层。
   * @param {object} action - 命令。
   * @param {{instant?: boolean, silent?: boolean, time?: number}} [options] - 执行参数。
   * @returns {Promise<void>}
   */
  async execute(action, { instant = false, silent = false, time = 0 } = {}) {
    const immediate = instant || this.fastForward
    const op = action.op
    const args = action.args
    if (silent && op === 'cleanall') this.silentAudio.clear()
    if (await this.scene.execute(action, { instant: immediate, silent, time })) return

    if (op === 'fade') {
      this.fade.style.background = COLORS[String(args[1]).toLowerCase()] ?? '#000000'
      await this.animate(this.fade, { opacity: String(args[0]).toLowerCase() === 'out' ? '1' : '0' }, number(args[2]), immediate)
      return
    }
    if (op === 'window') {
      const visible = enabled(args[0])
      this.windowVisible = visible
      const target = this.window ? this.window.layer : this.nodes.text
      if (visible) target.hidden = false
      await this.animate(target, { opacity: visible ? '1' : '0' }, number(args[1]), immediate)
      if (!visible) target.hidden = true
      return
    }
    if (op === 'uivisible') {
      // 原版在剧情里开关整套舞台 UI；页面外壳的控件由 CSS 一并淡出。
      this.ui?.setUiVisible(enabled(args[0]))
      return
    }
    if (op === 'adultui') {
      this.window?.setAdult(enabled(args[0]))
      return
    }
    if (op === 'screeneffect') {
      this.camera.style.filter = enabled(args[1]) && args[0] === 'SEPIATONE'
        ? 'sepia(1)'
        : enabled(args[1]) && args[0] === 'MONOCHROME' ? 'grayscale(1)' : 'none'
      return
    }
    if (op === 'segment') {
      this.silentAudio.clear()
      this.audio.stopAll()
      this.scene.reset()
      this.live?.hide()
      this.live2dId = ''
      this.hideText()
      if (this.seekRebuilding) {
        this.back.hidden = true
        this.back.removeAttribute('src')
        this.seekBackgroundTouched = true
      }
      return
    }
    if (op === 'bgmplay' || op === 'bgvplay' || op === 'seplay' || op === 'seplayingame') {
      if (!action.audio) {
        // 音频类别还没接进采集：记成「未导出」，不冒充播放层未实现。
        // 回看重放（silent）不重复计数，否则同一句会让提示里的条数翻倍。
        if (!silent) {
          this.missingAudio.set(op, (this.missingAudio.get(op) ?? 0) + 1)
          this.onMissingAudio(op, this.missingAudio.get(op))
        }
        return
      }
      const kind = op === 'bgmplay' ? 'bgm' : op === 'bgvplay' ? 'bgv' : 'se'
      const offset = op === 'seplayingame' ? 1 : 0
      const loop = kind === 'bgm' || (kind === 'bgv' && enabled(args[3]))
      const tag = args[0] || op
      const volume = kind === 'bgv' ? 1 : number(args[3 + offset], 1)
      if (silent) {
        if (kind !== 'se') this.silentAudio.set(tag, { path: action.audio, kind, loop, volume })
        return
      }
      this.audio.play(tag, action.audio, { kind, loop, fade: immediate ? 0 : number(args[2 + offset]), volume })
      return
    }
    if (op === 'bgmstop' || op === 'bgvstop' || op === 'sestop') {
      if (silent && op !== 'sestop') {
        this.silentAudio.delete(args[0])
        return
      }
      await this.audio.stop(args[0], immediate ? 0 : number(args[1]))
      return
    }
    if (op === 'bgmplayworkunit') {
      // 明说音效库的 BGM；编译期已按 cue 换成代际内路径。
      if (!action.audio) {
        if (!silent) {
          this.missingAudio.set(op, (this.missingAudio.get(op) ?? 0) + 1)
          this.onMissingAudio(op, this.missingAudio.get(op))
        }
        return
      }
      const tag = args[0] || op
      const state = { path: action.audio, kind: 'bgm', loop: true, volume: number(args[4], 1) }
      if (silent) {
        this.silentAudio.set(tag, state)
        return
      }
      this.audio.play(tag, action.audio, {
        kind: 'bgm',
        loop: true,
        fade: immediate ? 0 : number(args[5]),
        volume: state.volume,
      })
      return
    }
    if (op === 'sevolumeadjust') {
      // 原版按 SE 总线分 0/1 两条；导出层只有一个 se 通道，这里统一调总音量。
      this.audio.level('se', number(args[1], 1))
      return
    }
    if (op === 'sefade') {
      if (!silent) await this.audio.fade(args[0], number(args[1], 1), immediate ? 0 : number(args[2]))
      return
    }
    if (action.dialogue !== undefined) {
      this.showText(action, immediate)
      if (action.voice && !silent && !this.fastForward) {
        this.audio.play('voice', action.voice, { kind: 'voice' })
      }
      return
    }
    if (op === 'cleanall') {
      this.silentAudio.clear()
      this.audio.stopAll()
      this.scene.reset()
      this.live?.hide()
      this.live2dId = ''
      this.hideText()
      if (this.seekRebuilding) {
        this.back.hidden = true
        this.back.removeAttribute('src')
        this.seekBackgroundTouched = true
      }
      return
    }
    if (op === 'colorfade') {
      this.fade.style.background = `rgb(${args.slice(1, 4).map((value) => number(value)).join(',')})`
      await this.animate(this.fade, { opacity: String(number(args[5]) / 255) }, number(args[0]), immediate)
      return
    }
    if (op === 'transitionfade') {
      this.fade.style.background = COLORS[String(args[2]).toLowerCase()] ?? '#000000'
      await this.animate(this.fade, { opacity: args[1] === 'Out' ? '1' : '0' }, number(args[3]), immediate)
      return
    }
    if (op === 'l2dshow') {
      // 动态 CG 读不出来时只提示并继续播文字，不整章中止：与缺立绘、缺背景的处理一致。
      try {
        await this.showLive2d(String(args[0] ?? ''), time)
      } catch (error) {
        this.live?.hide()
        this.live2dId = ''
        this.noteLive2d(`动态 CG 无法播放：${error?.message ?? error}`)
      }
      this.camera.hidden = false
      return
    }
    if (op === 'l2dhide') {
      this.live?.hide()
      this.live2dId = ''
      return
    }
    if (op === 'l2dmotion') {
      const name = String(args[0] ?? '')
      if (!this.live?.active) {
        // 没有在播的动态 CG：动作命令无处可落，按缺素材报出来，不记为「未实现」。
        if (!silent) this.noteLive2d(`动态 CG 动作 ${name || '(空)'} 没有可用的模型`)
        return
      }
      if (!this.live.play(name, { time, loop: enabled(args[1]) })) {
        this.noteLive2d(`动态 CG 缺少动作：${name || '(空)'}`)
      }
      return
    }
    if (['dotbgload', 'dotmove'].includes(op)) {
      this.markUnhandled(op, !silent)
      return
    }
    this.markUnhandled(op, !silent)
  }

  /** @returns {void} 停止播放并复位。 */
  stop() {
    this.engine.stop()
    this.token += 1
    this.scene.reset()
    this.live?.hide()
    this.live2dId = ''
    this.audio.stopAll()
    this.hideText()
  }

  /** @returns {void} 销毁播放器，移除 DOM 与监听。 */
  destroy() {
    this.destroyed = true
    this.unregisterMedia?.()
    this.stop()
    this.engine.generation += 1
    globalThis.clearInterval(this.autoTimer)
    this.observer?.disconnect()
    if (!this.observer) globalThis.removeEventListener?.('resize', this.fit)
    this.scene.destroy()
    this.live?.destroy()
    this.live = null
    this.ui?.destroy()
    this.ui = null
    this.click?.destroy()
    this.click = null
    this.window?.destroy()
    this.window = null
    this.stage.remove()
  }
}
