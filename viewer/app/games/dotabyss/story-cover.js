/**
 * R18 剧情封面：把动态 CG 的首帧定格成列表缩略图。
 *
 * R18 剧情（`hmr_`）的正文是 Live2D 动态 CG，目录里没有静帧图，所以封面按
 * TSKX 的做法在列表行里定格首帧。区别在于渲染代价：Live2D 要解析 moc3、解码
 * 贴图并上传 GPU，一张封面一个 WebGL 上下文会把浏览器拖垮，因此这里全程只用
 * **一个离屏舞台**：
 *
 * 1. 槽位进入视口才排队，避免一次把整个角色的 R18 封面都算出来；
 * 2. 队列串行执行，同一时刻只有一个模型占着 GPU；
 * 3. 渲染完立刻把画布读成 JPEG data URL 并销毁模型，缩略图从此是普通 `<img>`，
 *    离开页面后不再需要 WebGL。
 *
 * 封面失败（运行库缺失、模型文档损坏、素材未缓存）一律静默回退到行首编号，
 * 不阻断列表，也不写进播放提示。
 *
 * @module viewer/app/games/dotabyss/story-cover
 */

import { LiveStage } from './live2d.js'
import { parseLive2d } from './dotabyss-catalog.js'

/** 离屏舞台的 CSS 尺寸；16:9，够 2× 屏的 76px 缩略图使用。 */
const COVER_WIDTH = 320
const COVER_HEIGHT = 180
/** 渲染缓冲的像素预算：封面只要缩略图清晰度，不给全屏 CG 的预算。 */
const COVER_PIXELS = COVER_WIDTH * COVER_HEIGHT * 4
/** JPEG 质量；封面是照片类内容，0.8 足够且能把 data URL 压在十几 KB。 */
const COVER_QUALITY = 0.82

/**
 * R18 封面渲染器。
 *
 * 实例在整个页面生命周期里只建一个：缓存的 data URL 跨角色复用，同一个模型
 * 第二次出现时直接命中，不再进渲染队列。
 */
export class StoryCoverRenderer {
  /**
   * @param {object} options - 构造参数。
   * @param {Record<string, string>} options.live2d - 模型 id → 派生文档路径。
   * @param {(path: string) => string} options.asset - 代际相对路径 → 同源地址。
   * @param {(path: string) => Promise<object>} options.fetchDerived - 读派生目录里的 JSON。
   * @param {(path: string) => Promise<object>} options.fetchAsset - 读素材根里的 JSON。
   * @param {string} options.generation - 代际 id。
   * @param {object} options.source - 代际来源摘要。
   */
  constructor({ live2d = {}, asset, fetchDerived, fetchAsset, generation, source }) {
    this.live2d = live2d
    this.asset = asset
    this.fetchDerived = fetchDerived
    this.fetchAsset = fetchAsset
    this.generation = generation
    this.source = source
    /** 模型 id → 已渲染的 data URL。 */
    this.cache = new Map()
    /** 模型 id → 正在排队的渲染；同一模型只排一次。 */
    this.pending = new Map()
    /** 模型 id → 等待结果的槽位。 */
    this.waiters = new Map()
    /** 串行队列的尾巴。 */
    this.tail = Promise.resolve()
    this.stage = null
    this.layer = null
    this.observer = null
    this.disposed = false
    /** 最近一次渲染失败的原因；成功时不更新。 */
    this.lastError = ''
  }

  /**
   * 把一个封面槽位挂到模型上。
   *
   * @param {HTMLElement} slot - 行内的封面容器。
   * @param {string} modelId - 模型 id；为空时什么都不做。
   * @returns {void}
   */
  mount(slot, modelId) {
    if (this.disposed || !slot || !modelId) return
    const image = document.createElement('img')
    image.className = 'pa-ep-cover-img'
    image.alt = ''
    image.width = COVER_WIDTH
    image.height = COVER_HEIGHT
    image.decoding = 'async'
    image.hidden = true
    slot.append(image)
    const cached = this.cache.get(modelId)
    if (cached) {
      this.show(slot, image, cached)
      return
    }
    this.wait(slot, image, modelId)
    this.observe(slot, modelId)
  }

  /**
   * 记下等待者并入队。
   * @param {HTMLElement} slot - 封面容器。
   * @param {HTMLImageElement} image - 缩略图节点。
   * @param {string} modelId - 模型 id。
   * @returns {void}
   */
  wait(slot, image, modelId) {
    const set = this.waiters.get(modelId) ?? new Set()
    set.add({ slot, image })
    this.waiters.set(modelId, set)
  }

  /**
   * 槽位进入视口后才真正排队；离屏的封面不占渲染时间。
   * @param {HTMLElement} slot - 封面容器。
   * @param {string} modelId - 模型 id。
   * @returns {void}
   */
  observe(slot, modelId) {
    if (typeof IntersectionObserver !== 'function') {
      this.enqueue(modelId)
      return
    }
    this.observer ??= new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue
        const id = entry.target.dataset.coverModel
        this.observer.unobserve(entry.target)
        if (id) this.enqueue(id)
      }
    }, { rootMargin: '160px 0px' })
    slot.dataset.coverModel = modelId
    this.observer.observe(slot)
  }

  /**
   * 排进串行队列；同一模型重复排队只渲染一次。
   * @param {string} modelId - 模型 id。
   * @returns {void}
   */
  enqueue(modelId) {
    if (this.disposed || this.pending.has(modelId)) return
    const task = this.tail.then(() => this.render(modelId)).catch((error) => {
      this.lastError = String(error?.stack || error)
      return null
    })
    this.pending.set(modelId, task)
    this.tail = task
    void task.then((url) => {
      this.pending.delete(modelId)
      const waiters = this.waiters.get(modelId)
      this.waiters.delete(modelId)
      if (!url) return
      this.cache.set(modelId, url)
      for (const { slot, image } of waiters ?? []) this.show(slot, image, url)
    })
  }

  /**
   * 渲染一个模型的首帧并读成 data URL。
   * @param {string} modelId - 模型 id。
   * @returns {Promise<string|null>} data URL；任何一步失败都返回 null。
   */
  async render(modelId) {
    const path = this.live2d?.[modelId]
    if (!path) return null
    const doc = await this.fetchDerived(path)
    const parsed = parseLive2d(doc, { generation: this.generation, source: this.source })
    const stage = this.ensureStage()
    await stage.show(parsed, { time: 0 })
    const app = stage.app
    const model = stage.model
    if (!app || !model) return null
    try {
      // 冻结在首帧：停掉自动推进，手动走一帧让参数落到可绘制状态，再读画布。
      app.ticker.stop()
      stage.apply(0)
      app.ticker.update(performance.now())
      app.renderer.render(app.stage)
      const url = app.view.toDataURL('image/jpeg', COVER_QUALITY)
      return url && url.length > 1024 ? url : null
    } finally {
      // 缩略图已经读成图片，模型立刻释放：封面再多也只占一份 GPU 内存。
      stage.clearModel()
      stage.releaseRetained()
    }
  }

  /**
   * 按需创建离屏舞台；尺寸固定，渲染器与 WebGL 上下文全程复用。
   * @returns {LiveStage} 舞台。
   */
  ensureStage() {
    if (this.stage) return this.stage
    const layer = document.createElement('div')
    layer.className = 'pa-cover-stage'
    layer.setAttribute('aria-hidden', 'true')
    document.body.append(layer)
    this.layer = layer
    this.stage = new LiveStage({
      layer,
      asset: (item) => this.asset(item),
      fetchJson: (item) => this.fetchAsset(item),
      clock: () => 0,
      pixelBudget: COVER_PIXELS,
      // 缩略图上泛光与色差只会糊掉细节，关掉也省一次离屏合成。
      postProcess: false,
    })
    return this.stage
  }

  /**
   * 把渲染结果写进槽位。
   * @param {HTMLElement} slot - 封面容器。
   * @param {HTMLImageElement} image - 缩略图节点。
   * @param {string} url - data URL。
   * @returns {void}
   */
  show(slot, image, url) {
    if (!slot.isConnected || !image.isConnected) return
    image.src = url
    image.hidden = false
    slot.classList.add('is-ready')
  }

  /**
   * 释放离屏渲染器与排队中的槽位；已缓存的封面保留，下次直接命中。
   * @returns {void}
   */
  release() {
    this.observer?.disconnect()
    this.observer = null
    this.waiters.clear()
    this.stage?.destroy()
    this.stage = null
    this.layer?.remove()
    this.layer = null
  }

  /** @returns {void} 彻底销毁：清空缓存并停止后续排队。 */
  destroy() {
    this.disposed = true
    this.release()
    this.cache.clear()
    this.pending.clear()
  }
}
