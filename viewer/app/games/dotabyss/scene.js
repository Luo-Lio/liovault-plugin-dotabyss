/**
 * DOTABYSS 舞台层：背景、立绘、副图、相机、转场与文本覆盖层。
 *
 * 命令里的坐标都按 1920×1080 设计稿给，这一层只做单位换算与 DOM 操作；
 * 普通素材缺失时由播放层显示原因，Spine 初始化失败时提示并回退到静态立绘。
 * Live2D、后处理不在这层，遇到相关命令返回 false，让播放层统一计数；演出特效在这里挂宿主，粒子本身由
 * ``story-particles.js`` 重放。
 *
 * 行为移植自参考实现的 ``story-scene.ts``：有分层场景时按导出的图层矩形摆放
 * （预制体根单位与设计稿 1:1），没有分层数据时整张合成图按 900 设计单位高居中显示。
 *
 * @module viewer/app/games/dotabyss/scene
 */

import { parseEffect } from './dotabyss-catalog.js'
import { mountSpine as defaultMountSpine, spineReady as defaultSpineReady } from '../../core/spine-canvas.js'
import { StoryParticles } from '../../core/story-particles.js'

const DESIGN_WIDTH = 1920
const DESIGN_HEIGHT = 1080
/**
 * 原始舞台单位到 1920×1080 设计稿的换算。
 *
 * 图层矩形、``charamove`` 坐标与 ``charaMask`` 参数同在 3072×1728 的
 * 原始舞台坐标（``1536,1536`` 是遮罩全开），设计稿宽 1920，故统一为
 * ``1920 / 3072``。站位不换算会把同一原始坐标里的两人推得过开。
 * 248 份立绘的并集高度中位数 1441 乘该值约等于 900，即
 * :data:`PORTRAIT_HEIGHT`，可作交叉印证。
 */
const PORTRAIT_UNIT = 1920 / 3072
/** 单张合成立绘在舞台上的显示高度（设计单位）。 */
const PORTRAIT_HEIGHT = 900
/** 像素剧情的立绘略小，给像素背景留边。 */
const PORTRAIT_HEIGHT_DOT = 720
/** 背景原图通常比舞台大，平移时不能露出舞台外的空白。 */
const BACKGROUND_SIZE = 2744
/**
 * 像素剧情的一个舞台单位对应的设计稿像素。
 *
 * 与编译器的 ``_percent_of_dot`` 同口径：0–20 映射到 0–100% 舞台宽，
 * 即 1 单位 = 5% × 1920 = 96 px。``dotcameramove`` / ``dotarcmove``
 * 这类命令给的是同一套舞台单位。
 */
const DOT_UNIT = 96

/** @param {number} value - 设计单位。 @returns {string} 可直接写进样式的像素值。 */
function px(value) {
  return `calc(${value} * var(--dotabyss-unit))`
}

/**
 * 把立绘图层矩形从原始舞台单位换算到设计稿单位。
 * @param {object} layer - 导出器给出的图层记录。
 * @returns {object} 浅拷贝；x/y/width/height 为有限数字时按 {@link PORTRAIT_UNIT} 换算。
 */
function scalePortraitLayer(layer) {
  const result = { ...layer }
  for (const key of ['x', 'y', 'width', 'height']) {
    const value = Number(layer?.[key])
    if (Number.isFinite(value)) result[key] = value * PORTRAIT_UNIT
  }
  return result
}

/** @param {unknown} value - 参数。 @param {boolean} [fallback=false] - 缺省值。 @returns {boolean} 是否开启。 */
function enabled(value, fallback = false) {
  if (value === undefined || value === null || value === '') return fallback
  return /^(on|true|1)$/iu.test(String(value))
}

/** @param {unknown} value - 参数。 @param {number} [fallback=0] - 缺省值。 @returns {number} 有限数值。 */
function number(value, fallback = 0) {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : fallback
}

/** @param {Document} doc - 文档。 @param {string} tag - 标签名。 @param {string} className - 类名。 @returns {HTMLElement} 节点。 */
function element(doc, tag, className) {
  const node = doc.createElement(tag)
  node.className = className
  return node
}

/**
 * 相机状态对应的 CSS 变换。
 *
 * ``lens`` 来自 ``dotcameralensmove``：Unity 的 lensShift 以视口高为单位，
 * 这里按同一比例换算成设计稿像素。没有更好的 2D 对应，因此只在纵向平移。
 * @param {{x: number, y: number, scale: number, lens: number}} state - 相机状态。
 * @returns {string} 可直接写进样式的变换。
 */
function cameraTransform(state) {
  const y = state.y + state.lens * DESIGN_HEIGHT
  return `translate(${px(state.x)}, ${px(-y)}) scale(${state.scale})`
}

/**
 * 特效宿主的 CSS 变换；位置按舞台单位换算。
 * @param {object} record - 特效宿主记录。
 * @returns {string} 变换字符串。
 */
function prefabTransform(record) {
  const offset = record.offset ?? { x: 0, y: 0 }
  const scale = record.scale ?? { x: 1, y: 1 }
  const rotation = record.rotation ?? { z: 0 }
  return `translate(${px(offset.x)}, ${px(-offset.y)}) `
    + `rotate(${rotation.z ?? 0}deg) scale(${scale.x}, ${scale.y})`
}

/** 情绪符号的锚点在立绘的哪个位置；缺省与参考实现一致。 */
const EMOTION_ANCHOR = { x: 0, y: 0, scale: [1, 1] }
const EMOTION_ORIGIN = [-75, -75]

/**
 * 舞台。
 */
export class StoryScene {
  /**
   * @param {object} player - 播放器：``stage/back/camera/asset/story/animate/token``。
   */
  constructor(player) {
    this.player = player
    this.actors = new Map()
    this.images = new Map()
    // 演出特效按槽位存宿主；与 ``images``（副图）分开，避免同名的槽位互顶。
    this.prefabs = new Map()
    this.loaded = new Map()
    this.seekActors = null
    this.resourceEpoch = 0
    this.imageRevisions = new Map()
    this.backgroundRevision = 0
    this.root = element(player.stage.ownerDocument, 'div', 'dotabyss-actors')
    this.imagesRoot = element(player.stage.ownerDocument, 'div', 'dotabyss-scene-images')
    this.effects = element(player.stage.ownerDocument, 'div', 'dotabyss-effects')
    player.camera.prepend(this.imagesRoot, this.root)
    player.camera.append(this.effects)
    this.overlay = element(player.stage.ownerDocument, 'div', 'dotabyss-text-overlay')
    this.overlay.hidden = true
    player.stage.append(this.overlay)
    this.snapshot = null
    this.cameraState = { x: 0, y: 0, scale: 1, lens: 0 }
    // 像素剧情的背景层：``dotbgload`` 未接入，这里只记录 show/delete 的
    // 可见层，供后续 3D 舞台复用；没有内容时这些命令不会画替身。
    this.dotLayers = new Set()
  }

  /**
   * 清空舞台并复位相机与背景位置。
   * @returns {void}
   */
  reset({ keepActors = false } = {}) {
    this.resourceEpoch += 1
    this.backgroundRevision += 1
    this.snapshot?.remove()
    this.snapshot = null
    this.seekActors = keepActors ? new Set(this.actors.keys()) : null
    for (const [id, actor] of this.actors) {
      if (keepActors) {
        actor.token = this.player.token
        actor.faceRevision = (actor.faceRevision ?? 0) + 1
        actor.viewer?.setPaused?.(true)
        actor.el.hidden = true
        actor.el.style.opacity = '0'
        actor.el.style.filter = ''
        actor.body.style.filter = ''
        Object.assign(actor, {
          x: 0,
          y: 0,
          scale: 1,
          scaleX: 1,
          scaleY: 1,
          facing: 1,
          rotation: 0,
          offsetX: 0,
          offsetY: 0,
          face: 'Normal',
          closed: false,
          pose: 0,
        })
        actor.maskLeft = 1536
        actor.maskRight = 1536
        actor.maskWidth = 3072
        for (const layer of actor.layers) {
          layer.el.hidden = true
          layer.el.style.translate = ''
          layer.el.style.scale = ''
          layer.el.style.clipPath = ''
        }
        if (actor.spineBox) actor.spineBox.el.style.clipPath = ''
        this.place(actor, 0, true)
      } else {
        actor.viewer?.destroy?.()
        actor.viewer = null
        actor.el.remove()
        this.actors.delete(id)
      }
    }
    for (const image of this.images.values()) image.el.remove()
    for (const prefab of this.prefabs.values()) prefab.destroy()
    if (!keepActors) this.actors.clear()
    this.images.clear()
    this.imageRevisions.clear()
    this.prefabs.clear()
    this.imagesRoot.replaceChildren()
    this.effects.replaceChildren()
    this.overlay.hidden = true
    this.titleText = null
    this.cameraState = { x: 0, y: 0, scale: 1, lens: 0 }
    this.dotLayers.clear()
    const width = this.player.window?.doc?.background?.size?.[0] ?? BACKGROUND_SIZE
    const height = this.player.window?.doc?.background?.size?.[1] ?? BACKGROUND_SIZE
    Object.assign(this.player.back.style, {
      inset: 'auto',
      left: px((DESIGN_WIDTH - width) / 2),
      top: px((DESIGN_HEIGHT - height) / 2),
      width: px(width),
      height: px(height),
    })
    this.player.camera.style.transform = ''
    this.player.camera.hidden = false
    this.player.camera.style.opacity = '1'
  }

  /** 清理 seek 重放过程中未再次载入的演员。 @returns {void} */
  finishSeek() {
    if (!this.seekActors) return
    for (const id of this.seekActors) this.removeActor(id)
    this.seekActors = null
  }

  /** @param {string} id - 演员槽位。 @returns {void} 移除演员并销毁 viewer。 */
  removeActor(id) {
    const actor = this.actors.get(id)
    if (!actor) return
    const emotionKey = `emotion:${id}`
    this.imageRevisions.set(emotionKey, (this.imageRevisions.get(emotionKey) ?? 0) + 1)
    this.images.get(emotionKey)?.el.remove()
    this.images.delete(emotionKey)
    actor.viewer?.destroy?.()
    actor.viewer = null
    actor.el.remove()
    this.actors.delete(id)
    this.seekActors?.delete(id)
  }

  /**
   * 载入一个角色槽位；同一槽位只建一次。
   * @param {string} id - 槽位名，如 ``chara_1``。
   * @returns {Promise<object|null>} 角色句柄；缺素材时返回 null。
   */
  async actor(id) {
    if (this.actors.has(id)) {
      const actor = this.actors.get(id)
      if (this.seekActors?.has(id)) actor.seekReused = true
      this.seekActors?.delete(id)
      return actor
    }
    const spec = this.player.story?.actors?.[id]
    if (!spec?.file && !spec?.spine) return null
    const token = this.player.token
    const doc = this.player.stage.ownerDocument
    const root = element(doc, 'div', 'dotabyss-actor')
    const body = element(doc, 'div', 'dotabyss-actor-body')
    root.append(body)
    // 载入不等于登台：参考实现把新角色建成隐藏态，等 `charashow` 才出现。
    // 有些脚本会先载入两个造型、只让其中一个上台，提前显示会叠出重影。
    root.hidden = true
    let sceneData = null
    if (spec.scene && !spec.spine) {
      if (!this.loaded.has(spec.scene)) {
        this.loaded.set(spec.scene, this.player.portraitScene(spec.scene))
      }
      try {
        sceneData = await this.loaded.get(spec.scene)
      } catch (error) {
        this.loaded.delete(spec.scene)
        throw error
      }
      if (token !== this.player.token) return null
    }
    const actor = {
      id,
      token,
      faceRevision: 0,
      el: root,
      body,
      x: 0,
      y: 0,
      scale: 1,
      scaleX: 1,
      scaleY: 1,
      facing: 1,
      rotation: 0,
      offsetX: 0,
      offsetY: 0,
      face: 'Normal',
      closed: false,
      pose: 0,
      layers: [],
      anchors: sceneData?.anchors ?? {},
    }
    this.root.append(root)
    this.actors.set(id, actor)
    const height = this.player.story?.program?.dot_stage ? PORTRAIT_HEIGHT_DOT : PORTRAIT_HEIGHT
    if (spec.spine) {
      const spineHeight = spec.spine.height ?? height
      const spineWidth = spec.spine.width ?? spineHeight * 0.9333
      const container = element(doc, 'div', 'dotabyss-actor-spine')
      Object.assign(container.style, {
        position: 'absolute',
        left: px(-spineWidth / 2),
        top: px(-spineHeight / 2),
        width: px(spineWidth),
        height: px(spineHeight),
        pointerEvents: 'none',
      })
      body.append(container)
      actor.spineBox = { el: container, x: -spineWidth / 2, width: spineWidth }

      const isCurrent = () => actor.token === this.player.token && this.actors.get(id) === actor
      const noteSpine = (reason) => this.player.onSpineNotice?.(reason instanceof Error ? reason.message : String(reason))
      const addFallback = async (reason) => {
        if (!isCurrent()) return
        noteSpine(reason)
        actor.viewer?.destroy?.()
        actor.viewer = null
        container.remove()
        if (!spec.file) return
        let fallbackScene = null
        if (spec.scene) {
          try {
            if (!this.loaded.has(spec.scene)) this.loaded.set(spec.scene, this.player.portraitScene(spec.scene))
            fallbackScene = await this.loaded.get(spec.scene)
          } catch (error) {
            this.loaded.delete(spec.scene)
            noteSpine(`静态立绘分层读取失败：${error?.message ?? error}`)
          }
        }
        if (!isCurrent()) return
        this.addPortraitLayers(actor, spec, fallbackScene, doc, height)
      }

      try {
        const ready = this.player.spineReady ?? defaultSpineReady
        const mount = this.player.mountSpine ?? defaultMountSpine
        if (!ready()) throw new Error('Spine 运行时未加载')
        const mounted = mount({
          doc,
          container,
          atlasUrl: this.player.asset(spec.spine.atlas),
          skelUrl: this.player.asset(spec.spine.skel),
          imageUrls: spec.spine.images.map((path) => this.player.asset(path)),
          animation: spec.spine.animation,
          skin: spec.spine.skin,
          prefer: ['C_Wait', 'wait', 'idle', 'stand', 'N_talk'],
          height: spineHeight,
          scale: spec.spine.scale,
          paused: Boolean(doc.defaultView?.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches),
          fit: 'contain',
        })
        let destroyed = false
        let booted = false
        let pendingAnimation = null
        const destroyViewer = () => {
          if (destroyed) return
          destroyed = true
          mounted.destroy?.()
        }
        const viewer = {
          booted: mounted.booted,
          play: (name, loop) => {
            if (destroyed) return false
            if (!booted) {
              pendingAnimation = [name, loop]
              return true
            }
            return mounted.play?.(name, loop) ?? false
          },
          setPaused: (...args) => mounted.setPaused?.(...args),
          destroy: destroyViewer,
        }
        actor.viewer = viewer
        if (viewer.booted && typeof viewer.booted.then === 'function') {
          Promise.resolve(viewer.booted).then(async () => {
            if (!isCurrent()) {
              viewer.destroy()
              if (actor.viewer === viewer) actor.viewer = null
              return
            }
            booted = true
            if (pendingAnimation) mounted.play?.(...pendingAnimation)
          }, async (error) => {
            viewer.destroy()
            if (actor.viewer === viewer) actor.viewer = null
            await addFallback(error)
          }).catch(noteSpine)
        } else {
          booted = true
        }
      } catch (error) {
        await addFallback(error)
      }
    } else if (spec.file) {
      this.addPortraitLayers(actor, spec, sceneData, doc, height)
    }
    await this.face(actor)
    this.place(actor, 0, true)
    return actor
  }

  /**
   * @param {object} actor - 角色。
   * @param {object} spec - 角色规格。
   * @param {object|null} sceneData - 分层立绘数据。
   * @param {Document} doc - 文档。
   * @param {number} height - 整身图设计高度。
   * @returns {void}
   */
  addPortraitLayers(actor, spec, sceneData, doc, height) {
    actor.anchors = sceneData?.anchors ?? {}
    const width = height * 0.9333
    const layered = Array.isArray(sceneData?.layers) && sceneData.layers.length > 0
    const layers = layered ? sceneData.layers.map(scalePortraitLayer) : [{
      file: spec.file,
      x: -width / 2,
      y: -height / 2,
      width,
      height,
      active: true,
      name: 'Body',
    }]
    const baseLayer = layers.find((layer) => /^(?:.*\/)?Body$/u.test(String(layer.name ?? '')))
    for (const layer of layers) {
      const image = element(doc, 'img', 'dotabyss-actor-layer')
      // 阴影只挂在整身图上；图层顺序改了以后不能再用 index 0 判定。
      if (layer === baseLayer) image.classList.add('dotabyss-actor-base')
      image.alt = ''
      image.draggable = false
      if (layer.width && layer.height) {
        Object.assign(image.style, {
          left: px(layer.x),
          top: px(layer.y),
          width: px(layer.width),
          height: px(layer.height),
        })
      } else {
        // 分层数据缺矩形时按整身图居中摆放，宽度随原图比例。
        Object.assign(image.style, {
          left: px(-height / 2),
          top: px(-height / 2),
          height: px(height),
          width: 'auto',
        })
      }
      actor.body.append(image)
      const record = { ...layer, file: layer.file, el: image, loaded: false }
      actor.layers.push(record)
    }
    // 表情层是小图，载入时先备好，切表情不用现等网络；Body 与 BackContent
    // 体积大得多，仍按当前可见图层惰性载入。隐藏的 img 元素照样会发请求。
    for (const faceLayer of actor.layers) {
      if (/\/FaceContent\//u.test(faceLayer.name)) this.ensureLayerLoaded(faceLayer)
    }
    if (actor.maskWidth !== undefined) this.applyMask(actor, actor.maskLeft, actor.maskRight)
  }

  /**
   * 幂等地设置立绘图层资源地址。
   * @param {object} layer - 图层记录。
   * @returns {Promise<boolean>} 解码成功时返回 true。
   */
  ensureLayerLoaded(layer) {
    if (layer.loaded) return Promise.resolve(true)
    if (layer.ready) return layer.ready
    if (!layer.file) return Promise.resolve(false)
    layer.el.src = this.player.asset(layer.file)
    if (typeof layer.el.decode !== 'function') {
      layer.loaded = true
      return Promise.resolve(true)
    }
    layer.ready = Promise.resolve()
      .then(() => layer.el.decode())
      .then(() => {
        layer.loaded = true
        return true
      }, () => false)
      .finally(() => {
        if (!layer.loaded) layer.ready = null
      })
    return layer.ready
  }

  /**
   * 把角色放到舞台坐标；``actor.x/y`` 相对舞台中心，存原始舞台单位
   * 换算到的设计稿单位（换算在 ``charamove`` 处理处完成）。
   * 角色根是 0×0 锚点，图层按预制体矩形相对它摆放，缩放围绕锚点。
   * @param {object} actor - 角色。
   * @param {number} [duration=0] - 动画秒数。
   * @param {boolean} [instant=true] - 是否跳过动画。
   * @returns {Promise<void>}
   */
  place(actor, duration = 0, instant = true) {
    const scaleX = actor.scale * (actor.scaleX ?? 1) * (actor.facing ?? 1)
    const scaleY = actor.scale * (actor.scaleY ?? 1)
    return this.player.animate(actor.el, {
      left: px(DESIGN_WIDTH / 2 + actor.x),
      top: px(DESIGN_HEIGHT / 2 - actor.y),
      transform: `translate(${px(actor.offsetX ?? 0)}, ${px(-(actor.offsetY ?? 0))}) `
        + `rotate(${actor.rotation ?? 0}deg) scale(${scaleX}, ${scaleY})`,
    }, duration, instant)
  }

  /**
   * 按表情与姿势切换图层显隐。
   * @param {object} actor - 角色。
   * @param {{loadWhileHidden?: boolean}} [options] - 演员隐藏时是否先准备资源。
   * @returns {Promise<boolean>} 切换成功时返回 true。
   */
  async face(actor, { loadWhileHidden = false } = {}) {
    const revision = (actor.faceRevision ?? 0) + 1
    actor.faceRevision = revision
    const visible = []
    for (const layer of actor.layers) {
      const faceMatch = /\/FaceContent\/([^/]+)(\/Closed)?$/u.exec(layer.name)
      const poseMatch = /\/Pose(\d+)?\//u.exec(layer.name)
      let show = layer.active
      if (faceMatch) {
        const closedLayer = actor.layers.some((item) => item.name === `${layer.name}/Closed`)
        show = faceMatch[1] === actor.face && (actor.closed ? Boolean(faceMatch[2]) || !closedLayer : !faceMatch[2])
      }
      if (poseMatch && number(poseMatch[1]) !== actor.pose) show = false
      if (show) visible.push(layer)
    }
    // 先解码当前姿势的图层，再原子切显隐；切图时旧图仍留在屏幕上。
    if (!actor.el.hidden || loadWhileHidden) {
      const ready = await Promise.all(visible.map((layer) => this.ensureLayerLoaded(layer)))
      if (ready.some((loaded) => !loaded)) return false
    }
    if (revision !== actor.faceRevision || (actor.id && this.actors.get(actor.id) !== actor)) return false
    const visibleSet = new Set(visible)
    for (const layer of actor.layers) layer.el.hidden = !visibleSet.has(layer)
    return true
  }

  /**
   * 套上 ``charaMask`` 窗口：脚本左右两量分别是锚点左、右的可见范围，
   * ``0`` 表示该侧不裁剪（``0,0`` 与 ``1536,1536`` 都是全开）。全脚本里
   * 两人同台时内侧量是 400–550、外侧量是 1536（或 0=不限），即只裁掉
   * 朝向画面中心、会与对方重叠的那部分。maskTime 的动画暂不做，
   * 直接落到终态。
   *
   * 裁剪逐图层做：角色根与 body 都是 0×0（定位靠锚点、图层各自有矩形），
   * 把 clip-path 挂到 body 上会按 0 尺寸盒把整身裁掉。
   *
   * @param {object} actor - 角色。
   * @param {number} left - 锚点左侧可见范围（原始舞台单位，0=不限）。
   * @param {number} right - 锚点右侧可见范围（原始舞台单位，0=不限）。
   * @returns {void}
   */
  applyMask(actor, left, right) {
    actor.maskLeft = number(left)
    actor.maskRight = number(right)
    actor.maskWidth = Math.max(0, actor.maskLeft + actor.maskRight)
    for (const layer of actor.layers) this.clipLayer(actor, layer.el, layer.x, layer.width)
    if (actor.spineBox) this.clipLayer(actor, actor.spineBox.el, actor.spineBox.x, actor.spineBox.width)
  }

  /**
   * 按当前窗口裁单个图层元素；窗口全开或图层没有矩形时清除裁剪。
   *
   * 脚本的左右两量分别是锚点左、右的可见范围，不是总宽度：``1536,400``
   * 与 ``400,1536`` 在脚本里成对出现，语义不同。参数与图层矩形同在原始
   * 舞台坐标系，先乘 {@link PORTRAIT_UNIT} 再与设计稿图层比较。
   *
   * @param {object} actor - 角色。
   * @param {HTMLElement} el - 图层元素。
   * @param {unknown} x - 图层左边缘（相对锚点，设计单位）。
   * @param {unknown} width - 图层宽度（设计单位）。
   * @returns {void}
   */
  clipLayer(actor, el, x, width) {
    const rawLeft = Math.max(0, Number(actor.maskLeft) || 0)
    const rawRight = Math.max(0, Number(actor.maskRight) || 0)
    const maskLeft = rawLeft === 0 ? Infinity : rawLeft * PORTRAIT_UNIT
    const maskRight = rawRight === 0 ? Infinity : rawRight * PORTRAIT_UNIT
    const leftEdge = Number(x) || 0
    const layerWidth = Number(width) || 0
    const half = DESIGN_WIDTH / 2
    if ((maskLeft >= half && maskRight >= half) || !(layerWidth > 0)) {
      el.style.clipPath = ''
      return
    }
    const left = Math.max(0, -maskLeft - leftEdge)
    const right = Math.max(0, leftEdge + layerWidth - maskRight)
    el.style.clipPath = `inset(0 ${px(right)} 0 ${px(left)})`
  }

  /**
   * 取命令指向的目标元素。
   * @param {string} type - ``CHARA``/``SUBIMAGE``/``EFFECT``/``BACK``。
   * @param {string} [id] - 目标 id。
   * @returns {HTMLElement|undefined} 目标元素。
   */
  target(type, id) {
    if (type === 'CHARA') return this.actors.get(id)?.el
    if (type === 'SUBIMAGE') return this.images.get(id)?.el
    if (type === 'EFFECT') return this.prefabs.get(id)?.el ?? this.images.get(id)?.el
    if (type === 'BACK') return this.player.back
    return this.player.camera
  }

  /**
   * 放一张副图或演出图。
   * @param {string} id - 图像 id。
   * @param {string|undefined} path - 代际相对路径。
   * @param {{hidden?: boolean, effect?: boolean, opacity?: number}} [options] - 初始状态。
   * @returns {Promise<HTMLElement|null>} 图像元素。
   */
  async image(id, path, { hidden = false, effect = false, opacity = 1 } = {}) {
    if (!path) return null
    const epoch = this.resourceEpoch
    const revision = (this.imageRevisions.get(id) ?? 0) + 1
    this.imageRevisions.set(id, revision)
    const previous = this.images.get(id)
    const doc = this.player.stage.ownerDocument
    const image = element(doc, 'img', 'dotabyss-scene-image')
    image.src = this.player.asset(path)
    image.alt = ''
    image.draggable = false
    image.hidden = hidden
    Object.assign(image.style, {
      left: '0',
      top: '0',
      width: '100%',
      height: '100%',
      objectFit: effect ? 'contain' : 'cover',
      opacity: String(Math.max(0, Math.min(1, opacity))),
    })
    if (typeof image.decode === 'function') {
      try {
        await image.decode()
      } catch {
        image.remove()
        return previous?.el ?? null
      }
    }
    if (epoch !== this.resourceEpoch || this.imageRevisions.get(id) !== revision) {
      image.remove()
      return this.images.get(id)?.el ?? null
    }
    ;(effect ? this.effects : this.imagesRoot).append(image)
    this.images.set(id, { el: image, x: 0, y: 0, sx: 1, sy: 1 })
    previous?.el.remove()
    return image
  }

  /** @param {string} path - 背景相对路径。 @returns {Promise<void>} 等待解码后替换背景。 */
  async setBackground(path) {
    const player = this.player
    const previous = player.back
    const token = player.token
    const epoch = this.resourceEpoch
    const revision = ++this.backgroundRevision
    const image = previous.cloneNode(false)
    const source = player.asset(path)
    image.hidden = false
    image.src = source
    if (typeof image.decode === 'function') {
      try {
        await image.decode()
      } catch {
        image.remove()
        return
      }
    }
    if (token !== player.token || epoch !== this.resourceEpoch || revision !== this.backgroundRevision) {
      image.remove()
      return
    }
    if (typeof previous.replaceWith === 'function') {
      previous.replaceWith(image)
      player.back = image
    } else {
      image.remove()
      previous.src = source
      previous.hidden = false
    }
    if (player.seekRebuilding) player.seekBackgroundTouched = true
  }

  /**
   * 载入一段演出特效，在特效层挂一个宿主。
   *
   * 粒子实例按需创建：``prefabloadui`` 只载入不播放，``prefabshowui`` 第一次
   * 显示时才建，避免整章几十个特效同时跑动画。
   *
   * @param {string} slot - 槽位名，如 ``uieffect_0``。
   * @param {string} path - 派生文档路径（相对派生根）。
   * @param {{hidden?: boolean, time?: number}} [options] - 初始显隐与剧本时间。
   * @returns {Promise<void>}
   */
  async prefab(slot, path, { hidden = false, time = 0 } = {}) {
    const player = this.player
    const doc = await player.fetchJson(path, player.sceneBase)
    const data = parseEffect(doc, {
      generation: player.program.generation,
      source: player.program.source,
    })
    this.prefabs.get(slot)?.destroy()
    this.prefabs.delete(slot)
    const host = element(player.stage.ownerDocument, 'div', 'dotabyss-effect-host')
    host.hidden = hidden
    this.effects.append(host)
    const record = {
      el: host,
      data,
      particles: null,
      offset: { x: 0, y: 0, z: 0 },
      scale: { x: 1, y: 1, z: 1 },
      rotation: { x: 0, y: 0, z: 0 },
      start: (at) => {
        // 重复显示同一槽位时不叠实例：旧画布先停，再按新的剧本时间重开。
        record.particles?.destroy()
        host.hidden = false
        record.particles = new StoryParticles(host, data, {
          asset: (file) => player.asset(file),
          clock: () => player.engine.time,
          start: at,
        })
        return record.particles.ready
      },
      stop: () => {
        record.particles?.destroy()
        record.particles = null
        host.hidden = true
      },
      destroy: () => {
        record.stop()
        host.remove()
      },
    }
    this.prefabs.set(slot, record)
    if (!hidden) await record.start(time)
    return record
  }

  /**
   * 震屏。
   * @param {HTMLElement|undefined} target - 目标。
   * @param {number} x - 横向像素。
   * @param {number} y - 纵向像素。
   * @param {number} seconds - 秒数。
   * @param {number} cycles - 次数。
   * @param {boolean} instant - 是否跳过。
   * @returns {Promise<void>}
   */
  async shake(target, x, y, seconds, cycles, instant) {
    if (!target || instant || !target.animate) return
    const frames = []
    for (let index = 0; index < Math.min(80, Math.max(2, cycles * 4)); index += 1) {
      frames.push({ translate: `${index % 2 ? x : -x}px ${index % 3 ? y : -y}px` })
    }
    frames.push({ translate: '0 0' })
    const animation = target.animate(frames, { duration: Math.max(0, seconds) * 1000 })
    this.player.animations.add(animation)
    await animation.finished.catch(() => {})
    this.player.animations.delete(animation)
    animation.cancel()
  }

  /**
   * 角色跳跃：按正弦弧在垂直方向来回偏移，结束回到原位。
   *
   * 官方实现用「起点/终点互换」的线性插值加角度上限做循环；这里用同形状的
   * 正弦近似，高度取脚本第三个参数（负值向下），整段时长为第四个参数，
   * 来回次数为第五个参数。异步命令的延迟由引擎处理，不在这里重复等待。
   *
   * @param {HTMLElement|undefined} target - 角色、副图或特效宿主。
   * @param {number} height - 跳跃高度，正值向上。
   * @param {number} seconds - 整段时长。
   * @param {number} times - 来回次数。
   * @param {boolean} instant - 回看重放时直接跳过。
   * @returns {Promise<void>}
   */
  async hop(target, height, seconds, times, instant) {
    if (!target || instant || !target.animate || !(seconds > 0) || !Number.isFinite(height) || height === 0) return
    const frames = []
    const steps = Math.max(8, Math.round(12 * times))
    for (let index = 0; index <= steps; index += 1) {
      const phase = (index / steps) * times
      frames.push({ translate: `0 ${-height * Math.abs(Math.sin(Math.PI * phase))}px` })
    }
    frames.push({ translate: '0 0' })
    const animation = target.animate(frames, { duration: seconds * 1000 })
    this.player.animations.add(animation)
    await animation.finished.catch(() => {})
    this.player.animations.delete(animation)
    animation.cancel()
  }

  /** @returns {void} 用当前词典重画仍可见的章节标题。 */
  refreshTranslation() {
    if (!this.titleText || this.overlay.hidden) return
    const { raw, style, width, height } = this.titleText
    const translated = this.player.translateStoryTitle?.(raw)
    this.player.paintNativeText(this.overlay, String(translated ?? raw), style, width, height)
  }

  /**
   * 执行一条舞台命令。
   * @param {object} action - 命令。
   * @param {{instant?: boolean, silent?: boolean, time?: number}} [options] - 执行参数。
   * @returns {Promise<boolean>} 这一层处理了返回 true；否则交给播放层。
   */
  async execute(action, { instant = false, silent = false, time = 0 } = {}) {
    const player = this.player
    const a = action.args
    const op = action.op
    if (op === 'crossfadeready' || op === 'transitioncrossfadeready') {
      this.snapshot?.remove()
      this.snapshot = element(player.stage.ownerDocument, 'div', 'dotabyss-scene-snapshot')
      this.snapshot.append(player.back.cloneNode(true), player.camera.cloneNode(true))
      player.stage.append(this.snapshot)
      return true
    }
    if (op === 'crossfade' || op === 'transitioncrossfade') {
      const snapshot = this.snapshot
      if (snapshot) {
        await player.animate(snapshot, { opacity: '0' }, number(a[op === 'crossfade' ? 0 : 1]), instant)
        snapshot.remove()
        if (this.snapshot === snapshot) this.snapshot = null
      }
      return true
    }
    if (['live2dinit', 'initend', 'cleanskip'].includes(op)) return true
    if (op === 'charaload' || op === 'objectload') {
      const actor = await this.actor(a[0])
      const seekReused = Boolean(actor?.seekReused)
      if (seekReused) actor.seekReused = false
      // 通常载入只准备素材，显隐由 `charashow`/`charahide` 决定；`hidden`
      // 字段存在时按它设初值。seek 复用演员且未指定时，恢复新建语义为可见。
      if (actor && action.hidden !== undefined && action.hidden) {
        actor.el.hidden = true
        if (seekReused) actor.el.style.opacity = '0'
        actor.viewer?.setPaused?.(true)
      } else if (actor && (action.hidden !== undefined || seekReused)) {
        if (await this.face(actor, { loadWhileHidden: actor.el.hidden })) {
          actor.el.hidden = false
          if (seekReused) actor.el.style.opacity = '1'
          actor.viewer?.setPaused?.(false)
        } else if (seekReused) {
          actor.el.hidden = true
          actor.el.style.opacity = '0'
          actor.viewer?.setPaused?.(true)
        }
      }
      return true
    }
    if (op === 'dotcharacolor') {
      // 像素舞台的角色染色；参数是槽位、模式与 RGB，沿用 characolor 的
      // 亮度近似，至少把全黑/全白这类明显变化画出来。
      const actor = this.actors.get(a[0])
      if (actor) {
        actor.body.style.filter = `brightness(${Math.max(number(a[2], 255), number(a[3], 255), number(a[4], 255)) / 255})`
      }
      return true
    }
    if (op === 'objectshow' || op === 'objecthide') {
      // 像素舞台的物件显隐；这两个命令不带 ``chara`` 前缀，必须放在
      // ``chara*`` 分支之前，否则会落到未实现计数里。
      const actor = this.actors.get(a[0])
      if (actor) {
        if (op === 'objecthide') {
          actor.el.hidden = true
          actor.el.style.opacity = '0'
          actor.viewer?.setPaused?.(true)
          this.applyMask(actor, 1536, 1536)
        } else if (await this.face(actor, { loadWhileHidden: actor.el.hidden })) {
          actor.el.hidden = false
          actor.el.style.opacity = '1'
          actor.viewer?.setPaused?.(false)
        }
      }
      return true
    }
    if ((op.startsWith('chara') || op === 'objectemo') && !['charafocuson', 'charafocusonall'].includes(op)) {
      const actor = this.actors.get(a[0])
      if (!actor) return true
      if (op === 'charamove') {
        const field = String(a[2]).toLowerCase() === 'x' ? 'x' : 'y'
        // 模式语义：Set 与以 Target 结尾的是绝对目标，其余（EaseOut、Linear、
        // EaseIn 等）给的是相对位移量。全脚本统计里带 Target 的值域与 Set
        // 同级（±400 一类），不带 Target 的多为 ±100 以内的步进。
        // 值域与图层、遮罩同属 3072 原始舞台坐标，先按 PORTRAIT_UNIT
        // 换算到设计稿，绝对目标与相对步进都换算，避免与已换算的
        // 立绘图层、遮罩窗口错位。
        const mode = String(a[1] ?? '')
        const absolute = /^Set$/iu.test(mode) || /Target$/iu.test(mode)
        const value = number(a[3]) * PORTRAIT_UNIT
        actor[field] = absolute ? value : actor[field] + value
        await this.place(actor, number(a[4]), instant)
      } else if (op === 'charascale') {
        actor.scale = number(a[1], 1)
        await this.place(actor, number(a[2]), instant)
      } else if (op === 'charaface') {
        if (/^Face/u.test(a[1])) actor.face = a[1].slice(4)
        else if (/^Eye/u.test(a[1])) actor.closed = /Clos|Shut/iu.test(a[1])
        await this.face(actor)
      } else if (op === 'charapose') {
        actor.pose = Math.max(0, number(a[1]) - 1)
        await this.face(actor)
      } else if (op === 'charaitem') {
        for (const layer of actor.layers.filter((item) => /Item/u.test(item.name))) {
          layer.el.style.translate = `${px(number(a[1]))} ${px(-number(a[2]))}`
          layer.el.style.scale = String(number(a[3], 1))
        }
      } else if (['charashow', 'charashowalpha', 'charahide'].includes(op)) {
        if (op !== 'charahide') {
          actor.viewer?.setPaused?.(false)
          const wasHidden = actor.el.hidden
          if (!await this.face(actor, { loadWhileHidden: wasHidden }) && wasHidden) {
            actor.viewer?.setPaused?.(true)
            return true
          }
        }
        actor.el.hidden = false
        player.camera.hidden = false
        const opacity = op === 'charahide' ? 0 : op === 'charashowalpha' ? number(a[1], 1) : 1
        await player.animate(actor.el, { opacity: String(opacity) }, number(a[op === 'charashowalpha' ? 2 : 1]), instant)
        actor.el.hidden = opacity === 0
        actor.viewer?.setPaused?.(actor.el.hidden)
        // 隐藏等于离场：再次登台时遮罩复位全开。脚本在需要裁剪时会在
        // 登台后或登台前显式发 charaMask，不依赖跨隐藏周期的旧窗口。
        if (op === 'charahide') this.applyMask(actor, 1536, 1536)
      } else if (op === 'charafocusonall') {
        for (const item of this.actors.values()) item.body.style.filter = ''
      } else if (op === 'characolor') {
        actor.body.style.filter = `brightness(${Math.max(number(a[2], 255), number(a[3], 255), number(a[4], 255)) / 255})`
      } else if (op === 'charamask') {
        this.applyMask(actor, number(a[1]), number(a[2]))
      } else if (op === 'charareaction') {
        await this.shake(actor.body, 0, a[1] === 'Nod' ? 8 : a[1] === 'Hop' ? 20 : 40, number(a[2], 0.5), 1, instant)
      } else if (op === 'charaemo' || op === 'objectemo') {
        if (action.resource) {
          const key = `emotion:${a[0]}`
          this.imageRevisions.set(key, (this.imageRevisions.get(key) ?? 0) + 1)
          this.images.get(key)?.el.remove()
          const doc = player.stage.ownerDocument
          const host = element(doc, 'div', 'dotabyss-emotion')
          const image = element(doc, 'img', 'dotabyss-scene-image')
          image.src = player.asset(action.resource)
          image.alt = ''
          const anchor = actor.anchors.emotion ?? EMOTION_ANCHOR
          Object.assign(host.style, {
            position: 'absolute',
            left: px(anchor.x),
            top: px(anchor.y),
            width: '0',
            height: '0',
            transform: `scale(${anchor.scale[0]},${anchor.scale[1]})`,
            transformOrigin: '0 0',
          })
          Object.assign(image.style, {
            left: px(EMOTION_ORIGIN[0]),
            top: px(EMOTION_ORIGIN[1]),
            width: px(150),
            height: px(150),
          })
          host.append(image)
          actor.body.append(host)
          this.images.set(key, { el: host })
        }
      }
      return true
    }
    if (op === 'charafocuson' || op === 'charafocusonall') {
      for (const [id, actor] of this.actors) {
        actor.body.style.filter = op === 'charafocusonall' || id === a[0] ? '' : 'brightness(.6)'
      }
      return true
    }
    if (op === 'charafocusout') {
      const actor = this.actors.get(a[0])
      if (actor) actor.body.style.filter = ''
      return true
    }
    if (op === 'objectdelete') {
      this.removeActor(a[0])
      const prefab = this.prefabs.get(a[0])
      if (prefab) {
        prefab.destroy()
        this.prefabs.delete(a[0])
      }
      return true
    }
    if (op === 'objectdirect') {
      const actor = this.actors.get(a[0])
      if (actor) {
        const direction = String(a[1]).toUpperCase()
        // LEFT/RIGHT 是朝向，不是坐标；翻转围绕角色锚点（脚底中心）进行。
        if (direction === 'LEFT' || direction === 'RIGHT') {
          actor.facing = direction === 'LEFT' ? -1 : 1
          await this.place(actor, 0, true)
        }
      }
      return true
    }
    if (op === 'objectmotion' || op === 'objectskilltrigger'
      || op === 'dotobjectskilltrigger') {
      const actor = this.actors.get(a[0])
      const animation = String(a[1] ?? '')
      if (actor?.viewer && animation) actor.viewer.play(animation, !animation.startsWith('N_'))
      return true
    }
    if (op === 'objectshadow') {
      const actor = this.actors.get(a[0])
      if (actor) {
        actor.el.style.filter = enabled(a[1])
          ? `drop-shadow(0 ${px(12)} ${px(20)} rgba(0, 0, 0, .55))`
          : ''
      }
      return true
    }
    if (op === 'objectrotate' || op === 'dotobjectrotate') {
      const actor = this.actors.get(a[0])
      if (actor) {
        actor.rotation = number(a[2])
        await this.place(actor, number(a[1]), instant)
      }
      return true
    }
    if (op === 'dotscale') {
      const actor = this.actors.get(a[0])
      if (actor) {
        actor.scaleX = number(a[2], 1)
        actor.scaleY = number(a[3], 1)
        await this.place(actor, number(a[1]), instant)
      }
      return true
    }
    if (op === 'dotarcmove') {
      const actor = this.actors.get(a[0])
      if (actor) {
        // 弧线用直线位移近似；播放层没有 3D 舞台的抛物线轨迹。
        actor.offsetX = number(a[3]) * DOT_UNIT
        actor.offsetY = number(a[4]) * DOT_UNIT
        await this.place(actor, number(a[1]), instant)
      }
      return true
    }
    if (op === 'setval') {
      const [slot, field] = String(a[0] ?? '').split('.')
      const actor = this.actors.get(slot)
      if (actor && field) {
        if (field === 'x') actor.offsetX = number(a[1]) * DOT_UNIT
        else if (field === 'y') actor.offsetY = number(a[1]) * DOT_UNIT
        // z 是 3D 深度，2D 舞台没有对应轴。
        await this.place(actor, 0, true)
      }
      return true
    }
    if (op === 'dotshake') {
      const actor = this.actors.get(a[0])
      if (actor) {
        await this.shake(
          actor.body,
          number(a[1]) * DOT_UNIT,
          number(a[2]) * DOT_UNIT,
          number(a[3], 0.5),
          number(a[4], 1),
          instant,
        )
      }
      return true
    }
    if (op === 'dotshakeall') {
      await this.shake(
        player.camera,
        number(a[0]) * DOT_UNIT,
        number(a[1]) * DOT_UNIT,
        number(a[4], 0.5),
        number(a[3], 1),
        instant,
      )
      return true
    }
    if (op === 'dotjump') {
      const actor = this.actors.get(a[0])
      if (actor) {
        await this.shake(actor.body, 0, number(a[1]) * DOT_UNIT, number(a[2], 0.3), 2, instant)
      }
      return true
    }
    if (op === 'emodelete') {
      this.images.get(`emotion:${a[0]}`)?.el.remove()
      this.images.delete(`emotion:${a[0]}`)
      return true
    }
    if (op === 'silhouette') {
      const actor = this.actors.get(a[0])
      if (actor) actor.body.style.filter = enabled(a[1]) ? 'brightness(0)' : ''
      return true
    }
    if (op === 'changematerial') {
      const actor = this.actors.get(a[1])
      if (actor) actor.body.style.filter = a[0] === 'NORMAL' ? '' : `blur(${px(number(a[2]) * 100)})`
      return true
    }
    if (op === 'priority') {
      const target = this.target(a[1], a[0])
      if (target) target.style.zIndex = String(number(a[2]) + 1)
      return true
    }
    if (op === 'dotbgshow') {
      // 3D 舞台未接入时没有可画的层；先记录可见层，避免把它算成未实现。
      if (a[0]) this.dotLayers.add(a[0])
      return true
    }
    if (op === 'dotbgdelete') {
      this.dotLayers.delete(a[0])
      return true
    }
    if (op === 'dotbgblur') {
      const amount = Math.max(0, number(a[0]))
      const filter = amount > 0 ? `blur(${amount * 16}px)` : 'none'
      await player.animate(player.back, { filter }, number(a[1]), instant)
      this.imagesRoot.style.filter = filter
      return true
    }
    if (op === 'dotbgcolor') {
      const filter = `brightness(${Math.max(number(a[0], 255), number(a[1], 255), number(a[2], 255)) / 255})`
      player.back.style.filter = filter
      this.imagesRoot.style.filter = filter
      return true
    }
    if (op === 'balloonload') {
      // 气泡 UI（CharaBalloon）没有导出，也没有可复用的原版版面；
      // 明确降级为「气泡不显示」，对白仍走原生窗口或页面文本框。
      return true
    }
    if (op === 'l2dlipsyncmode' || op === 'sectionbreak') {
      // 口型同步模式与章节分隔标记都不改变 2D 舞台；显式放行，不记未实现。
      return true
    }
    if (op === 'bg') {
      if (!action.resource) return true
      await this.setBackground(action.resource)
      return true
    }
    if (op === 'subimage') {
      await this.image(a[1], action.resource, { opacity: number(a[2], 1) })
      player.camera.hidden = false
      return true
    }
    if (op === 'subimagefade') {
      const image = this.images.get(a[0])?.el
      if (image) {
        image.style.opacity = String(number(a[1]))
        await player.animate(image, { opacity: String(number(a[2])) }, number(a[3]), instant)
      }
      return true
    }
    if (op === 'subimagedelete') {
      this.imageRevisions.set(a[0], (this.imageRevisions.get(a[0]) ?? 0) + 1)
      const image = this.images.get(a[0])
      image?.el.remove()
      this.images.delete(a[0])
      return true
    }
    if (op === 'prefabdeleteui') {
      const prefab = this.prefabs.get(a[0])
      if (prefab) {
        prefab.destroy()
        this.prefabs.delete(a[0])
      }
      this.imageRevisions.set(a[0], (this.imageRevisions.get(a[0]) ?? 0) + 1)
      const image = this.images.get(a[0])
      image?.el.remove()
      this.images.delete(a[0])
      return true
    }
    if (op === 'prefabdeleteall') {
      for (const prefab of this.prefabs.values()) prefab.destroy()
      this.prefabs.clear()
      return true
    }
    if (op === 'prefabloadui' || op === 'prefabshowall') {
      if (action.effect) {
        await this.prefab(a[0], action.effect, {
          hidden: op === 'prefabloadui',
          time,
        })
      }
      return true
    }
    if (op === 'prefabshowui') {
      const prefab = this.prefabs.get(a[0])
      if (!prefab) return true
      // 第二个参数是 ON/OFF，不是资源路径；缺省按显示处理。
      const visible = !/^(off|false|0)$/iu.test(String(a[1] ?? '').trim())
      // 参考实现是惰性启动：载入时不跑粒子，第一次显示才建播放实例。
      if (visible) {
        if (!prefab.particles) await prefab.start(time)
        else prefab.el.hidden = false
      } else {
        // 关掉时连粒子循环一起停，别让看不见的画布继续排帧。
        prefab.stop()
      }
      return true
    }
    if (op === 'prefabhideall') {
      for (const prefab of this.prefabs.values()) prefab.stop()
      return true
    }
    if (op === 'dotprefabload') {
      // 像素剧情的战斗特效：位置相对角色给，单位是舞台单位。效果文档由
      // VariantEffect 导出，找不到时编译期已记进 missing，这里不再画替身。
      if (action.effect) {
        const record = await this.prefab(a[0], action.effect, { hidden: true, time })
        const actor = this.actors.get(a[5])
        record.offset = {
          x: (actor?.x ?? 0) + number(a[2]) * DOT_UNIT,
          y: (actor?.y ?? 0) + number(a[3]) * DOT_UNIT,
          z: 0,
        }
        record.el.style.transform = prefabTransform(record)
      }
      return true
    }
    if (op === 'dotprefabshow') {
      const prefab = this.prefabs.get(a[0])
      if (!prefab) return true
      prefab.el.hidden = false
      if (!prefab.particles) await prefab.start(time)
      return true
    }
    if (op === 'dotprefabdelete') {
      const prefab = this.prefabs.get(a[0])
      if (prefab) {
        prefab.destroy()
        this.prefabs.delete(a[0])
      }
      return true
    }
    if (op === 'dotprefabmove' || op === 'dotprefabarcmove') {
      const prefab = this.prefabs.get(a[0])
      if (prefab) {
        prefab.offset = {
          x: number(a[2]) * DOT_UNIT,
          y: number(a[3]) * DOT_UNIT,
          z: number(a[4]),
        }
        await player.animate(prefab.el, { transform: prefabTransform(prefab) }, number(a[1]), instant)
      }
      return true
    }
    if (op === 'dotprefabscale') {
      const prefab = this.prefabs.get(a[0])
      if (prefab) {
        prefab.scale = { x: number(a[2], 1), y: number(a[3], 1), z: number(a[4], 1) }
        await player.animate(prefab.el, { transform: prefabTransform(prefab) }, number(a[1]), instant)
      }
      return true
    }
    if (op === 'dotprefabrotate') {
      const prefab = this.prefabs.get(a[0])
      if (prefab) {
        prefab.rotation = { x: number(a[2]), y: number(a[3]), z: number(a[4]) }
        await player.animate(prefab.el, { transform: prefabTransform(prefab) }, number(a[1]), instant)
      }
      return true
    }
    if (op === 'dotprefabmovethrow') {
      // 投掷轨迹带起点/终点与命中开关，参数比普通 move 多两层；缺少可靠的
      // 2D 落点映射，这里只保留宿主，不画错误的飞行轨迹。
      return true
    }
    if (op === 'item') return false
    if (op === 'move' || op === 'scale') {
      const target = this.target(a[0], a[1])
      if (target) {
        const x = number(a[3], op === 'scale' ? 1 : 0)
        const y = number(a[4], op === 'scale' ? x : 0)
        await player.animate(
          target,
          op === 'move'
            ? { translate: `${px(x)} ${px(-y)}` }
            : { scale: `${x > 10 ? x / 100 : x} ${y > 10 ? y / 100 : y}` },
          number(a[2]),
          instant,
        )
      }
      return true
    }
    if ([
      'cameramove', 'camerazoom', 'dotcamerazoom', 'dotcameramove',
      'dotcameralensmove', 'dotcamerainit', 'dotcameratargetobject', 'dotcameratargetoff',
    ].includes(op)) {
      let duration = 0
      if (op === 'cameramove') {
        // cameramove,<模式>,<轴>,<值>,<时长>：与 charamove 同一套模式名，
        // Set 与 Target 结尾是绝对目标，其余（Add/Linear/EaseIn/EaseOut）是相对量。
        const axis = String(a[1]).toUpperCase() === 'Y' ? 'y' : 'x'
        const mode = String(a[0] ?? '')
        const absolute = /^Set$/iu.test(mode) || /Target$/iu.test(mode)
        const value = number(a[2])
        this.cameraState[axis] = absolute ? value : this.cameraState[axis] + value
        duration = number(a[3])
      } else if (op === 'camerazoom' || op === 'dotcamerazoom') {
        this.cameraState.scale = number(a[0], 1)
        duration = number(a[1])
      } else if (op === 'dotcameramove') {
        const axis = String(a[4]).toUpperCase()
        if (axis !== 'ONLYY') this.cameraState.x = number(a[0])
        if (axis !== 'ONLYX') this.cameraState.y = number(a[1])
        duration = number(a[3])
      } else if (op === 'dotcameralensmove') {
        // lensShift 以视口高为单位；cameraTransform 负责换算成设计稿像素。
        this.cameraState.lens = number(a[0])
        duration = number(a[2])
      } else if (op === 'dotcamerainit') {
        this.cameraState = { x: number(a[0]), y: number(a[1]), scale: number(a[2], 1), lens: 0 }
      } else if (op === 'dotcameratargetobject') {
        const actor = this.actors.get(a[0])
        if (actor) {
          this.cameraState.x = actor.x
          this.cameraState.y = actor.y
        }
        duration = number(a[4])
      }
      await player.animate(player.camera, {
        transform: cameraTransform(this.cameraState),
      }, duration, instant)
      return true
    }
    if (op === 'blur') {
      const target = this.target(a[1])
      await player.animate(target, { filter: enabled(a[0]) ? 'blur(8px)' : 'none' }, number(a[2]), instant)
      return true
    }
    if (op === 'jump') {
      // 官方 NovelCmdJumpLogic 把参数交给 NovelModelChara.Jump：目标类型、目标、
      // 跳跃高度（可为负）、整段时长、来回次数，其余是 on/off 与延迟。它不是
      // 震屏，早先按零位移 shake 处理等于什么都不演。异步延迟已由引擎排程。
      await this.hop(
        this.target(a[0], a[1]),
        number(a[2]),
        number(a[3], 0.25),
        Math.max(1, Math.round(number(a[4], 1))),
        instant,
      )
      return true
    }
    if (op === 'shakeall') {
      // shakeall,<x>,<y>,<次数>,<时长>,...：与 shake 不同，第 4 个参数是次数，
      // 第 5 个才是时长。旧实现按 shake 的列位读成 20 秒震屏，脚本会卡住。
      const unit = (player.stage.getBoundingClientRect().width / DESIGN_WIDTH) || 0.5
      await this.shake(
        player.camera,
        number(a[0]) * unit,
        number(a[1]) * unit,
        number(a[4], 1),
        number(a[3], 1),
        instant,
      )
      return true
    }
    if (op === 'shake') {
      const target = this.target(a[0], a[1])
      const unit = (player.stage.getBoundingClientRect().width / DESIGN_WIDTH) || 0.5
      await this.shake(
        target,
        number(a[2]) * unit,
        number(a[3]) * unit,
        number(a[4], 0.5),
        number(a[5], 1),
        instant,
      )
      return true
    }
    if (op === 'shakeallstop') {
      for (const animation of player.animations) animation.cancel()
      return true
    }
    if (op === 'bgcolor') {
      player.back.style.filter = `brightness(${Math.max(number(a[0], 255), number(a[1], 255), number(a[2], 255)) / 255})`
      return true
    }
    if (op === 'popupbgfade') {
      this.overlay.style.background = `rgb(${a.slice(1, 4).map((value) => number(value)).join(',')})`
      await player.animate(this.overlay, { opacity: String(number(a[4]) / 255) }, number(a[0]), instant)
      return true
    }
    if (op === 'linework') {
      this.root.style.filter = enabled(a[0]) ? 'contrast(1.1)' : ''
      return true
    }
    if (op === 'title') {
      // 章节标题用原版标题框：3600×234 的设计稿矩形居中，字号与描边取自
      // 场景里的 TMP 文本节点，文字用同一套字体遮罩画，而不是系统字。
      const title = player.window?.doc?.title
      const [width, height] = title?.size ?? [3600, 234]
      const style = title?.text ?? { size: 52, outline: 0.2, horizontal: 2, vertical: 512 }
      const raw = String(a[0] ?? '')
      this.titleText = { raw, style, width, height }
      this.overlay.replaceChildren()
      this.overlay.style.inset = `${px((DESIGN_HEIGHT - height) / 2)} ${px((DESIGN_WIDTH - width) / 2)}`
      const translated = player.translateStoryTitle?.(raw)
      player.paintNativeText(this.overlay, String(translated ?? raw), style, width, height)
      this.overlay.hidden = false
      return true
    }
    if (op === 'messagetextwindow') {
      this.overlay.hidden = !enabled(a[0])
      return true
    }
    if (op === 'cleanall' && a[0] === 'EFFECT') {
      this.effects.replaceChildren()
      for (const [key, value] of this.images) {
        if (!value.el.isConnected) this.images.delete(key)
      }
      return true
    }
    if (op === 'bgmplay' || op === 'bgmstop' || op === 'bgvplay' || op === 'bgvstop' ||
        op === 'seplay' || op === 'seplayingame' || op === 'sestop' || op === 'fade' ||
        op === 'colorfade' || op === 'transitionfade' || op === 'screeneffect' ||
        op === 'window' || op === 'uivisible' || op === 'adultui' || op === 'segment' ||
        op === 'l2dshow' || op === 'l2dhide' || op === 'l2dmotion' || op === 'dotbgload' ||
        op === 'dotmessage' || op === 'dotmove') {
      return false
    }
    return false
  }

  /** @returns {void} 移除舞台层。 */
  destroy() {
    this.reset()
    this.root.remove()
    this.imagesRoot.remove()
    this.effects.remove()
    this.overlay.remove()
    this.loaded.clear()
  }
}
