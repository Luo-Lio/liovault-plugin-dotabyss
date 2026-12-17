/**
 * DOTABYSS 角色鉴赏：分层立绘、语音试听与剧情列表。
 *
 * 页面只提供角色目录与读取函数，这一层负责三件事：
 *
 * - 按场景矩形把图层摆进 3:4 舞台，并按表情与姿势切换显隐；
 * - 滚轮、双指与拖动改变缩放和平移，按钮与百分比读数同步；
 * - 角色语音共用一个 `<audio>`，切标签暂停、切角色与离开页面停止。
 *
 * 表情提取、图层显隐、缩放边界这些纯函数单独导出，Node 测试不碰 DOM。
 *
 * @module viewer/app/games/dotabyss/character-gallery
 */

import { registerPausable } from '../../core/media-session.js'

/** 表情层路径：`.../FaceContent/<Name>`，闭眼版本多一段 `/Closed`。 */
const FACE_LAYER = /\/FaceContent\/([^/]+)(\/Closed)?$/u
/** 姿势层路径：`.../Pose/` 或 `.../Pose1/`。 */
const POSE_LAYER = /\/Pose(\d+)?\//u
/** 鉴赏页只展示默认姿势。 */
const POSE = 0
/** 没有选中表情时只显示身体层。 */
export const DEFAULT_FACE = ''
/** 缩放范围与滚轮灵敏度。 */
export const MIN_ZOOM = 1
export const MAX_ZOOM = 4
const ZOOM_STEP = 1.25
const WHEEL_RATE = 0.0015

/** 表情名的中文显示；未登记的名字原样显示。 */
export const FACE_LABELS = Object.freeze({
  Normal: '平静',
  Happy: '高兴',
  Sad: '难过',
  Anger: '生气',
  Angry: '生气',
  Surprise: '惊讶',
  Smile: '微笑',
  Blush: '脸红',
  Cry: '哭',
  Serious: '认真',
  Pain: '痛苦',
  Sleep: '睡眠',
  Wink: '眨眼',
})

/** 立绘变体的固定名称。 */
export const VARIANT_LABELS = Object.freeze({ G: '常态 G', X: 'X 版' })

/** 右侧标签的固定顺序。 */
const TABS = Object.freeze([
  { key: 'art', label: '立绘', unit: '张' },
  { key: 'voice', label: '语音', unit: '条' },
  { key: 'story', label: '剧情', unit: '段' },
])

/** 同一页可能有多个画廊实例，用序号拼出唯一的 tab / panel id。 */
let gallerySeq = 0

/** @param {number} value - 序号。 @returns {string} 两位编号。 */
function pad2(value) {
  return String(value).padStart(2, '0')
}

/**
 * 播放键图标；用命名空间建节点，页面不写 `innerHTML`。
 * @returns {SVGSVGElement} 图标。
 */
function playIcon() {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('viewBox', '0 0 20 20')
  svg.setAttribute('fill', 'currentColor')
  svg.setAttribute('aria-hidden', 'true')
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path')
  path.setAttribute('d', 'M7.4 4.6 15.2 10l-7.8 5.4Z')
  svg.append(path)
  return svg
}

/**
 * 表情层的中文名。
 * @param {string} name - `FaceContent` 下的层名。
 * @returns {string} 展示名；未登记时原样返回。
 */
export function faceLabel(name) {
  const key = String(name ?? '')
  if (Object.hasOwn(FACE_LABELS, key)) return FACE_LABELS[key]
  const unique = /^Unique(\d+)$/u.exec(key)
  if (unique) return '特殊 ' + Number(unique[1])
  return key
}

/**
 * 从图层路径取表情名。
 * @param {string} layerName - 预制体层路径。
 * @returns {string|null} 表情名；不是表情层时为 null。
 */
export function faceLayerName(layerName) {
  const match = FACE_LAYER.exec(String(layerName ?? ''))
  return match ? match[1] : null
}

/**
 * 场景里的表情清单，按图层顺序去重。
 * @param {object|null} scene - `parsePortraitScene` 的结果。
 * @returns {string[]} 表情名；没有表情层时为空数组。
 */
export function faceOptions(scene) {
  const layers = Array.isArray(scene?.layers) ? scene.layers : []
  const names = []
  const seen = new Set()
  for (const layer of layers) {
    const name = faceLayerName(layer?.name)
    if (!name || seen.has(name)) continue
    seen.add(name)
    names.push(name)
  }
  return names
}

/**
 * 场景初始表情：第一条激活的表情层；没有激活项时返回默认。
 * @param {object|null} scene - `parsePortraitScene` 的结果。
 * @returns {string} 表情名或 {@link DEFAULT_FACE}。
 */
export function initialFace(scene) {
  const layers = Array.isArray(scene?.layers) ? scene.layers : []
  for (const layer of layers) {
    const match = FACE_LAYER.exec(String(layer?.name ?? ''))
    if (match && !match[2] && layer.active) return match[1]
  }
  return DEFAULT_FACE
}

/**
 * 图层是否显示；规则与 `scene.js` 的 `face()` 一致，姿势固定为 0。
 * @param {object} layer - 场景图层。
 * @param {{face?: string, pose?: number}} [options] - 当前表情与姿势。
 * @returns {boolean} 应显示时为 true。
 */
export function layerVisible(layer, { face = DEFAULT_FACE, pose = POSE } = {}) {
  const name = String(layer?.name ?? '')
  const faceMatch = FACE_LAYER.exec(name)
  const poseMatch = POSE_LAYER.exec(name)
  let show = Boolean(layer?.active)
  if (faceMatch) show = faceMatch[1] === face && !faceMatch[2]
  if (poseMatch && Number(poseMatch[1] ?? 0) !== pose) show = false
  return show
}

/**
 * 等比缩放到盒子里的倍率。
 * @param {number} width - 内容宽。
 * @param {number} height - 内容高。
 * @param {number} boxWidth - 盒子宽。
 * @param {number} boxHeight - 盒子高。
 * @returns {number} 倍率；任一尺寸无效时为 0。
 */
export function fitScale(width, height, boxWidth, boxHeight) {
  const values = [width, height, boxWidth, boxHeight].map(Number)
  if (!values.every((value) => Number.isFinite(value) && value > 0)) return 0
  return Math.min(values[2] / values[0], values[3] / values[1])
}

/**
 * 计算图层在场景画布坐标中的并集包围盒。
 * @param {object[]} layers - 场景图层。
 * @param {number} sceneWidth - 场景宽度。
 * @param {number} sceneHeight - 场景高度。
 * @returns {{x: number, y: number, width: number, height: number}|null} 内容边界；没有有效图层时为 null。
 */
export function contentBounds(layers, sceneWidth, sceneHeight) {
  const widthOffset = Number(sceneWidth) / 2
  const heightOffset = Number(sceneHeight) / 2
  if (!Array.isArray(layers)
    || !Number.isFinite(widthOffset)
    || !Number.isFinite(heightOffset)
    || widthOffset <= 0
    || heightOffset <= 0) return null
  let bounds = null
  for (const layer of layers) {
    const x = Number(layer?.x)
    const y = Number(layer?.y)
    const width = Number(layer?.width)
    const height = Number(layer?.height)
    if (![x, y, width, height].every(Number.isFinite) || width <= 0 || height <= 0) continue
    const left = x + widthOffset
    const top = y + heightOffset
    const right = left + width
    const bottom = top + height
    if (![left, top, right, bottom].every(Number.isFinite)) continue
    if (!bounds) {
      bounds = { x: left, y: top, width, height }
      continue
    }
    const nextRight = Math.max(bounds.x + bounds.width, right)
    const nextBottom = Math.max(bounds.y + bounds.height, bottom)
    bounds.x = Math.min(bounds.x, left)
    bounds.y = Math.min(bounds.y, top)
    bounds.width = nextRight - bounds.x
    bounds.height = nextBottom - bounds.y
  }
  return bounds
}

/**
 * 计算内容包围盒在舞台中的缩放与平移位置。
 * @param {{x: number, y: number, width: number, height: number}|null} bounds - 内容边界。
 * @param {number} boxWidth - 舞台宽度。
 * @param {number} boxHeight - 舞台高度。
 * @param {number} zoom - fit 之后的缩放倍率。
 * @param {number} panX - 目标水平平移。
 * @param {number} panY - 目标垂直平移。
 * @returns {{scale: number, left: number, top: number, panX: number, panY: number}} 安全布局结果。
 */
export function artPlacement(bounds, boxWidth, boxHeight, zoom, panX, panY) {
  const empty = { scale: 0, left: 0, top: 0, panX: 0, panY: 0 }
  const x = Number(bounds?.x)
  const y = Number(bounds?.y)
  const width = Number(bounds?.width)
  const height = Number(bounds?.height)
  if (![x, y, width, height].every(Number.isFinite) || width <= 0 || height <= 0) return empty
  const fit = fitScale(width, height, boxWidth, boxHeight)
  if (!fit) return empty
  const scale = fit * clampZoom(zoom)
  const contentWidth = width * scale
  const contentHeight = height * scale
  const safePanX = clampPan(panX, contentWidth, Number(boxWidth))
  const safePanY = clampPan(panY, contentHeight, Number(boxHeight))
  const left = (Number(boxWidth) - contentWidth) / 2 - x * scale + safePanX
  const top = (Number(boxHeight) - contentHeight) / 2 - y * scale + safePanY
  if (![scale, left, top, safePanX, safePanY].every(Number.isFinite)) return empty
  return { scale, left, top, panX: safePanX, panY: safePanY }
}

/**
 * 把缩放倍率限制在 1–4 倍。
 * @param {number} value - 目标倍率。
 * @returns {number} 有效倍率。
 */
export function clampZoom(value) {
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) return MIN_ZOOM
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, parsed))
}

/**
 * 把平移量限制在内容不露出空白底的范围内。
 * @param {number} value - 平移量。
 * @param {number} contentSize - 缩放后的内容尺寸。
 * @param {number} boxSize - 舞台尺寸。
 * @returns {number} 合法平移量；内容比舞台小时为 0。
 */
export function clampPan(value, contentSize, boxSize) {
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) return 0
  const span = (Number(contentSize) - Number(boxSize)) / 2
  if (!Number.isFinite(span) || span <= 0) return 0
  return Math.min(span, Math.max(-span, parsed))
}

/**
 * 以光标为锚点缩放后的平移量。
 *
 * 锚点是相对舞台中心的坐标：缩放前后锚点下的画面位置保持不变。
 *
 * @param {number} zoom - 当前倍率。
 * @param {{x: number, y: number}} pan - 当前平移。
 * @param {{x: number, y: number}} anchor - 相对舞台中心的锚点。
 * @param {number} nextZoom - 目标倍率。
 * @returns {{x: number, y: number}} 目标平移。
 */
export function panForZoom(zoom, pan, anchor, nextZoom) {
  const from = clampZoom(zoom)
  const to = clampZoom(nextZoom)
  const ratio = to / from
  const x = Number(pan?.x) || 0
  const y = Number(pan?.y) || 0
  return {
    x: x + ((Number(anchor?.x) || 0) - x) * (1 - ratio),
    y: y + ((Number(anchor?.y) || 0) - y) * (1 - ratio),
  }
}

/**
 * 衣装按 order 排序；order 相同再按 skin_id。
 * @param {object[]} skins - 目录里的衣装列表。
 * @returns {object[]} 新数组，不改原列表。
 */
export function sortedSkins(skins) {
  if (!Array.isArray(skins)) return []
  return [...skins].sort((left, right) =>
    (Number(left?.order) || 0) - (Number(right?.order) || 0)
    || (Number(left?.skin_id) || 0) - (Number(right?.skin_id) || 0))
}

/**
 * 把「皮肤 × 立绘版本」展平成一张张立绘。
 *
 * DOTABYSS 里皮肤不是另一个单位，只是同一角色的额外立绘；每套皮肤可能带 G / X
 * 两个版本，展平后每一项都是可以在舞台上预览的一张图。变体顺序固定 G 在前。
 *
 * 复杂度：时间 O(skins)，空间 O(skins)。
 *
 * @param {object[]} skins - `roster[].skins`。
 * @returns {{skin: object, variant: string, label: string, artId: string, entry: object}[]} 立绘条目；没有可用版本时为空数组。
 * @example
 * portraitEntries([{ label: '基本', art_id: '1', variants: { G: { art_id: '1G' } } }])
 * // => [{ skin, variant: 'G', label: '基本 · 常态 G', artId: '1G', entry }]
 */
export function portraitEntries(skins) {
  const entries = []
  for (const skin of sortedSkins(skins)) {
    const variants = skin?.variants ?? {}
    for (const key of ['G', 'X']) {
      const entry = variants[key]
      if (!entry) continue
      const name = skin?.label || '立绘'
      const label = Object.keys(variants).length > 1 ? `${name} · ${VARIANT_LABELS[key]}` : name
      entries.push({
        skin,
        variant: key,
        label,
        artId: String(entry.art_id || skin?.art_id || ''),
        entry,
      })
    }
  }
  return entries
}

/**
 * 把媒体错误码翻成可读文本。
 * @param {object|null} error - `<audio>` 的 `MediaError`。
 * @returns {string} 状态文本。
 */
export function mediaErrorText(error) {
  const code = Number(error?.code)
  if (code === 1) return '播放被中止'
  if (code === 2) return '网络读取失败'
  if (code === 3) return '音频解码失败'
  if (code === 4) return '浏览器不支持这个音频格式'
  return '未知音频错误'
}

/** @param {unknown} error - 抛出的异常。 @returns {string} 可展示的文本。 */
function message(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 建一个元素。
 * @param {string} tag - 标签名。
 * @param {string} [className] - 类名。
 * @param {string} [text] - 文本。
 * @returns {HTMLElement} 新元素。
 */
function node(tag, className, text) {
  const item = document.createElement(tag)
  if (className) item.className = className
  if (text !== undefined && text !== null) item.textContent = String(text)
  return item
}

/**
 * 建一个按钮。
 * @param {string} className - 类名。
 * @param {string} [text] - 文本。
 * @returns {HTMLButtonElement} 新按钮。
 */
function button(className, text) {
  const item = node('button', className, text)
  item.type = 'button'
  return item
}

/**
 * 读取一张图片；成功时给出已解码的节点与原始尺寸。
 * @param {string} url - 同源地址。
 * @returns {Promise<{image: HTMLImageElement, width: number, height: number}>} 图片。
 */
function loadImage(url) {
  return new Promise((resolve, reject) => {
    const image = document.createElement('img')
    image.alt = ''
    image.decoding = 'async'
    image.onload = () => {
      const width = image.naturalWidth || 600
      const height = image.naturalHeight || 900
      resolve({ image, width, height })
    }
    image.onerror = () => reject(new Error('图片读取失败'))
    image.src = url
  })
}

/**
 * 角色鉴赏面板：左舞台、右标签。
 *
 * `fillStory` 负责把页面自己的播放器与章节列表填进“剧情”面板，并返回一个
 * 首次打开时执行的函数；播放器只在玩家真的打开剧情标签后才排队。
 */
export class CharacterGallery {
  /**
   * @param {object} options - 构造参数。
   * @param {HTMLElement} options.host - 详情页的网格容器。
   * @param {string} options.name - 角色名。
   * @param {object} options.roster - `archive.characters[n].roster`。
   * @param {number} [options.storyCount] - 角色剧情段数。
   * @param {(path: string) => string} options.asset - 代际相对路径 → 同源地址。
   * @param {(path: string) => Promise<object>} options.loadScene - 读取并校验分层场景。
   * @param {(path: string) => Promise<object>} options.loadVoice - 读取并校验语音索引。
   * @param {(panel: HTMLElement) => (() => void)|void} [options.fillStory] - 填剧情面板。
   * @param {(tab: string, previous: string) => void} [options.onTabChange] - 标签切换后的回调；
   *   页面用它停掉已隐藏面板里的播放器。
   */
  constructor({
    host,
    name,
    roster,
    storyCount = 0,
    asset,
    loadScene,
    loadVoice,
    fillStory,
    onTabChange,
  }) {
    if (!host) throw new Error('角色鉴赏缺少宿主元素')
    if (!roster) throw new Error('角色鉴赏缺少角色目录')
    this.host = host
    this.name = name || '角色'
    this.roster = roster
    this.asset = typeof asset === 'function' ? asset : () => ''
    this.loadScene = loadScene
    this.loadVoice = loadVoice
    this.fillStory = typeof fillStory === 'function' ? fillStory : null
    this.onTabChange = typeof onTabChange === 'function' ? onTabChange : null
    this.entries = portraitEntries(roster.skins)
    this.counts = {
      art: this.entries.length,
      voice: Number(roster.voice?.count) || 0,
      story: Number(storyCount) || 0,
    }
    this.seq = ++gallerySeq
    this.state = {
      tab: 'art',
      portrait: -1,
      face: DEFAULT_FACE,
      zoom: MIN_ZOOM,
      panX: 0,
      panY: 0,
    }
    this.disposed = false
    this.artToken = 0
    this.voiceToken = 0
    this.observer = null
    this.voiceState = 'idle'
    this.voiceDoc = null
    this.voiceFilter = 'all'
    this.voicePlaying = -1
    this.voiceResumeIndex = -1
    this.voicePlayToken = 0
    this.artSize = null
    this.artBounds = null
    this.layers = []
    this.openStory = null
    this.pointers = new Map()
    this.pinch = null
    this.build()
    if (typeof ResizeObserver === 'function') {
      this.observer = new ResizeObserver(() => this.layoutArt())
      this.observer.observe(this.viewport)
    }
    if (this.entries.length > 0) {
      this.selectPortrait(0)
    } else {
      this.showEmpty('本代没有这名角色的立绘数据。')
      this.syncFaceChips(null)
    }
  }

  /** 当前标签是不是剧情；页面据此决定空格键是否推进剧情。 @returns {boolean} 剧情标签激活时为 true。 */
  isStoryTab() {
    return this.state.tab === 'story'
  }

  /** @param {string} name - 当前显示的角色名。 @returns {void} 更新可访问名称。 */
  setName(name) {
    this.name = name || '角色'
    this.host.querySelector('.pa-gallery-panel')?.setAttribute('aria-label', this.name + ' 的角色资料')
    this.syncArtLabel()
  }

  /** @returns {void} 生成页签、立绘舞台与三个标签面板。 */
  build() {
    const panel = node('section', 'pa-gallery-panel')
    panel.setAttribute('aria-label', this.name + ' 的角色资料')
    this.tabs = node('div', 'pa-gallery-tabs')
    this.tabs.setAttribute('role', 'tablist')
    this.tabs.setAttribute('aria-label', '角色资料分类')
    this.tabButtons = new Map()
    this.panels = new Map()
    for (const spec of TABS) {
      const panelId = `paGallery${this.seq}-${spec.key}`
      const tab = button('pa-gallery-tab')
      tab.id = panelId + '-tab'
      tab.setAttribute('role', 'tab')
      tab.setAttribute('aria-controls', panelId)
      tab.setAttribute('aria-selected', spec.key === 'art' ? 'true' : 'false')
      tab.setAttribute('aria-label', `${spec.label}，${this.counts[spec.key]} ${spec.unit}`)
      tab.dataset.tab = spec.key
      tab.tabIndex = spec.key === 'art' ? 0 : -1
      const count = node('span', 'pa-gallery-tab-count', String(this.counts[spec.key]))
      count.setAttribute('aria-hidden', 'true')
      tab.append(node('span', 'pa-gallery-tab-label', spec.label), count)
      this.tabs.append(tab)
      this.tabButtons.set(spec.key, tab)

      const tabPanel = node('div', 'pa-gallery-tabpanel')
      tabPanel.id = panelId
      tabPanel.setAttribute('role', 'tabpanel')
      tabPanel.setAttribute('aria-labelledby', tab.id)
      tabPanel.tabIndex = 0
      tabPanel.hidden = spec.key !== 'art'
      if (spec.key === 'art') tabPanel.classList.add('pa-gallery-art')
      if (spec.key === 'voice') tabPanel.classList.add('pa-gallery-voice')
      if (spec.key === 'story') tabPanel.classList.add('pa-gallery-story')
      this.panels.set(spec.key, tabPanel)
    }

    const artPanel = this.panels.get('art')
    this.buildStage()
    const blockHead = node('div', 'pa-gallery-blockhead')
    blockHead.append(node('h3', '', '角色立绘'), node('span', '', this.entries.length + ' 张'))
    const media = node('div', 'pa-gallery-media')
    media.append(this.stage, this.meta)
    const col = node('div', 'pa-media-col')
    col.append(blockHead, media)
    const side = node('aside', 'pa-media-side')
    side.setAttribute('aria-label', '立绘版本')
    this.buildPortraitList(side)
    artPanel.append(col, side)

    this.buildVoicePanel(this.panels.get('voice'))
    this.buildStoryPanel(this.panels.get('story'))
    panel.append(this.tabs, ...this.panels.values())
    this.host.replaceChildren(panel)
    this.bindTabs()
  }

  /** @returns {void} 左栏舞台、缩放台与状态行。 */
  buildStage() {
    this.stage = node('div', 'pa-media-stage')
    this.stage.dataset.media = 'art'
    this.viewport = node('div', 'pa-art-viewport')
    this.viewport.tabIndex = 0
    this.viewport.setAttribute('role', 'group')
    this.viewport.setAttribute('aria-label', '立绘舞台；拖动或方向键平移，加号与减号缩放，0 复位')
    this.canvas = node('div', 'pa-art-canvas')
    this.viewport.append(this.canvas)
    this.empty = node('div', 'pa-stage-empty')
    this.empty.hidden = true
    this.empty.append(node('span', 'pa-silhouette'))

    this.zoom = node('div', 'pa-zoom')
    this.zoom.setAttribute('role', 'group')
    this.zoom.setAttribute('aria-label', '立绘缩放')
    this.zoom.hidden = true
    this.zoomOut = button('pa-zoom-btn', '−')
    this.zoomOut.setAttribute('aria-label', '缩小立绘')
    this.zoomPercent = node('span', 'pa-zoom-readout', '100%')
    this.zoomPercent.setAttribute('aria-live', 'polite')
    this.zoomIn = button('pa-zoom-btn', '+')
    this.zoomIn.setAttribute('aria-label', '放大立绘')
    this.zoomReset = button('pa-zoom-btn pa-zoom-reset', '复位')
    this.zoomReset.setAttribute('aria-label', '复位立绘缩放')
    this.zoomFullscreen = button('pa-zoom-btn pa-zoom-fullscreen')
    this.zoomFullscreen.setAttribute('aria-label', '全屏查看立绘')
    this.zoomFullscreen.setAttribute('aria-pressed', 'false')
    const fullscreenIcon = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
    fullscreenIcon.setAttribute('viewBox', '0 0 20 20')
    fullscreenIcon.setAttribute('fill', 'none')
    fullscreenIcon.setAttribute('stroke', 'currentColor')
    fullscreenIcon.setAttribute('stroke-width', '1.6')
    fullscreenIcon.setAttribute('stroke-linecap', 'round')
    fullscreenIcon.setAttribute('stroke-linejoin', 'round')
    fullscreenIcon.setAttribute('aria-hidden', 'true')
    for (const pathData of ['M7 3H3v4M13 3h4v4M3 13v4h4M17 13v4h-4']) {
      const path = document.createElementNS('http://www.w3.org/2000/svg', 'path')
      path.setAttribute('d', pathData)
      fullscreenIcon.append(path)
    }
    this.zoomFullscreen.append(fullscreenIcon)
    this.zoom.append(this.zoomOut, this.zoomPercent, this.zoomIn, this.zoomReset, this.zoomFullscreen)
    this.zoomOut.addEventListener('click', () => this.zoomTo(this.state.zoom / ZOOM_STEP))
    this.zoomIn.addEventListener('click', () => this.zoomTo(this.state.zoom * ZOOM_STEP))
    this.zoomReset.addEventListener('click', () => this.resetView())
    this.zoomFullscreen.addEventListener('click', () => this.toggleFullscreen())
    this.fullscreenChange = () => {
      this.syncFullscreenUi()
      const relayout = () => {
        if (!this.disposed) this.layoutArt()
      }
      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(relayout)
      else setTimeout(relayout, 0)
    }
    document.addEventListener('fullscreenchange', this.fullscreenChange)

    this.stageMessage = node('div', 'pa-stage-message')
    this.stageMessage.setAttribute('role', 'status')
    this.stageMessage.hidden = true
    this.mediaTag = node('span', 'pa-pid', '—')
    this.mediaTag.setAttribute('aria-hidden', 'true')
    this.mediaBadge = node('span', 'pa-variant-badge', '—')
    this.mediaBadge.setAttribute('aria-hidden', 'true')
    const ticks = node('div', 'pa-media-ticks')
    ticks.setAttribute('aria-hidden', 'true')
    ticks.append(node('i'), node('i'), node('i'), node('i'))

    // 表情条压在舞台底部：立绘版本在右栏，表情跟着当前这张图走。
    this.faceBar = node('div', 'pa-face-bar')
    this.faceBar.hidden = true
    this.faceChips = node('div', 'pa-face-list')
    this.faceChips.setAttribute('role', 'group')
    this.faceChips.setAttribute('aria-label', '表情')
    this.faceBar.append(node('span', 'pa-face-label', '表情'), this.faceChips)
    this.faceChips.addEventListener('click', (event) => {
      const chip = event.target.closest?.('[data-face]')
      if (chip) this.selectFace(chip.dataset.face)
    })

    this.stage.append(
      this.viewport,
      this.empty,
      this.zoom,
      this.stageMessage,
      this.mediaTag,
      this.mediaBadge,
      this.faceBar,
      ticks,
    )

    this.mediaNote = node('span', 'pa-media-note')
    this.mediaNote.setAttribute('role', 'status')
    this.meta = node('div', 'pa-media-meta')
    this.meta.append(this.mediaNote)
    this.bindStageGestures()
  }

  /** @returns {void} 右栏立绘列表：皮肤与版本展平后一张一项，点击即预览。 */
  buildPortraitList(panel) {
    const head = node('div', 'pa-side-head')
    head.append(node('h4', '', '立绘版本'), node('span', '', this.entries.length + ' 项'))
    this.portraitList = node('div', 'pa-portrait-variants')
    this.portraitList.setAttribute('role', 'group')
    this.portraitList.setAttribute('aria-label', '立绘版本')
    this.portraitButtons = this.entries.map((entry, index) => {
      const item = button('pa-variant')
      item.dataset.portrait = String(index)
      item.setAttribute('aria-pressed', 'false')
      item.setAttribute('aria-label', '查看' + entry.label)
      item.append(
        node('span', 'pa-variant-no', pad2(index + 1)),
        node('span', 'pa-variant-label', entry.label),
        node('span', 'pa-variant-state', '当前'),
      )
      return item
    })
    this.portraitList.append(...this.portraitButtons)
    this.portraitList.addEventListener('click', (event) => {
      const item = event.target.closest?.('[data-portrait]')
      if (item) this.selectPortrait(Number(item.dataset.portrait))
    })
    const hint = node('p', 'pa-gallery-hint', '滚轮或双指缩放，拖动平移，双击复位；键盘方向键平移，加号与减号缩放，0 复位。')
    panel.append(head, this.portraitList, hint)
  }

  /** @returns {void} 语音标签：块头、分类筛选与按分组排的 cue 行。 */
  buildVoicePanel(panel) {
    const blockHead = node('div', 'pa-gallery-blockhead')
    this.voiceCount = node('span', '', '—')
    blockHead.append(node('h3', '', '语音'), this.voiceCount)
    this.voiceStatus = node('p', 'pa-gallery-status')
    this.voiceStatus.setAttribute('role', 'status')
    this.voiceStatus.hidden = true
    this.voiceFilters = node('div', 'pa-voice-filters')
    this.voiceFilters.setAttribute('role', 'group')
    this.voiceFilters.setAttribute('aria-label', '语音分类')
    this.voiceList = node('div', 'pa-voice-list')
    this.audio = document.createElement('audio')
    this.audio.className = 'pa-voice-audio'
    this.audio.preload = 'none'
    this.audio.hidden = true
    this.unregisterMedia = registerPausable({
      isPlaying: () => !this.audio.paused && !this.audio.ended,
      pause: () => {
        this.voiceResumeIndex = Number(this.audio.dataset.cue ?? -1)
        this.voicePlayToken += 1
        this.audio.pause()
        this.setVoicePlaying(-1)
      },
      resume: () => {
        const index = this.voiceResumeIndex
        this.voiceResumeIndex = -1
        if (index >= 0) this.toggleCue(index)
      },
    })
    this.audio.addEventListener('ended', () => {
      this.setVoicePlaying(-1)
    })
    this.audio.addEventListener('error', () => {
      if (!this.audio.getAttribute('src')) return
      this.setVoicePlaying(-1)
      this.setVoiceStatus('语音读取失败：' + mediaErrorText(this.audio.error), 'error')
    })
    this.voiceList.addEventListener('click', (event) => {
      const row = event.target.closest?.('[data-cue]')
      if (!row) return
      this.toggleCue(Number(row.dataset.cue))
    })
    this.voiceFilters.addEventListener('click', (event) => {
      const chip = event.target.closest?.('[data-voice-filter]')
      if (!chip || chip.dataset.voiceFilter === this.voiceFilter) return
      this.voiceFilter = chip.dataset.voiceFilter
      if (this.voiceDoc) this.renderVoice(this.voiceDoc)
    })
    panel.append(blockHead, this.voiceStatus, this.voiceFilters, this.voiceList, this.audio)
  }

  /** @returns {void} 剧情标签交给页面填播放器与章节列表。 */
  buildStoryPanel(panel) {
    if (!this.fillStory) {
      panel.append(node('p', 'pa-empty', '没有可列出的角色剧情。'))
      return
    }
    const opener = this.fillStory(panel)
    this.openStory = typeof opener === 'function' ? opener : null
  }

  /** @returns {void} 标签点击与方向键。 */
  bindTabs() {
    this.tabs.addEventListener('click', (event) => {
      const tab = event.target.closest?.('[role="tab"]')
      if (tab?.dataset.tab) this.activate(tab.dataset.tab)
    })
    this.tabs.addEventListener('keydown', (event) => {
      const keys = ['ArrowLeft', 'ArrowRight', 'Home', 'End']
      if (!keys.includes(event.key)) return
      const order = TABS.map((spec) => spec.key)
      const current = order.indexOf(this.state.tab)
      if (current < 0) return
      event.preventDefault()
      let next = current
      if (event.key === 'ArrowLeft') next = (current - 1 + order.length) % order.length
      if (event.key === 'ArrowRight') next = (current + 1) % order.length
      if (event.key === 'Home') next = 0
      if (event.key === 'End') next = order.length - 1
      const target = this.tabButtons.get(order[next])
      this.activate(order[next], { focus: true })
      target?.focus({ preventScroll: true })
    })
  }

  /**
   * 切换标签。
   * @param {string} key - 标签名。
   * @param {{focus?: boolean}} [options] - 是否把焦点落到标签上。
   * @returns {void}
   */
  activate(key, { focus = false } = {}) {
    if (!this.panels.has(key) || key === this.state.tab) {
      if (focus) this.tabButtons.get(key)?.focus({ preventScroll: true })
      return
    }
    const previous = this.state.tab
    this.state.tab = key
    for (const [name, panel] of this.panels) panel.hidden = name !== key
    for (const [name, tab] of this.tabButtons) {
      const selected = name === key
      tab.setAttribute('aria-selected', selected ? 'true' : 'false')
      tab.tabIndex = selected ? 0 : -1
    }
    if (key !== 'voice') this.pauseVoice()
    if (key === 'voice') this.ensureVoice()
    if (key === 'story' && this.openStory) {
      const open = this.openStory
      this.openStory = null
      open()
    }
    this.onTabChange?.(key, previous)
    this.syncZoomUi()
  }

  /**
   * 选一张立绘；切换后重置缩放。
   * @param {number} index - {@link portraitEntries} 的下标。
   * @returns {void}
   */
  selectPortrait(index) {
    const entry = this.entries[index]
    if (!entry || index === this.state.portrait) return
    this.state.portrait = index
    this.resetView()
    this.syncPortraitButtons()
    this.loadArt()
  }

  /** @returns {void} 同步右栏立绘列表的选中态。 */
  syncPortraitButtons() {
    this.portraitButtons.forEach((item, index) => {
      item.setAttribute('aria-pressed', index === this.state.portrait ? 'true' : 'false')
    })
  }

  /**
   * 读取当前这张立绘。
   * @returns {Promise<void>} 立绘或回退结果已写进舞台。
   */
  async loadArt() {
    const token = ++this.artToken
    const current = this.entries[this.state.portrait]
    const variant = current?.entry ?? null
    this.mediaTag.textContent = current?.artId || '—'
    this.mediaBadge.textContent = current?.label || '—'
    this.clearArt()
    this.setNote('')
    this.setStageMessage('')
    if (!variant) {
      this.showEmpty('这张立绘没有可用的文件。')
      this.syncFaceChips(null)
      return
    }
    const failures = []
    if (variant.scene) {
      this.setNote('读取立绘…')
      try {
        const scene = await this.loadScene(variant.scene)
        if (token !== this.artToken || this.disposed) return
        try {
          this.renderScene(scene)
          this.syncFaceChips(scene)
          this.setNote('')
          return
        } catch (error) {
          failures.push('分层场景无法显示：' + message(error))
        }
      } catch (error) {
        if (token !== this.artToken || this.disposed) return
        failures.push('分层场景读取失败：' + message(error))
      }
    }
    if (variant.image) {
      try {
        const url = this.asset(variant.image)
        const picture = await loadImage(url)
        if (token !== this.artToken || this.disposed) return
        this.renderPicture(picture)
        this.syncFaceChips(null)
        this.setNote(failures.length > 0 ? failures[0] + '，已退回合成立绘。' : '', failures.length > 0 ? 'warning' : '')
        return
      } catch (error) {
        if (token !== this.artToken || this.disposed) return
        failures.push('合成图读取失败：' + message(error))
      }
    }
    if (variant.icon) {
      try {
        const url = this.asset(variant.icon)
        const picture = await loadImage(url)
        if (token !== this.artToken || this.disposed) return
        this.renderPicture(picture)
        this.syncFaceChips(null)
        this.setNote('只有头像可用，已按头像显示。', 'warning')
        return
      } catch (error) {
        if (token !== this.artToken || this.disposed) return
        failures.push('头像读取失败：' + message(error))
      }
    }
    if (variant.key) {
      this.showEmpty('立绘未下载，点击角色页上方的「立绘」按钮下载。')
      this.syncFaceChips(null)
      return
    }
    this.showEmpty((failures.length > 0 ? failures.join('；') + '；' : '') + '这张立绘没有可用的文件。')
    this.syncFaceChips(null)
  }

  /** @returns {void} 清空舞台但保留骨架。 */
  clearArt() {
    this.canvas.replaceChildren()
    this.layers = []
    this.artSize = null
    this.artBounds = null
    this.empty.hidden = true
    this.stage.classList.remove('is-empty')
    this.syncArtLabel()
    this.syncZoomUi()
  }

  /** @returns {void} 给画布写读屏名称；没有立绘时移除。 */
  syncArtLabel() {
    if (!this.artBounds) {
      this.canvas.removeAttribute('role')
      this.canvas.removeAttribute('aria-label')
      return
    }
    const current = this.entries[this.state.portrait]
    const label = current?.label ? '：' + current.label : ''
    this.canvas.setAttribute('role', 'img')
    this.canvas.setAttribute('aria-label', this.name + ' 的立绘' + label)
  }

  /**
   * 分层场景：容器按场景尺寸摆放，图层用 x/y/width/height 绝对定位。
   * @param {object} scene - `parsePortraitScene` 的结果。
   * @returns {void}
   */
  renderScene(scene) {
    this.canvas.replaceChildren()
    this.layers = []
    const width = scene.width
    const height = scene.height
    for (const layer of scene.layers) {
      const image = document.createElement('img')
      image.className = 'pa-art-layer'
      image.alt = ''
      image.draggable = false
      image.decoding = 'async'
      image.width = layer.width
      image.height = layer.height
      image.src = this.asset(layer.file)
      image.style.left = (layer.x + width / 2) + 'px'
      image.style.top = (layer.y + height / 2) + 'px'
      image.style.width = layer.width + 'px'
      image.style.height = layer.height + 'px'
      image.hidden = !layerVisible(layer, { face: this.state.face })
      this.canvas.append(image)
      this.layers.push({ ...layer, el: image })
    }
    this.artSize = { width, height }
    this.artBounds = contentBounds(this.layers, width, height)
    this.empty.hidden = true
    this.stage.classList.remove('is-empty')
    this.setStageMessage('')
    this.syncArtLabel()
    this.layoutArt()
  }

  /**
   * 单张图回退：用原始尺寸当画布，缩放与拖动照常可用。
   * @param {{image: HTMLImageElement, width: number, height: number}} picture - 已载入图片。
   * @returns {void}
   */
  renderPicture(picture) {
    picture.image.className = 'pa-art-photo'
    picture.image.draggable = false
    picture.image.width = picture.width
    picture.image.height = picture.height
    this.canvas.replaceChildren(picture.image)
    this.layers = []
    this.artSize = { width: picture.width, height: picture.height }
    this.artBounds = { x: 0, y: 0, width: picture.width, height: picture.height }
    this.empty.hidden = true
    this.stage.classList.remove('is-empty')
    this.setStageMessage('')
    this.syncArtLabel()
    this.layoutArt()
  }

  /** @returns {void} 没有可用立绘时显示剪影与原因。 */
  showEmpty(text) {
    this.canvas.replaceChildren()
    this.layers = []
    this.artSize = null
    this.artBounds = null
    this.empty.hidden = false
    this.stage.classList.add('is-empty')
    this.setStageMessage(text)
    this.setNote('')
    this.syncArtLabel()
    this.syncZoomUi()
  }

  /**
   * 按场景更新表情条；沿用当前表情，不存在时取场景初始值。
   * @param {object|null} scene - 场景或 null。
   * @returns {void}
   */
  syncFaceChips(scene) {
    const faces = faceOptions(scene)
    this.faceBar.hidden = faces.length === 0
    this.stage.classList.toggle('has-faces', faces.length > 0)
    if (this.state.face && !faces.includes(this.state.face)) this.state.face = DEFAULT_FACE
    if (!this.state.face) this.state.face = initialFace(scene)
    const chips = []
    if (faces.length > 0) {
      const fallback = button('pa-face-btn', '默认')
      fallback.dataset.face = DEFAULT_FACE
      fallback.setAttribute('aria-pressed', this.state.face === DEFAULT_FACE ? 'true' : 'false')
      chips.push(fallback)
      for (const name of faces) {
        const chip = button('pa-face-btn', faceLabel(name))
        chip.dataset.face = name
        chip.setAttribute('aria-pressed', name === this.state.face ? 'true' : 'false')
        chips.push(chip)
      }
    }
    this.faceChips.replaceChildren(...chips)
    this.applyFace()
  }

  /**
   * 选择表情；只改图层显隐，不动缩放。
   * @param {string} name - 表情名或空串。
   * @returns {void}
   */
  selectFace(name) {
    const next = String(name ?? '')
    if (this.state.face === next) return
    this.state.face = next
    for (const chip of this.faceChips.querySelectorAll('[data-face]')) {
      chip.setAttribute('aria-pressed', chip.dataset.face === next ? 'true' : 'false')
    }
    this.applyFace()
  }

  /** @returns {void} 把当前表情写回图层。 */
  applyFace() {
    for (const layer of this.layers) {
      layer.el.hidden = !layerVisible(layer, { face: this.state.face })
    }
  }

  /** @returns {void} 绑定滚轮、拖动、双指与双击。 */
  bindStageGestures() {
    this.viewport.addEventListener('wheel', (event) => {
      if (!this.artBounds) return
      event.preventDefault()
      const box = this.viewport.getBoundingClientRect()
      const anchor = {
        x: event.clientX - box.left - box.width / 2,
        y: event.clientY - box.top - box.height / 2,
      }
      this.zoomTo(this.state.zoom * Math.exp(-event.deltaY * WHEEL_RATE), anchor)
    }, { passive: false })

    const finish = (event) => {
      if (!this.pointers.has(event.pointerId)) return
      this.pointers.delete(event.pointerId)
      try { this.viewport.releasePointerCapture(event.pointerId) } catch { /* 指针已释放 */ }
      if (this.pointers.size < 2) this.pinch = null
      if (this.pointers.size === 0) this.viewport.classList.remove('is-dragging')
    }
    this.viewport.addEventListener('pointerdown', (event) => {
      if (!this.artBounds) return
      if (event.pointerType === 'mouse' && event.button !== 0) return
      if (document.activeElement !== this.viewport) this.viewport.focus({ preventScroll: true })
      this.pointers.set(event.pointerId, { x: event.clientX, y: event.clientY })
      try { this.viewport.setPointerCapture(event.pointerId) } catch { /* 指针已捕获 */ }
      this.viewport.classList.add('is-dragging')
      if (this.pointers.size === 2) this.startPinch()
    })
    this.viewport.addEventListener('pointermove', (event) => {
      const previous = this.pointers.get(event.pointerId)
      if (!previous) return
      this.pointers.set(event.pointerId, { x: event.clientX, y: event.clientY })
      if (this.pinch && this.pointers.size >= 2) {
        this.movePinch()
        return
      }
      this.panBy(event.clientX - previous.x, event.clientY - previous.y)
    })
    this.viewport.addEventListener('pointerup', finish)
    this.viewport.addEventListener('pointercancel', finish)
    this.viewport.addEventListener('dblclick', () => {
      if (this.artBounds) this.resetView()
    })
    this.viewport.addEventListener('keydown', (event) => this.handleStageKey(event))
  }

  /**
   * 舞台键盘操作：方向键平移，加号/减号缩放，0 复位。
   * @param {KeyboardEvent} event - 键盘事件。
   * @returns {void}
   */
  handleStageKey(event) {
    if (!this.artBounds) return
    const distance = 32
    const moves = {
      ArrowLeft: [-distance, 0],
      ArrowRight: [distance, 0],
      ArrowUp: [0, -distance],
      ArrowDown: [0, distance],
    }
    const move = moves[event.key]
    if (move) {
      event.preventDefault()
      this.panBy(move[0], move[1])
      return
    }
    if (event.key === '+' || event.key === '=') {
      event.preventDefault()
      this.zoomTo(this.state.zoom * ZOOM_STEP)
      return
    }
    if (event.key === '-' || event.key === '_') {
      event.preventDefault()
      this.zoomTo(this.state.zoom / ZOOM_STEP)
      return
    }
    if (event.key === '0') {
      event.preventDefault()
      this.resetView()
    }
  }

  /** @returns {void} 以两指距离与中点开始一次双指缩放。 */
  startPinch() {
    const pair = [...this.pointers.values()]
    if (pair.length < 2) return
    const box = this.viewport.getBoundingClientRect()
    this.pinch = {
      distance: Math.max(1, Math.hypot(pair[0].x - pair[1].x, pair[0].y - pair[1].y)),
      zoom: this.state.zoom,
      cx: (pair[0].x + pair[1].x) / 2,
      cy: (pair[0].y + pair[1].y) / 2,
      left: box.left,
      top: box.top,
      width: box.width,
      height: box.height,
    }
  }

  /** @returns {void} 双指缩放并跟随中点平移。 */
  movePinch() {
    const pair = [...this.pointers.values()]
    if (!this.pinch || pair.length < 2) return
    const distance = Math.max(1, Math.hypot(pair[0].x - pair[1].x, pair[0].y - pair[1].y))
    const cx = (pair[0].x + pair[1].x) / 2
    const cy = (pair[0].y + pair[1].y) / 2
    const anchor = {
      x: cx - this.pinch.left - this.pinch.width / 2,
      y: cy - this.pinch.top - this.pinch.height / 2,
    }
    this.zoomTo(this.pinch.zoom * (distance / this.pinch.distance), anchor)
    this.panBy(cx - this.pinch.cx, cy - this.pinch.cy)
    this.pinch.cx = cx
    this.pinch.cy = cy
  }

  /**
   * 按当前倍率与平移摆放画布。
   * @returns {void}
   */
  layoutArt() {
    if (!this.artSize || !this.artBounds) {
      this.syncZoomUi()
      return
    }
    const box = this.viewport.getBoundingClientRect()
    if (!box.width || !box.height) return
    const placement = artPlacement(
      this.artBounds,
      box.width,
      box.height,
      this.state.zoom,
      this.state.panX,
      this.state.panY,
    )
    if (!placement.scale) return
    this.state.panX = placement.panX
    this.state.panY = placement.panY
    this.canvas.style.width = this.artSize.width + 'px'
    this.canvas.style.height = this.artSize.height + 'px'
    this.canvas.style.left = placement.left + 'px'
    this.canvas.style.top = placement.top + 'px'
    this.canvas.style.transform = `scale(${placement.scale})`
    this.syncZoomUi()
  }

  /** @returns {Promise<void>} 切换立绘舞台的原生全屏状态。 */
  async toggleFullscreen() {
    try {
      if (document.fullscreenElement === this.stage) {
        if (typeof document.exitFullscreen !== 'function') throw new Error('浏览器不支持退出全屏')
        await document.exitFullscreen()
      } else {
        if (typeof this.stage.requestFullscreen !== 'function') throw new Error('浏览器不支持全屏')
        await this.stage.requestFullscreen()
      }
      this.setNote('')
    } catch (error) {
      this.setNote('全屏不可用：' + message(error), 'warning')
    }
  }

  /** @returns {void} 同步全屏按钮的无障碍状态。 */
  syncFullscreenUi() {
    const active = document.fullscreenElement === this.stage
    this.zoomFullscreen.setAttribute('aria-label', active ? '退出全屏' : '全屏查看立绘')
    this.zoomFullscreen.setAttribute('aria-pressed', active ? 'true' : 'false')
  }

  /**
   * 缩放到目标倍率；锚点缺省为舞台中心。
   * @param {number} value - 目标倍率。
   * @param {{x: number, y: number}} [anchor] - 相对舞台中心的锚点。
   * @returns {void}
   */
  zoomTo(value, anchor = { x: 0, y: 0 }) {
    if (!this.artSize) return
    const next = clampZoom(value)
    if (next === this.state.zoom) return
    const pan = panForZoom(
      this.state.zoom,
      { x: this.state.panX, y: this.state.panY },
      anchor,
      next,
    )
    this.state.zoom = next
    this.state.panX = pan.x
    this.state.panY = pan.y
    this.layoutArt()
  }

  /**
   * 平移画布；边界由 `layoutArt` 再夹一次。
   * @param {number} dx - 横向位移。
   * @param {number} dy - 纵向位移。
   * @returns {void}
   */
  panBy(dx, dy) {
    if (!this.artSize || (!dx && !dy)) return
    this.state.panX += dx
    this.state.panY += dy
    this.layoutArt()
  }

  /** @returns {void} 回到 100% 并居中。 */
  resetView() {
    this.state.zoom = MIN_ZOOM
    this.state.panX = 0
    this.state.panY = 0
    this.layoutArt()
  }

  /** @returns {void} 同步百分比读数与按钮边界。 */
  syncZoomUi() {
    const zoom = this.state.zoom
    const percent = Math.round(zoom * 100)
    this.zoomPercent.textContent = percent + '%'
    this.zoomOut.disabled = zoom <= MIN_ZOOM + 1e-6
    this.zoomIn.disabled = zoom >= MAX_ZOOM - 1e-6
    this.zoomReset.disabled = Math.abs(zoom - MIN_ZOOM) < 1e-6
      && Math.abs(this.state.panX) < 0.5
      && Math.abs(this.state.panY) < 0.5
    this.zoom.hidden = !this.artBounds
    this.viewport.tabIndex = this.artBounds ? 0 : -1
  }

  /** @returns {void} 打开语音标签时读取语音索引。 */
  async ensureVoice() {
    if (this.voiceState !== 'idle') return
    const voice = this.roster.voice
    if (!voice) {
      this.voiceState = 'empty'
      this.setVoiceStatus('本代未收录角色语音。')
      return
    }
    this.voiceState = 'loading'
    this.setVoiceStatus('读取语音索引…')
    const token = ++this.voiceToken
    try {
      if (typeof this.loadVoice !== 'function') throw new Error('语音索引读取函数未接入')
      const doc = await this.loadVoice(voice.path)
      if (token !== this.voiceToken || this.disposed) return
      this.voiceDoc = doc
      this.voiceState = 'ready'
      this.renderVoice(doc)
    } catch (error) {
      if (token !== this.voiceToken || this.disposed) return
      this.voiceState = 'error'
      this.setVoiceStatus('语音索引读取失败：' + message(error), 'error')
    }
  }

  /**
   * 按分组顺序列出 cue；每组内部保持文档顺序。
   *
   * 结构对齐 TSKX 的语音档案：块头给总数，筛选胶囊按分组过滤，行内是编号、名称、
   * 语音代码与圆形播放键，整行点击即播放。
   *
   * @param {object} doc - `parseCharacterVoice` 的结果。
   * @returns {void}
   */
  renderVoice(doc) {
    this.voiceCount.textContent = doc.cues.length + ' 条'
    if (doc.cues.length === 0) {
      this.voiceFilters.replaceChildren()
      this.voiceList.replaceChildren()
      this.setVoiceStatus('本代未收录角色语音。')
      return
    }
    const grouped = new Map()
    doc.cues.forEach((cue, index) => {
      if (!grouped.has(cue.group)) grouped.set(cue.group, [])
      grouped.get(cue.group).push({ cue, index })
    })
    const groups = doc.groups
      .map((group) => ({ id: group.id, label: group.label, items: grouped.get(group.id) ?? [] }))
      .filter((group) => group.items.length > 0)
    if (this.voiceFilter !== 'all' && !groups.some((group) => group.id === this.voiceFilter)) {
      this.voiceFilter = 'all'
    }

    const chips = [{ id: 'all', label: '全部', count: doc.cues.length }]
      .concat(groups.map((group) => ({ id: group.id, label: group.label, count: group.items.length })))
    this.voiceFilters.replaceChildren(...chips.map((chip) => {
      const item = button('pa-chip', `${chip.label} ${chip.count}`)
      item.dataset.voiceFilter = chip.id
      item.setAttribute('aria-pressed', chip.id === this.voiceFilter ? 'true' : 'false')
      return item
    }))

    const sections = []
    for (const group of groups) {
      if (this.voiceFilter !== 'all' && this.voiceFilter !== group.id) continue
      const section = node('section', 'pa-voice-group')
      section.dataset.voiceGroup = group.id
      section.append(node('h4', 'pa-voice-group-title', `${group.label} ${group.items.length}`))
      const grid = node('div', 'pa-voice-grid')
      for (const { cue, index } of group.items) {
        const row = node('div', 'pa-vrow')
        row.dataset.cue = String(index)
        const main = button('pa-vrow-main')
        main.setAttribute('aria-pressed', 'false')
        main.setAttribute('aria-label', `${group.label}：${cue.label}（${cue.code}）`)
        main.append(
          node('span', 'pa-vrow-no', pad2(index + 1)),
          node('span', 'pa-vrow-title', cue.label),
          node('span', 'pa-vrow-code', cue.code),
        )
        const play = button('pa-vrow-play')
        play.setAttribute('aria-label', '播放这条语音')
        play.append(playIcon())
        row.append(main, play)
        grid.append(row)
      }
      section.append(grid)
      sections.push(section)
    }
    this.voiceList.replaceChildren(...sections)
    this.setVoiceStatus('')
    this.setVoicePlaying(this.voicePlaying)
  }

  /**
   * 播放或暂停一条语音。
   * @param {number} index - cue 下标。
   * @returns {void}
   */
  toggleCue(index) {
    const cue = this.voiceDoc?.cues?.[index]
    if (!cue) return
    if (this.voicePlaying === index && !this.audio.paused) {
      this.voicePlayToken += 1
      this.audio.pause()
      this.setVoicePlaying(-1)
      return
    }
    const playToken = ++this.voicePlayToken
    if (this.audio.dataset.cue !== String(index)) {
      this.audio.pause()
      this.setVoicePlaying(-1)
      let url = ''
      try {
        url = this.asset(cue.path)
      } catch (error) {
        this.setVoiceStatus('语音路径不可用：' + message(error), 'error')
        return
      }
      this.audio.src = url
      this.audio.dataset.cue = String(index)
    }
    this.setVoiceStatus('')
    this.setVoicePlaying(-1)
    this.audio.play().then(() => {
      if (this.disposed || playToken !== this.voicePlayToken || this.audio.paused) return
      this.setVoicePlaying(index)
    }).catch((error) => {
      if (this.disposed || playToken !== this.voicePlayToken) return
      this.setVoicePlaying(-1)
      this.setVoiceStatus('播放失败：' + message(error), 'error')
    })
  }

  /** @returns {void} 暂停语音；离开标签时用。 */
  pauseVoice() {
    if (!this.audio) return
    this.voiceResumeIndex = -1
    this.voicePlayToken += 1
    this.audio.pause()
    this.setVoicePlaying(-1)
  }

  /**
   * 标记正在播放的 cue。
   * @param {number} index - cue 下标；-1 表示没有。
   * @returns {void}
   */
  setVoicePlaying(index) {
    this.voicePlaying = index
    if (!this.voiceList) return
    for (const row of this.voiceList.querySelectorAll('[data-cue]')) {
      const active = Number(row.dataset.cue) === index
      row.classList.toggle('is-playing', active)
      row.querySelector('.pa-vrow-main')?.setAttribute('aria-pressed', active ? 'true' : 'false')
    }
  }

  /**
   * 写语音状态。
   * @param {string} text - 文本。
   * @param {string} [tone] - error。
   * @returns {void}
   */
  setVoiceStatus(text, tone = '') {
    this.voiceStatus.textContent = text
    this.voiceStatus.hidden = !text
    if (tone) this.voiceStatus.dataset.tone = tone
    else this.voiceStatus.removeAttribute('data-tone')
  }

  /**
   * 舞台中央的状态浮层。
   * @param {string} text - 文本。
   * @param {string} [tone] - error。
   * @returns {void}
   */
  setStageMessage(text, tone = '') {
    this.stageMessage.textContent = text
    this.stageMessage.hidden = !text
    if (tone) this.stageMessage.dataset.tone = tone
    else this.stageMessage.removeAttribute('data-tone')
  }

  /**
   * 舞台下方的回退说明。
   * @param {string} text - 文本。
   * @param {string} [tone] - warning / error。
   * @returns {void}
   */
  setNote(text, tone = '') {
    this.mediaNote.textContent = text
    if (tone) this.mediaNote.dataset.tone = tone
    else this.mediaNote.removeAttribute('data-tone')
  }

  /**
   * 页面离开角色视图时暂停语音。
   * @returns {void}
   */
  deactivate() {
    this.pauseVoice()
  }

  /** @returns {void} 销毁画布、语音播放器与监听。 */
  destroy() {
    if (this.disposed) return
    this.disposed = true
    this.artToken += 1
    this.voiceToken += 1
    this.observer?.disconnect()
    this.observer = null
    document.removeEventListener('fullscreenchange', this.fullscreenChange)
    this.unregisterMedia?.()
    this.unregisterMedia = null
    this.audio?.pause()
    this.audio?.removeAttribute('src')
    this.host.replaceChildren()
  }
}
