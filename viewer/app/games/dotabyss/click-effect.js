/**
 * DOTABYSS 点击特效：每次点按在指针位置放一簇粒子。
 *
 * 参数与贴图来自剧情窗口文档的 ``click`` 字段，由导出器从客户端
 * ``TouchEffect`` 粒子层读出：每层有自己的延迟、寿命、尺寸曲线、颜色渐变与
 * 起始旋转。播放层只按同样的曲线采样，再画到一张一次性画布上。
 *
 * 与参考实现的差别只在坐标：参考播放器把画布按视口坐标 ``fixed`` 摆放，
 * 本仓库的舞台只是页面里的一块，所以画布挂进舞台、坐标换算成舞台内的位置。
 *
 * @module viewer/app/games/dotabyss/click-effect
 */

/** 单帧画布边长（CSS 像素按舞台比例缩放）。 */
const CANVAS_SIZE = 400
/** 同时存在的特效上限；超出先撤最早的，避免连点堆满画布。 */
const MAX_EFFECTS = 6
/** 减弱动态效果时只留一帧短暂闪光。 */
const REDUCED_FRAME_TIME = 0.35

/**
 * 采样 Unity 的 MinMaxCurve。
 *
 * 实现在 :mod:`viewer/app/core/story-particles`，点击特效与演出粒子共用同一份。
 *
 * @param {object|null} spec - MinMaxCurve 字段。
 * @param {number} time - 归一化时间（0–1）。
 * @returns {number} 曲线值。
 */
import { particleCurve, particleGradient } from '../../core/story-particles.js'

export { particleCurve, particleGradient }

/**
 * 一簇点击粒子。
 *
 * 与播放器共用舞台：``root`` 收指针事件，``stage`` 承载画布。两处分开是因为
 * 舞台层 ``pointer-events: none``，点击实际落在外层的推进按钮上。
 */
export class DotabyssClickEffect {
  /**
   * @param {object} config - 窗口文档的 ``click`` 字段。
   * @param {object} options - 播放参数。
   * @param {(path: string) => string} options.asset - 代际相对路径 → 同源地址。
   * @param {HTMLElement} options.root - 接收指针事件的宿主。
   * @param {HTMLElement} options.stage - 承载画布的舞台层。
   * @param {Document} [options.document] - 文档对象。
   * @param {() => number} [options.random] - 随机源。
   * @param {() => boolean} [options.enabled] - 当前是否允许出特效。
   */
  constructor(config, { asset, root, stage, document: doc = globalThis.document, random = Math.random, enabled = () => true }) {
    this.config = config
    this.document = doc
    this.root = root
    this.stage = stage
    this.random = random
    this.enabled = enabled
    this.images = new Map()
    this.tints = new Map()
    this.effects = new Set()
    this.disposed = false
    this.failed = false
    this.ready = Promise.all(
      [...new Set((config.layers || []).map((layer) => layer.file))].map((file) => new Promise((resolve) => {
        if (!file) {
          resolve()
          return
        }
        const image = new Image()
        image.onload = () => {
          this.images.set(file, image)
          resolve()
        }
        image.onerror = () => resolve()
        image.src = asset(file)
      })),
    ).then(() => {
      // 一张贴图都没有时整段跳过：没有图就只剩空画布。
      this.failed = this.images.size === 0
    })
    this.onPointer = (event) => {
      if (this.disposed || event.button !== 0 || !this.enabled()) return
      if (event.target?.closest?.('[data-no-click-effect]')) return
      const rect = this.stage.getBoundingClientRect()
      this.burst(event.clientX - rect.left, event.clientY - rect.top)
    }
    this.root.addEventListener('pointerdown', this.onPointer, { capture: true })
  }

  /**
   * 取一张按颜色烘好的贴图；同一组合只做一次。
   * @param {string} file - 贴图键。
   * @param {number[]} color - 0–255 的目标颜色。
   * @returns {HTMLCanvasElement} 染色后的画布。
   */
  tinted(file, color) {
    const key = `${file}:${color.join(',')}`
    const cached = this.tints.get(key)
    if (cached) return cached
    const source = this.images.get(file)
    const canvas = this.document.createElement('canvas')
    canvas.width = source.width
    canvas.height = source.height
    const context = canvas.getContext('2d')
    context.drawImage(source, 0, 0)
    context.globalCompositeOperation = 'source-atop'
    context.fillStyle = `rgb(${color.join(',')})`
    context.fillRect(0, 0, canvas.width, canvas.height)
    // 染色组合不可控（每颗粒子一种颜色），到量就整体清空，别让缓存无限长。
    if (this.tints.size > 64) this.tints.clear()
    this.tints.set(key, canvas)
    return canvas
  }

  /**
   * 在舞台坐标处放一簇粒子。
   * @param {number} x - 舞台内横坐标（CSS 像素）。
   * @param {number} y - 舞台内纵坐标（CSS 像素）。
   * @returns {void}
   */
  burst(x, y) {
    this.ready.then(() => {
      if (this.disposed || this.failed || !this.stage.isConnected) return
      const config = this.config
      const width = this.stage.getBoundingClientRect().width || 1920
      const scale = 0.5 * Math.min(1, width / 1920)
      const size = CANVAS_SIZE * scale
      const canvas = this.document.createElement('canvas')
      canvas.className = 'dotabyss-click-effect'
      canvas.setAttribute('aria-hidden', 'true')
      canvas.width = CANVAS_SIZE
      canvas.height = CANVAS_SIZE
      Object.assign(canvas.style, {
        position: 'absolute',
        left: `${x - size / 2}px`,
        top: `${y - size / 2}px`,
        width: `${size}px`,
        height: `${size}px`,
        pointerEvents: 'none',
      })
      this.stage.append(canvas)
      const particles = config.layers.flatMap((layer) => Array.from(
        { length: Math.min(50, layer.count) },
        () => this.spawn(layer),
      ))
      const effect = { canvas, frame: 0 }
      this.effects.add(effect)
      while (this.effects.size > MAX_EFFECTS) {
        const first = this.effects.values().next().value
        this.remove(first)
      }
      const started = performance.now()
      const context = canvas.getContext('2d')
      const reduced = typeof matchMedia === 'function'
        && matchMedia('(prefers-reduced-motion: reduce)').matches
      const draw = () => {
        if (this.disposed || !canvas.isConnected) {
          this.remove(effect)
          return
        }
        const elapsed = (performance.now() - started) / 1000
        if (elapsed > (reduced ? 0.15 : config.duration)) {
          this.remove(effect)
          return
        }
        context.clearRect(0, 0, CANVAS_SIZE, CANVAS_SIZE)
        for (const particle of particles) {
          this.paint(context, particle, reduced ? REDUCED_FRAME_TIME : elapsed, config.pixelsPerUnit)
        }
        effect.frame = requestAnimationFrame(draw)
      }
      draw()
    })
  }

  /**
   * 生成一颗粒子的初始位置与颜色。
   * @param {object} layer - 层参数。
   * @returns {object} 粒子。
   */
  spawn(layer) {
    let px = 0
    let py = 0
    // 多颗粒子时按形状边界错开：Unity 的盒形发射器在局部 XY 平面撒点，
    // 这里用同样的四个边缘 + 随机偏移近似。
    if (layer.count > 1) {
      const edge = Math.floor(this.random() * 4)
      const offset = this.random() - 0.5
      const shape = layer.shape?.m_Scale || { x: 0, y: 0, z: 0 }
      const ax = (edge === 0 ? 0.5 : edge === 2 ? -0.5 : offset) * shape.x
      const ay = (edge === 1 ? 0.5 : edge === 3 ? -0.5 : offset) * shape.z
      px = (ax - ay) / Math.SQRT2
      py = (ax + ay) / Math.SQRT2
    }
    return {
      layer,
      x: px,
      y: py,
      color: particleGradient(layer.color, Math.round(this.random() * 7) / 7),
    }
  }

  /**
   * 画一颗粒子；超出寿命或尺寸/透明度为 0 时跳过。
   * @param {CanvasRenderingContext2D} context - 画布上下文。
   * @param {object} particle - 粒子。
   * @param {number} elapsed - 特效已播放的秒数。
   * @param {number} pixelsPerUnit - 粒子单位到画布像素的换算。
   * @returns {void}
   */
  paint(context, particle, elapsed, pixelsPerUnit) {
    const layer = particle.layer
    const time = (elapsed - layer.delay) / layer.lifetime
    if (!(time >= 0 && time <= 1)) return
    const size = layer.size * Math.abs(layer.scale) * pixelsPerUnit * particleCurve(layer.sizeCurve, time)
    const alpha = particleGradient(layer.fade, time, true)
    if (!(size > 0) || !(alpha > 0)) return
    const image = this.images.get(layer.file)
    if (!image) return
    context.save()
    context.translate(CANVAS_SIZE / 2 + particle.x * pixelsPerUnit, CANVAS_SIZE / 2 + particle.y * pixelsPerUnit)
    context.rotate(layer.rotation)
    context.globalAlpha = Math.min(1, alpha)
    context.drawImage(this.tinted(layer.file, particle.color), -size / 2, -size / 2, size, size)
    context.restore()
  }

  /**
   * 撤掉一簇粒子。
   * @param {object} effect - 特效记录。
   * @returns {void}
   */
  remove(effect) {
    if (effect.frame) cancelAnimationFrame(effect.frame)
    effect.canvas.remove()
    this.effects.delete(effect)
  }

  /** @returns {void} 卸下监听并清掉所有特效。 */
  destroy() {
    this.disposed = true
    this.root.removeEventListener('pointerdown', this.onPointer, { capture: true })
    for (const effect of [...this.effects]) this.remove(effect)
    this.images.clear()
    this.tints.clear()
  }
}
