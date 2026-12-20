/**
 * DOTABYSS 动态 CG（Live2D）播放层。
 *
 * 剧情里的 ``l2dshow``/``l2dhide``/``l2dmotion`` 走这一层：加载 moc3 与贴图，
 * 按演出数据（``performance.json``）把 Unity 动画片段逐帧写回 Cubism 参数。
 *
 * 分工：
 *
 * - 运行库是第三方的 MIT 包（pixi 7 + ``pixi-live2d-display-advanced`` 的
 *   Cubism 4 入口 + 官方 ``Live2DCubismCore``），放在 ``/vendor/live2d/``；
 * - 演出通道的解码与表情族轨道是本仓库自己的实现（见 :class:`MotionTracks`），
 *   不使用 Cubism 的 ``motion3.json``；
 * - 模型清单（``model3.json``）不落盘，这里用 moc3 与贴图即时拼出来。
 *
 * 引用第三方运行库写成动态 ``import()``：Node 测试只跑纯逻辑，不需要 WebGL，
 * 也不需要在测试环境里解析 import map。
 *
 * @module viewer/app/games/dotabyss/live2d
 */

import { parsePerformance } from './dotabyss-catalog.js'
import { LIVE2D_FRAME_PIXELS } from '../../core/playback-settings.js'
import { DotabyssMaterialRenderer } from './live2d-materials.js'
import { DotabyssPostProcess, postProcessActive, postProcessSettings } from './postprocess.js'

/** 官方 Cubism Core 的静态脚本；它是 UMD，不参与 ESM 依赖图，只能挂全局。 */
const CORE_SCRIPT = '/vendor/live2d/live2dcubismcore.min.js'
/** 第三方 ESM 运行时。裸模块名会要求 import map，而内联 import map 被宿主的 CSP 拦掉。 */
const PIXI_URL = '/vendor/live2d/pixi.mjs'
const CUBISM4_URL = '/vendor/live2d/cubism4.es.js'
/**
 * Pixi 7 默认用 `new Function` 拼 uniform 同步函数，宿主的 `script-src 'self'`
 * 不允许，导入这个模块会把它换成逐项 `gl.uniform*` 调用。必须在建渲染器之前加载。
 */
const UNSAFE_EVAL_URL = '/vendor/live2d/unsafe-eval.mjs'
/** 载入 Cubism Core 的超时（毫秒）；WASM 初始化慢于它就按运行库不可用处理。 */
const CORE_TIMEOUT = 30000
/** 动态 CG 的原生画布比舞台大（含动作过冲），取中间 1920×1080 的取景框。 */
const FRAME_WIDTH = 1920
const FRAME_HEIGHT = 1080
/** 原生画布的参考高度；模型自己的画布高度按它归一化取景框。 */
const AUTHORING_HEIGHT = 1696

/**
 * 计算模型在 16:9 取景框中的 cover 位置。
 * @param {{width: number, height: number}} model - 模型原始尺寸。
 * @param {{width: number, height: number}} viewport - 舞台尺寸。
 * @param {number} [frameScale=1] - 取景缩放。
 * @returns {{scale: number, x: number, y: number}|null} 无效尺寸返回 null。
 */
export function live2dFrameFit(model, viewport, frameScale = 1) {
  const modelWidth = Number(model?.width)
  const modelHeight = Number(model?.height)
  const width = Number(viewport?.width)
  const height = Number(viewport?.height)
  if (![modelWidth, modelHeight, width, height].every(Number.isFinite)
    || modelWidth <= 0 || modelHeight <= 0 || width <= 0 || height <= 0) return null
  const zoom = Number.isFinite(frameScale)
    ? Math.min(3, Math.max(0.25, frameScale))
    : 1
  const ratio = modelHeight / AUTHORING_HEIGHT
  const frameWidth = FRAME_WIDTH * ratio
  const frameHeight = FRAME_HEIGHT * ratio
  const scale = Math.max(width / frameWidth, height / frameHeight) * zoom
  return {
    scale,
    x: (width - modelWidth * scale) / 2,
    y: (height - modelHeight * scale) / 2,
  }
}
/**
 * 动态 CG 的渲染帧率上限。
 *
 * 舞台按真实时间推进动作，渲染不必跟着 120/144Hz 显示器翻倍跑；限制到 60 帧
 * 既省 GPU，也让动作在不同刷新率的机器上观感一致。
 */
const MAX_FPS = 60
/**
 * 渲染缓冲的像素预算（约 1080p 的 1.06 倍）。
 *
 * 画布分辨率按 DPR 与舞台尺寸取，超预算就降采样：模型占满全屏时继续用 2×
 * 渲染会把每帧像素数翻两番，是动态 CG 卡顿的主要来源；缩小后的模型仍能拿到
 * 完整 DPR。流畅模式经 {@link LiveStage} 的 `pixelBudget` 传入更低的预算。
 */
const FRAME_PIXELS = LIVE2D_FRAME_PIXELS.normal

/**
 * 按舞台尺寸与像素预算选渲染分辨率。
 *
 * 小画布用满设备像素比，大画布把缓冲压到预算内（下限 1），避免全屏动态 CG
 * 用 2× 渲染导致每帧像素数过高。舞台尚未布局（0 或非有限尺寸）时不设上限。
 *
 * @param {number} width - 舞台 CSS 宽度（像素）。
 * @param {number} height - 舞台 CSS 高度（像素）。
 * @param {number} [dpr] - 设备像素比；缺失或非正值按 1 处理。
 * @param {number} [pixelBudget] - 像素预算；缺失或无效时用默认预算。
 * @returns {number} 渲染分辨率倍数，不小于 1。
 */
export function renderResolution(width, height, dpr = 1, pixelBudget = FRAME_PIXELS) {
  const area = Number(width) * Number(height)
  const budget = Number.isFinite(Number(pixelBudget)) && Number(pixelBudget) > 0
    ? Number(pixelBudget)
    : FRAME_PIXELS
  const limit = Number.isFinite(area) && area > 1 ? Math.sqrt(budget / area) : Infinity
  const ratio = Number(dpr) > 0 ? Number(dpr) : 1
  return Math.max(1, Math.min(ratio, limit))
}

/**
 * 取一条动画名所属的表情族。
 * @param {unknown} name - 动画名，如 ``EyeOpen01``、``scene02``。
 * @returns {string} 小写族名。
 */
export function familyOf(name) {
  const value = String(name ?? '').trim()
  if (/^scene\d+/iu.test(value)) return 'scene'
  const matched = /^(FaceAngle|FaceEmotion|EyeEmotion|EyeOpen|EyebrowEmotion|MouthEmotion|ExEmotion)/iu.exec(value)
  if (matched) return matched[1].toLowerCase()
  return value.replace(/(?:Reset|\d+(?:_loop)?)$/iu, '').toLowerCase()
}

/**
 * 按播放层口径采样一条通道。
 *
 * 三种编码与导出器一致：常量、密采样（逐帧线性插值）、三次曲线（Hermite 形式
 * ``((a·t+b)·t+c)·t+d``）。
 *
 * @param {object} channel - 通道。
 * @param {number} time - 片段内时间（秒）。
 * @returns {number} 参数值；无法采样时返回 0。
 */
export function sampleChannel(channel, time) {
  if (!channel) return 0
  if (channel.kind === 'constant') return channel.value
  if (channel.kind === 'dense') {
    const values = channel.values
    if (!values?.length) return 0
    const frame = Math.max(0, Math.min(values.length - 1, (time - (channel.begin || 0)) * channel.rate))
    const at = Math.floor(frame)
    const after = Math.min(at + 1, values.length - 1)
    return values[at] + (values[after] - values[at]) * (frame - at)
  }
  const keys = channel.keys
  if (!keys?.length) return 0
  // 二分找最后一个时间点 <= time；关键帧本身已按时间升序。
  let low = 0
  let high = keys.length
  while (low < high) {
    const middle = (low + high) >>> 1
    if (keys[middle][0] <= time) low = middle + 1
    else high = middle
  }
  const [start, [a, b, c, d]] = keys[Math.max(0, low - 1)]
  const delta = Math.max(0, time - start)
  return ((a * delta + b) * delta + c) * delta + d
}

/**
 * 列出材质表里不能用普通透明混合画的绘制对象。
 *
 * 这是材质渲染器装不上时的回退名单：`mosaic` 的网格是遮罩贴图区域，照原样按
 * 透明层画出来就是一块实色方块；`effect` 层没有普通混合的贴图，直接画也会糊住
 * 模型。正常路径由 :class:`DotabyssMaterialRenderer` 按材质表逐层作画，只有缺
 * 材质表、版本不认识或参数不全时才调用这里把这两类层关掉。材质表缺失或字段不
 * 认识时返回空集合，不误伤普通层。
 *
 * @param {object} materials - `materials.json` 文档。
 * @returns {Set<string>} 绘制对象 id（材质表里用的是预制体层级路径，Cubism 侧只认末段名字）。
 */
export function shadedDrawables(materials) {
  const table = materials?.materials
  const drawables = materials?.drawables
  const hidden = new Set()
  if (!table || !drawables || typeof drawables !== 'object') return hidden
  for (const [path, entry] of Object.entries(drawables)) {
    // 老格式的值就是材质键，新格式是 `{material, color, ...}`。
    const shader = table[typeof entry === 'string' ? entry : entry?.material]?.shader
    if (!shader || shader === 'unlit') continue
    hidden.add(String(path).split('/').pop())
  }
  return hidden
}

/**
 * 把指定绘制对象的不透明度钉成 0，其余层照常。
 *
 * Cubism Core 没有「按绘制对象设不透明度」的接口，模型每帧都会重算
 * `drawables.opacities`，所以只能在读取处拦一道。渲染器取不透明度时经过
 * `core.getDrawableOpacity`，覆盖这一个方法即可，不动其它状态。
 *
 * @param {object} model - 已载入的 `Live2DModel`。
 * @param {Set<string>} hidden - 要关掉的绘制对象 id。
 * @returns {number} 实际关掉的数量。
 */
export function hideDrawables(model, hidden) {
  const core = model?.internalModel?.coreModel
  if (!hidden.size || typeof core?.getDrawableIds !== 'function') return 0
  const index = new Set()
  core.getDrawableIds().forEach((id, at) => {
    if (hidden.has(id)) index.add(at)
  })
  if (!index.size) return 0
  const opacity = core.getDrawableOpacity.bind(core)
  core.getDrawableOpacity = (at) => (index.has(at) ? 0 : opacity(at))
  return index.size
}

/**
 * 表情族轨道：把 ``l2dmotion`` 命令翻译成参数值。
 *
 * 有控制器状态机（``performance.controller``）时按 Unity Animator 的规则播放：
 * 每层一轨、按状态机的默认状态起步、带退出时间的过渡自动接下一段、带触发名的
 * 过渡走动作表，过渡期间进出两个片段各自继续推进（而不是冻结旧姿势）。没有
 * 控制器时退回旧行为：每个族一轨，``XxxReset`` 清掉该族，场景轨排在表情轨之后
 * 写入，非循环片段停在最后一帧。
 */
export class MotionTracks {
  /**
   * @param {{defaults: object, animations: object, controller?: object|null}} data - 已校验的演出数据。
   */
  constructor(data) {
    if (!data?.defaults || !data?.animations) throw new Error('Live2D 演出数据缺少默认值或动画')
    this.defaults = data.defaults
    this.animations = data.animations
    this.controller = data.controller ?? null
    this.names = new Map(Object.keys(data.animations).map((name) => [name.toLowerCase(), name]))
    this.tracks = new Map()
    // 默认值每帧都要铺底；预先算成数组，避免每帧重新 Object.entries。
    this.defaultSlots = Object.entries(data.defaults).map(([id, item]) => ({
      id,
      target: item.target,
      value: item.value,
    }))
    // 轨道顺序只在增删轨道时重排，不每帧排序。
    this.order = []
  }

  /** @returns {void} 清空所有轨道。 */
  clear() {
    this.tracks.clear()
    this.order = []
  }

  /**
   * 按控制器的默认状态铺初始轨道。
   *
   * 模型显示时调用：场景层默认状态直接开始播放，等待输入期间也会持续循环。
   * 没有控制器时只清空轨道。
   *
   * @param {number} [time] - 脚本时间（秒）。
   * @returns {void}
   */
  initialize(time = 0) {
    this.clear()
    if (!this.controller) return
    for (const key of this.controller.initial) {
      const state = this.controller.states[key]
      if (state?.clip) this.tracks.set(state.layer.toLowerCase(), this.track(key, time))
    }
  }

  /**
   * 为一个控制器状态建立轨道。
   * @param {string} key - 状态键。
   * @param {number} time - 起始脚本时间。
   * @param {object|null} [previous] - 被跨淡出的旧轨道。
   * @param {{duration: number, fixed: boolean}} [duration] - 显式过渡时长。
   * @returns {object} 轨道。
   */
  track(key, time, previous = null, duration = null) {
    const state = this.controller.states[key]
    const motion = this.animations[state.clip]
    const timing = duration
      ?? this.controller.transitions[`${previous?.state}>${key}`]
      ?? this.controller.anyTransitions[key]
    // 非固定时长按旧片段时长折算成秒；固定时长就是秒。
    const fade = timing
      ? Math.max(0, timing.duration * (timing.fixed ? 1 : (this.animations[previous?.name]?.duration || 1)))
      : 0
    return {
      state: key,
      name: state.clip,
      start: time,
      loop: state.loop,
      group: state.layer.toLowerCase(),
      order: state.order,
      weight: state.weight,
      additive: state.additive,
      speed: state.speed || 1,
      next: state.next ?? null,
      // 过渡期间旧片段继续推进；冻结旧姿势会让平滑动作看起来卡住。
      from: fade > 0 ? previous : null,
      fade,
      release: !motion,
    }
  }

  /**
   * 把轨道推进到 ``time``；带退出时间的状态到点后自动接下一段。
   * @param {object} track - 起点轨道。
   * @param {number} time - 脚本时间。
   * @returns {object} 推进后的轨道。
   */
  advance(track, time) {
    for (let index = 0; index < 64 && track.next; index += 1) {
      const motion = this.animations[track.name]
      const boundary = track.start + ((motion?.duration || 0) * track.next.exit) / track.speed
      if (!motion || !(boundary > track.start) || time < boundary) break
      const next = this.track(track.next.state, boundary, track, track.next)
      this.tracks.set(track.group, next)
      track = next
    }
    return track
  }

  /**
   * 取一条轨道的参数贡献；跨淡出时与旧轨道按进度混合。
   * @param {object} track - 轨道。
   * @param {number} time - 脚本时间。
   * @returns {Map<string, {id: string, target: string, value: number}>} 通道值。
   */
  contribution(track, time) {
    const progress = track.fade > 0 ? Math.min(1, Math.max(0, (time - track.start) / track.fade)) : 1
    if (progress >= 1) track.from = null
    const from = track.from ? this.contribution(track.from, time) : null
    if (track.release) return from ?? new Map()
    const motion = this.animations[track.name]
    const values = new Map()
    let elapsed = Math.max(0, time - track.start) * (track.speed || 1)
    if (motion) {
      if (track.loop && motion.duration > 0) elapsed %= motion.duration
      else elapsed = Math.min(elapsed, motion.duration)
      for (const channel of motion.channels) {
        const value = sampleChannel(channel, elapsed)
        if (Number.isFinite(value)) values.set(channel.id, { id: channel.id, target: channel.target, value })
      }
    }
    if (from) {
      for (const id of new Set([...from.keys(), ...values.keys()])) {
        const before = from.get(id) ?? this.defaults[id]
        const after = values.get(id) ?? this.defaults[id]
        if (!before || !after) continue
        values.set(id, {
          id,
          target: after.target,
          value: before.value + (after.value - before.value) * progress,
        })
      }
    }
    return values
  }

  /**
   * 重排轨道：场景轨最后写入，其余按起始时间先后。
   * @returns {void}
   */
  sortTracks() {
    this.order = [...this.tracks.values()].sort((left, right) =>
      Number(left.group !== 'scene') - Number(right.group !== 'scene') || left.start - right.start,
    )
  }

  /**
   * 执行一条 ``l2dmotion``。
   * @param {unknown} request - 动画名。
   * @param {{time?: number, loop?: boolean}} [options] - 起始脚本时间与循环开关。
   * @returns {boolean} 认识这条动作返回 true；否则 false（调用方据此提示）。
   */
  play(request, { time = 0, loop = false } = {}) {
    const name = String(request ?? '').trim()
    if (!name) return false
    if (this.controller) {
      const key = this.controller.actions[name.toLowerCase()]
      if (!key) return false
      const state = this.controller.states[key]
      // 片段没导出（骨骼对不上）时不切轨，避免把该层停在一个空状态。
      if (state.clip && !this.animations[state.clip]) return false
      const group = state.layer.toLowerCase()
      this.tracks.set(group, this.track(key, time, this.tracks.get(group) ?? null))
      return true
    }
    if (/Reset$/iu.test(name)) {
      const family = familyOf(name)
      const known = Object.keys(this.animations).some((item) => familyOf(item) === family)
      if (!known) return false
      this.tracks.delete(family)
      this.sortTracks()
      return true
    }
    let resolved = this.names.get(name.toLowerCase())
    if (!resolved && /^scene\d+$/iu.test(name)) resolved = this.names.get(`${name.toLowerCase()}_loop`)
    if (!resolved) return false
    const family = familyOf(resolved)
    this.tracks.set(family, { name: resolved, start: time, loop, group: family })
    this.sortTracks()
    return true
  }

  /**
   * 取某一时刻全部参数值。
   * @param {number} time - 脚本时间（秒）。
   * @returns {Array<{id: string, target: string, value: number}>} 参数、部件与整模透明度的目标值。
   */
  values(time) {
    const output = new Map()
    const defaults = this.defaultSlots
    for (const slot of defaults) {
      output.set(slot.id, { id: slot.id, target: slot.target, value: slot.value })
    }
    if (this.controller) {
      // 按层顺序叠加：先低层后高层，高层覆盖低层的同名参数。
      const tracks = [...this.tracks.values()]
        .map((track) => this.advance(track, time))
        .sort((left, right) => left.order - right.order)
      for (const track of tracks) {
        const contribution = this.contribution(track, time)
        const weight = track.weight
          * (track.release ? (track.fade > 0 ? Math.max(0, 1 - (time - track.start) / track.fade) : 0) : 1)
        for (const [id, channel] of contribution) {
          const before = output.get(id)?.value ?? 0
          const reference = this.defaults[id]?.value ?? 0
          output.set(id, {
            ...channel,
            value: track.additive
              ? before + (channel.value - reference) * weight
              : before + (channel.value - before) * weight,
          })
        }
      }
      return [...output.values()]
    }
    for (const track of this.order) {
      let motion = this.animations[track.name]
      let elapsed = Math.max(0, time - track.start)
      // 场景片段播完后接自己的循环段；没有循环段就停在末帧。
      if (track.group === 'scene' && !/_loop$/iu.test(track.name) && elapsed >= motion.duration) {
        const next = this.names.get(`${track.name.toLowerCase()}_loop`)
        if (next) {
          elapsed -= motion.duration
          track.start += motion.duration
          track.name = next
          track.loop = true
          motion = this.animations[next]
          // start 变了，轨道顺序跟着变；重排一次（每段只发生一次，不在每帧里排）。
          this.sortTracks()
        }
      }
      if ((track.loop || motion.loop) && motion.duration > 0) elapsed %= motion.duration
      else elapsed = Math.min(elapsed, motion.duration)
      for (const channel of motion.channels) {
        const value = sampleChannel(channel, elapsed)
        if (Number.isFinite(value)) output.set(channel.id, { id: channel.id, target: channel.target, value })
      }
    }
    return [...output.values()]
  }
}

/**
 * 动态 CG 舞台：渲染器与 WebGL 上下文整段播放共用，隐藏时会保留最近一个模型。
 *
 * 剧情切段（酒馆三段、回看）会反复显示同一个模型；每次重建模型都要重新解析
 * moc3、解码贴图并上传，正是“切段卡一下”的来源。这里只保留一个待复用模型，
 * 换成别的模型或销毁舞台时才真正释放。
 */
export class LiveStage {
  /**
   * @param {object} options - 播放参数。
   * @param {HTMLElement} options.layer - 挂载容器（舞台的模型层）。
   * @param {(path: string) => string} options.asset - 代际相对路径 → 同源地址。
   * @param {(path: string) => Promise<object>} options.fetchJson - 读取并解析 JSON。
   * @param {() => number} options.clock - 脚本时钟（秒）。
   * @param {number} [options.pixelBudget] - 渲染缓冲的像素预算；缺省用默认档。
   * @param {boolean} [options.postProcess] - 是否启用泛光与色差；缺省启用。
   * @param {number} [options.mosaicScale] - 马赛克块缩放；1 为原样，0.5 为弱码。
   * @param {number} [options.frameScale] - 取景缩放；1 为原版，小于 1 拉远看全，大于 1 推近。
   * @param {(() => number|null)|null} [options.mouth] - 口型开合来源；返回 null 表示当前没有说话声。
   */
  constructor({ layer, asset, fetchJson, clock, pixelBudget = FRAME_PIXELS, postProcess = true, mosaicScale = 1, frameScale = 1, mouth = null }) {
    this.layer = layer
    this.asset = asset
    this.fetchJson = fetchJson
    this.clock = clock
    this.mouth = mouth
    this.mouthIds = []
    this.mouthActive = false
    this.pixelBudget = pixelBudget
    this.postProcessEnabled = postProcess !== false
    this.mosaicScale = mosaicScale
    this.frameScale = Number.isFinite(Number(frameScale)) && Number(frameScale) > 0
      ? Math.min(3, Math.max(0.25, Number(frameScale)))
      : 1
    this.model = null
    this.modelId = ''
    this.app = null
    this.pixi = null
    this.tracks = null
    this.document = null
    this.retained = null
    this.token = 0
    this.observer = null
    this.sizeKey = ''
    /** 材质渲染不可用的原因；为空表示已按材质表作画。 */
    this.materialNote = ''
    /** 模型 → 材质渲染器；销毁模型时一起卸下钩子。 */
    this.renderers = new WeakMap()
    /** 模型 → 后处理通道；同一模型被复用时跟着它走。 */
    this.posts = new WeakMap()
    /** 后处理不可用的原因；为空表示正常。 */
    this.postNote = ''
    // 观察器只建一次：每次 show 都新建会在舞台容器上叠加监听，尺寸变化时重复
    // 触发 resize，反而制造掉帧。
    if (typeof ResizeObserver === 'function') {
      this.observer = new ResizeObserver(() => this.fit())
      this.observer.observe(this.layer)
    }
  }

  /** @returns {boolean} 是否已有可播放的模型。 */
  get active() {
    return Boolean(this.model)
  }

  /**
   * 更新马赛克缩放；已载入的模型下一帧生效，之后载入的模型也用同一档。
   * @param {number} scale - 缩放系数，1 为原样，0.5 为弱码。
   * @returns {void}
   */
  setMosaicScale(scale) {
    this.mosaicScale = scale
    if (this.model) this.renderers.get(this.model)?.setMosaicScale?.(scale)
  }

  /**
   * 调整取景缩放；已载入的模型立即重算，之后载入的模型沿用同一值。
   * @param {number} value - 1 为原版，小于 1 拉远看全，大于 1 推近。
   * @returns {boolean} 是否接受该值。
   */
  setFrameScale(value) {
    const scale = Number(value)
    if (!Number.isFinite(scale) || scale <= 0) return false
    this.frameScale = Math.min(3, Math.max(0.25, scale))
    this.fit(true)
    return true
  }

  /**
   * 载入并显示一个模型。
   * @param {object} document - 已校验的模型文档（见 ``parseLive2d``）。
   * @param {{time?: number}} [options] - 起始脚本时间。
   * @returns {Promise<void>}
   */
  async show(document, { time = 0 } = {}) {
    const token = ++this.token
    this.layer.hidden = false
    // 同一模型再次出现（酒馆三段、回看同一段）时复用已载入的 moc3 与贴图：
    // 重建要重新解析模型、解码并上传贴图，切段那一刻会明显卡一下。
    const retained = this.retained?.id === document.model ? this.retained : null
    this.retained = null
    if (retained) {
      this.document = document
      this.modelId = document.model
      this.model = retained.model
      this.tracks = retained.tracks
      // 状态机重新从默认状态起步；同一段回看不能继承上一次的轨道进度。
      this.tracks.initialize(time)
      const app = this.app
      if (app) {
        app.stage.addChild(this.model)
        if (app.view.parentElement !== this.layer) this.layer.replaceChildren(app.view)
        this.model.autoUpdate = true
        app.ticker.start()
      }
      this.fit(true)
      this.apply(time)
      return
    }
    this.releaseRetained()
    this.clearModel()
    this.document = document
    const performance = parsePerformance(await this.fetchJson(document.performance))
    // 材质表决定每层的着色器：unlit 走普通混合，mosaic 取样屏幕做像素化。
    // 读不到就按普通混合画，并在舞台提示里说明。
    const materials = await this.fetchJson(document.materials).catch(() => null)
    if (token !== this.token) return
    await loadCore()
    if (token !== this.token) return
    const PIXI = this.pixi ?? (await import(PIXI_URL))
    this.pixi = PIXI
    await import(UNSAFE_EVAL_URL)
    const { Live2DModel, Cubism4ModelSettings } = await import(CUBISM4_URL)
    if (token !== this.token) return
    Live2DModel.registerTicker(PIXI.Ticker)
    PIXI.Ticker.shared.maxFPS = MAX_FPS
    // 清单即时拼：文件地址都用绝对地址，模型清单不落盘，也就不带代际路径。
    const settings = new Cubism4ModelSettings({
      url: this.asset(document.moc),
      Version: 3,
      FileReferences: {
        Moc: this.asset(document.moc),
        Textures: document.textures.map((path) => this.asset(path)),
      },
    })
    const model = await Live2DModel.from(settings, {
      autoHitTest: false,
      autoFocus: false,
      autoUpdate: true,
      motionPreload: 'NONE',
      idleMotionGroup: '',
    })
    if (token !== this.token) {
      this.disposeModel(model)
      return
    }
    // 渲染器整段播放复用一个：切段落、换模型只销毁模型本身。每次重建 WebGL
    // 上下文都要重新编译着色器，动态 CG 刚出现时会卡一下。
    const app = this.app ?? this.createApp(PIXI)
    if (token !== this.token) {
      this.disposeModel(model)
      return
    }
    app.stage.addChild(model)
    app.ticker.start()
    this.model = model
    this.modelId = document.model
    this.tracks = new MotionTracks(performance)
    this.tracks.initialize(time)
    // 口型只驱动基础张嘴参数；多角色模型带后缀的嘴部参数留给各自的动画。
    const parameterIds = typeof model.internalModel?.coreModel?.getParameterIds === 'function'
      ? model.internalModel.coreModel.getParameterIds()
      : []
    this.mouthIds = parameterIds.filter((id) => id === 'ParamMouthOpenY')
    this.mouthActive = false
    // 后处理在线性空间里合成，材质层据此决定要不要把贴图解码到线性；顺序不能反。
    // 材质层装不上时贴图仍按 sRGB 写，后期必须一起撤掉，否则场景会被当线性再编码一次。
    const post = this.installPostProcess(model, materials)
    if (!this.installMaterials(model, materials, post) && post) {
      this.dropPostProcess(model, '材质渲染不可用，按普通混合与无后期播放')
    }
    // 原生贴图只有一级 mipmap、采样是双线性；默认设置会让边缘发灰。
    for (const texture of model.textures ?? []) {
      texture.baseTexture.scaleMode = PIXI.SCALE_MODES.LINEAR
      texture.baseTexture.mipmap = PIXI.MIPMAP_MODES.OFF
    }
    model.internalModel.on('beforeModelUpdate', () => this.apply())
    if (app.view.parentElement !== this.layer) this.layer.replaceChildren(app.view)
    this.fit(true)
    this.apply(time)
  }

  /**
   * 按材质表接管模型的逐层作画。
   *
   * 材质表缺失、版本不认识或某层参数不全时退回旧做法：关掉 mosaic/effect 层，
   * 其余按普通混合画，并把原因记进 {@link LiveStage#materialNote}；不因为材质
   * 问题让整段 CG 报错。
   *
   * @param {object} model - 已载入的 `Live2DModel`。
   * @param {object|null} materials - `materials.json` 文档。
   * @param {boolean} [linear] - 有后处理时为真：贴图解码到线性，交给后处理统一编码。
   * @returns {boolean} 材质渲染器装成功时返回 true。
   */
  installMaterials(model, materials, linear = false) {
    if (!materials) {
      this.materialNote = '缺少材质表，马赛克与特效层可能显示为色块'
      return false
    }
    try {
      this.renderers.set(model, new DotabyssMaterialRenderer(model.internalModel, materials, { linear, mosaicScale: this.mosaicScale }))
      this.materialNote = ''
      return true
    } catch (error) {
      // 非 unlit 层按普通混合画会露出整块遮罩，退回时先关掉。
      this.materialNote = `材质渲染不可用（${error.message}），马赛克与特效层已跳过`
      hideDrawables(model, shadedDrawables(materials))
      return false
    }
  }

  /**
   * 按模型体积里的参数接上泛光与色差。
   *
   * 参数由导出器按体积权重算好，播放层只负责重放。整段效果挂在该模型的
   * ``_render`` 上：先把模型画进离屏目标，再跑多级模糊与色差输出到画布。
   * 参数缺失、无效或 WebGL 不支持时按无后期播放，并把原因记进
   * {@link LiveStage#postNote}。
   *
   * @param {object} model - 已载入的 `Live2DModel`。
   * @param {object|null} materials - `materials.json` 文档。
   * @returns {boolean} 真正挂上后处理时返回 true。
   */
  installPostProcess(model, materials) {
    const data = materials?.postProcessing
    if (!data) return false
    let settings
    try {
      settings = postProcessSettings(data, {
        bloom: this.postProcessEnabled,
        chroma: this.postProcessEnabled,
      })
    } catch (error) {
      this.postNote = `后处理参数无效（${error.message}），按无泛光播放`
      return false
    }
    if (!postProcessActive(settings)) return false
    const post = new DotabyssPostProcess(settings)
    const render = model._render.bind(model)
    // 记下原始入口，撤掉后处理时按它还原，不必再包一层。
    post.original = render
    model._render = (renderer) => {
      if (!renderer?.gl) {
        render(renderer)
        return
      }
      try {
        post.render(renderer, () => render(renderer))
      } catch (error) {
        // 后期失败不能连累画面：撤掉钩子，按原样重画这一帧，并让材质层退回
        // sRGB 合成（否则贴图仍按线性解码，画面会明显压暗）。
        this.dropPostProcess(model, `后处理不可用（${error.message}），按无泛光播放`)
        render(renderer)
      }
    }
    this.posts.set(model, post)
    this.postNote = ''
    return true
  }

  /**
   * 撤掉某个模型的后处理，并让材质层退回 sRGB 合成。
   *
   * 后期与材质层是配套的：没有后处理时贴图按 sRGB 写，若还留着后期，场景会被
   * 当成线性值泛光、末尾再编码一次，画面整体过亮。两处退路都走这里，避免只撤
   * 一半。
   *
   * @param {object} model - 已载入的 `Live2DModel`。
   * @param {string} note - 写进 {@link LiveStage#postNote} 的原因。
   * @returns {void}
   */
  dropPostProcess(model, note) {
    const post = this.posts.get(model)
    if (!post) return
    if (post.original) model._render = post.original
    this.posts.delete(model)
    post.destroy()
    post.original = null
    this.renderers.get(model)?.setLinear(false)
    this.postNote = note
  }

  /**
   * 销毁模型，并先卸下它的材质渲染器。
   *
   * 材质渲染器改写的是模型内部渲染器的方法与 Cubism Core 的绘制顺序，模型销毁
   * 后这些钩子必须一起撤掉，否则下一个模型会继续走旧的材质表。
   *
   * @param {object|null} model - 要销毁的模型。
   * @returns {void}
   */
  disposeModel(model) {
    if (!model) return
    const renderer = this.renderers.get(model)
    this.renderers.delete(model)
    renderer?.destroy()
    const post = this.posts.get(model)
    this.posts.delete(model)
    post?.destroy()
    model.destroy({ children: true, texture: true, baseTexture: true })
  }

  /**
   * 创建并持有本舞台的渲染器。
   *
   * @param {object} PIXI - 已载入的 Pixi 命名空间。
   * @returns {object} Pixi Application。
   */
  createApp(PIXI) {
    const { width, height } = this.layer.getBoundingClientRect()
    const app = new PIXI.Application({
      backgroundAlpha: 0,
      // 模型是贴图四边形，MSAA 对边缘没有可见改善，却让整块缓冲按倍数取样。
      antialias: false,
      autoDensity: true,
      resolution: renderResolution(width, height, globalThis.devicePixelRatio || 1, this.pixelBudget),
    })
    app.ticker.maxFPS = MAX_FPS
    this.app = app
    this.sizeKey = ''
    return app
  }

  /**
   * 把当前时刻的轨道值写进 Cubism 模型。
   * @param {number} [time] - 脚本时间；缺省取时钟。
   * @returns {void}
   */
  apply(time = this.clock()) {
    if (!this.model || !this.tracks) return
    const core = this.model.internalModel.coreModel
    for (const item of this.tracks.values(time)) {
      if (item.target === 'ModelOpacity') this.model.alpha = Math.max(0, Math.min(1, item.value))
      else if (item.target === 'PartOpacity') core.setPartOpacityById(item.id, item.value)
      else core.setParameterValueById(item.id, item.value)
    }
    this.applyMouth(core)
  }

  /**
   * 把当前语音响度写进嘴部参数。
   *
   * 官方在语音播放期间用音频频谱驱动 ``ParamMouthOpenY``，语音结束后交还给
   * 表情动画。这里在有语音时覆盖该参数，语音一停先归零一次再放手，避免残留
   * 半张嘴。没有分析器（无 WebAudio）时静默不动。
   *
   * @param {object} core - Cubism 模型核心。
   * @returns {void}
   */
  applyMouth(core) {
    if (!this.mouthIds.length || typeof this.mouth !== 'function') return
    const level = this.mouth()
    if (level === null || level === undefined) {
      if (!this.mouthActive) return
      this.mouthActive = false
      for (const id of this.mouthIds) core.setParameterValueById(id, 0)
      return
    }
    this.mouthActive = true
    const value = Math.max(0, Math.min(1, Number(level) || 0))
    for (const id of this.mouthIds) core.setParameterValueById(id, value)
  }

  /**
   * 执行一条 ``l2dmotion``。
   * @param {unknown} name - 动画名。
   * @param {{time?: number, loop?: boolean}} [options] - 起始时间与循环开关。
   * @returns {boolean} 认识这条动作返回 true。
   */
  play(name, { time = this.clock(), loop = false } = {}) {
    if (!this.tracks) return false
    return this.tracks.play(name, { time, loop })
  }

  /**
   * 隐藏当前模型；渲染器与模型本体留着，下一段显示同一个模型时可以秒挂回。
   * @returns {void}
   */
  hide() {
    this.token += 1
    const model = this.model
    const id = this.modelId
    this.model = null
    this.modelId = ''
    this.document = null
    this.mouthActive = false
    this.app?.ticker.stop()
    if (model) this.app?.stage.removeChild(model)
    this.layer.replaceChildren()
    this.layer.hidden = true
    if (!model) return
    // 隐藏期间模型不再按帧更新参数与物理，留着只是等下一段复用。
    model.autoUpdate = false
    this.releaseRetained()
    this.retained = { id, model, tracks: this.tracks }
    this.tracks = null
  }

  /** @returns {void} 销毁当前模型（不保留），渲染器与监听照旧。 */
  clearModel() {
    const model = this.model
    this.model = null
    this.modelId = ''
    this.tracks = null
    this.document = null
    if (!model) return
    this.app?.stage.removeChild(model)
    this.disposeModel(model)
    // 没有模型时不再按 60 帧空转。
    this.app?.ticker.stop()
  }

  /** @returns {void} 丢弃上一段保留的模型。 */
  releaseRetained() {
    const retained = this.retained
    this.retained = null
    if (retained) this.disposeModel(retained.model)
  }

  /** @returns {void} 销毁模型、画布与监听。 */
  destroy() {
    this.observer?.disconnect()
    this.observer = null
    this.clearModel()
    this.releaseRetained()
    const app = this.app
    this.app = null
    this.sizeKey = ''
    if (app) app.destroy(true, { children: true, texture: true, baseTexture: true })
    this.layer.replaceChildren()
    this.layer.hidden = true
  }

  /**
   * 按容器尺寸缩放模型。
   * @param {boolean} [force] - 尺寸未变也重新贴合。
   * @returns {void}
   */
  fit(force = false) {
    if (!this.app || !this.model) return
    const { width, height } = this.layer.getBoundingClientRect()
    if (!width || !height) return
    // 信息条出现、滚动条变化都会触发 ResizeObserver；尺寸没变时不要重设画布，
    // 否则每帧都可能重建渲染缓冲。
    const key = `${Math.round(width)}x${Math.round(height)}`
    if (!force && key === this.sizeKey) return
    this.sizeKey = key
    this.app.renderer.resize(width, height)
    const size = { width: this.model.internalModel.width, height: this.model.internalModel.height }
    // 原生画布含动作过冲；按 1920×1080 的中央取景框铺满，避免露出未完成的边缘。
    const fit = live2dFrameFit(size, { width, height }, this.frameScale)
    if (!fit) return
    this.model.scale.set(fit.scale)
    this.model.position.set(fit.x, fit.y)
  }
}

let coreLoading = null

/**
 * 载入官方 Cubism Core 脚本，等 WASM 初始化完成。
 * @returns {Promise<void>}
 */
function loadCore() {
  if (globalThis.Live2DCubismCore?.Version?.csmGetVersion) return Promise.resolve()
  if (coreLoading) return coreLoading
  coreLoading = new Promise((resolve, reject) => {
    const script = document.createElement('script')
    script.src = CORE_SCRIPT
    script.async = true
    const timer = globalThis.setTimeout(() => fail(new Error('Live2D 运行库加载超时')), CORE_TIMEOUT)
    const fail = (error) => {
      globalThis.clearTimeout(timer)
      script.remove()
      coreLoading = null
      reject(error)
    }
    script.onerror = () => fail(new Error('Live2D 运行库加载失败: ' + CORE_SCRIPT))
    script.onload = () => {
      // 脚本可能在 WASM 还没就绪时就触发 onload，这里轮询到版本号可用。
      const ready = () => {
        if (!script.isConnected) return
        try {
          if (globalThis.Live2DCubismCore?.Version?.csmGetVersion()) {
            globalThis.clearTimeout(timer)
            resolve()
            return
          }
        } catch {
          // 初始化期间的异常按未就绪处理，下一轮再试。
        }
        globalThis.setTimeout(ready, 25)
      }
      ready()
    }
    document.head.append(script)
  })
  return coreLoading
}
