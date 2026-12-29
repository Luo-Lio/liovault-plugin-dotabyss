/**
 * 原生界面：按派生目录里的 `ui/window.json` 摆放 DOTABYSS 自己的窗口。
 *
 * 参考实现的窗口是一棵 Unity UI 节点树：每层给定锚点、轴心、偏移与尺寸，图片
 * 用九宫格拉伸，文字用 TMP 的 SDF 图集逐字贴。这里保留同一套算法，但换成
 * 无构建的 DOM + canvas：节点用绝对定位，图片用 `border-image` 画九宫格，
 * 文字画进 canvas（图集里没有的字符退回系统字体）。
 *
 * 三层分工：
 *
 * - :class:`GlyphPainter` 只管字体遮罩与画字，多个视图共用；
 * - :class:`NativeView` 是通用视图（菜单、弹窗、气泡都用它）；
 * - :class:`NativeWindow` 在通用视图上补对话框语义（成人版、说话人、正文）。
 *
 * 坐标一律是设计稿单位（1920×1080），换算成像素靠 `--dotabyss-unit`。
 *
 * @module viewer/app/games/dotabyss/nativeui
 */

/** 单位换算：Unity 的 y 轴向上，CSS 的 y 轴向下；两者都在这里收口。 */
const px = (value) => `calc(${value} * var(--dotabyss-unit))`

/**
 * 给每一行补上稳定的键与父键。
 *
 * Unity 允许同名兄弟（跳过按钮的两块装饰都叫 `Deco`），路径只能当查询别名，
 * 每个实际节点仍需独立键。
 * @param {object[]} rows - 扁平节点表。
 * @returns {object[]} 补了 `key`/`parent` 的副本。
 */
function keyedRows(rows) {
  const counts = new Map()
  const parents = new Map()
  return rows.map((row) => {
    const count = counts.get(row.path) ?? 0
    const key = row.path + (count ? '#' + count : '')
    counts.set(row.path, count + 1)
    const parentPath = row.path ? (row.path.includes('/') ? row.path.slice(0, row.path.lastIndexOf('/')) : '') : null
    const parent = row.path ? (parents.get(parentPath) ?? null) : null
    parents.set(row.path, key)
    return { ...row, key, parent }
  })
}

/**
 * 计算每个节点在舞台里的矩形（设计稿单位）。
 * @param {object[]} rows - 带 `key`/`parent` 的节点表。
 * @param {number} width - 舞台宽。
 * @param {number} height - 舞台高。
 * @returns {Map<string, {x: number, y: number, width: number, height: number}>} 键到矩形。
 */
export function nativeRects(rows, width = 1920, height = 1080) {
  const rects = new Map()
  for (const row of rows) {
    const parent = row.parent === null ? null : rects.get(row.parent)
    const parentWidth = parent?.width ?? width
    const parentHeight = parent?.height ?? height
    const [ax, ay, bx, by] = row.anchor
    const [pivotX, pivotY] = row.pivot
    const ownWidth = Math.max(0, parentWidth * (bx - ax) + row.size[0])
    const ownHeight = Math.max(0, parentHeight * (by - ay) + row.size[1])
    rects.set(row.key, {
      x: parentWidth * (ax + (bx - ax) * pivotX) + row.position[0] - ownWidth * pivotX,
      y: parentHeight - (parentHeight * (ay + (by - ay) * pivotY) + row.position[1]) - ownHeight * (1 - pivotY),
      width: ownWidth,
      height: ownHeight,
    })
  }
  return rects
}

/**
 * 按 TMP 的度量把文本排成行。
 * @param {string} value - 文本。
 * @param {object} font - 字体文档。
 * @param {{size?: number, width?: number, lineHeight?: number, spacing?: number}} [options] - 排版参数。
 * @returns {{lines: {glyphs: object[], width: number}[], scale: number, lineHeight: number, width: number, height: number}} 排版结果。
 */
export function layoutText(value, font, { size = 36, width = 1400, lineHeight = size * 1.5, spacing = 0 } = {}) {
  const scale = size / (font?.size || size)
  const lines = [{ glyphs: [], width: 0 }]
  // 导出的 TMP 标签常带一个尾随换行（如 "BGV\n"）；它会在居中排版里多出一整行
  // 高度，把字形推到负 y 被画布裁掉。只去掉末尾换行，正文中的换行保留。
  const text = String(value).replace(/\r/gu, '').replace(/\n+$/u, '')
  for (const char of text) {
    if (char === '\n') {
      lines.push({ glyphs: [], width: 0 })
      continue
    }
    const glyph = font?.glyphs?.[char.codePointAt(0)]
    const advance = (glyph?.[6] ?? font?.size ?? size) * scale + spacing
    let line = lines[lines.length - 1]
    if (line.glyphs.length && line.width + advance > width) {
      line = { glyphs: [], width: 0 }
      lines.push(line)
    }
    line.glyphs.push({ char, glyph, x: line.width })
    line.width += advance
  }
  return {
    lines,
    scale,
    lineHeight,
    width: Math.min(width, Math.max(0, ...lines.map((line) => line.width))),
    height: Math.max(size, (lines.length - 1) * lineHeight + size),
  }
}

/** 正文行高与字号的比例：实测正文 36 号、行高 64。 */
const LINE_HEIGHT_RATIO = 64 / 36
/** 描边缺省色；文档没给描边色时用它。 */
const DARK_OUTLINE = { r: 0.02, g: 0.02, b: 0.05, a: 1 }

/** @param {{r:number,g:number,b:number}} color - 归一化颜色。@param {number} alpha - 透明度。@returns {string} CSS 颜色。 */
function rgba(color, alpha = 1) {
  return `rgba(${Math.round(color.r * 255)},${Math.round(color.g * 255)},${Math.round(color.b * 255)},${alpha})`
}

/**
 * 字体遮罩与文字绘制。
 *
 * 一张字体文档对应一对遮罩（填充、描边）；遮罩异步载入，载入完成后通知所有
 * 挂在上面的视图重画。图集没有的字形退回系统字体，不让整句消失。
 */
export class GlyphPainter {
  /**
   * @param {(path: string) => string} asset - 代际相对路径转同源地址。
   * @param {object} fonts - 字体名到字体文档。
   */
  constructor(asset, fonts = {}) {
    this.asset = asset
    this.fonts = fonts
    this.masks = new Map()
    this.listeners = new Set()
  }

  /**
   * 取字体文档；名字对不上时退回第一个字体。
   * @param {string|null} name - 字体名。
   * @returns {object|null} 字体文档。
   */
  fontFor(name) {
    return this.fonts[name] ?? Object.values(this.fonts)[0] ?? null
  }

  /**
   * 注册一个「遮罩就绪」回调。
   * @param {Function} callback - 重画函数。
   * @returns {void}
   */
  onReady(callback) {
    this.listeners.add(callback)
  }

  /**
   * 注销回调，避免视图销毁后还被字体加载回调触发。
   * @param {Function} callback - 重画函数。
   * @returns {void}
   */
  offReady(callback) {
    this.listeners.delete(callback)
  }

  /**
   * 取字体遮罩图。
   *
   * 返回 `null` 有两种情况：还在加载、或加载失败。两者都不该每次调用都重新
   * 建 Image，所以用状态表区分：加载中直接返回，失败就永久退回系统字。
   * @param {object} font - 字体文档。
   * @returns {{fill: HTMLImageElement, outline: HTMLImageElement}|null} 遮罩。
   */
  masksFor(font) {
    const state = this.masks.get(font)
    if (state?.failed) return null
    if (state?.fill?.naturalWidth && state?.outline?.naturalWidth) return state
    if (state) return null
    const entry = { fill: null, outline: null }
    this.masks.set(font, entry)
    const load = (name, path) => new Promise((resolve, reject) => {
      const image = new Image()
      image.decoding = 'async'
      image.alt = ''
      image.addEventListener('load', () => resolve(image), { once: true })
      image.addEventListener('error', () => reject(new Error(`字形素材读取失败:${path}`)), { once: true })
      image.src = this.asset(path)
      entry[name] = image
    })
    Promise.all([load('fill', font.fill), load('outline', font.outline)])
      .then(() => {
        for (const callback of [...this.listeners]) callback()
      })
      // 读不到字形遮罩时保留系统字：调用方不会加 `.dotabyss-bitmap-text`，
      // 节点里的原文因此照常显示，不静默变成空白。
      .catch(() => {
        entry.failed = true
        this.masks.set(font, { failed: true })
      })
    return null
  }

  /**
   * 把一段文字画进一个元素。
   *
   * 图集里的字符按字形矩形贴图并着色；图集没有的字符退回系统字体。字号与
   * 画布都用设计稿单位，外层再用 `--dotabyss-unit` 缩放，因此只有一层换算。
   * @param {HTMLElement} element - 承载文字的节点。
   * @param {string} value - 文本。
   * @param {object|null} font - 字体文档。
   * @param {object} style - 文字样式（字号、颜色、对齐、描边）。
   * @param {number} width - 可用宽度（设计稿单位）。
   * @param {number} height - 可用高度（设计稿单位）。
   * @returns {void}
   */
  paint(element, value, font, style, width, height) {
    element.classList.remove('dotabyss-bitmap-text')
    element.replaceChildren()
    const text = String(value ?? '')
    element.textContent = text
    if (!font || !text || !(width > 0) || !(height > 0)) return
    const useSystem = this.hasMissingGlyph(text, font)
    const masks = useSystem ? null : this.masksFor(font)
    if (!useSystem && !masks) return
    const canvas = element.ownerDocument.createElement('canvas')
    canvas.className = 'dotabyss-glyphs'
    canvas.setAttribute('aria-hidden', 'true')
    canvas.width = Math.max(1, Math.ceil(width))
    canvas.height = Math.max(1, Math.ceil(height))
    const context = canvas.getContext('2d')
    if (!context) return
    const drawn = useSystem
      ? this.drawSystem(context, text, font, style, { width, height }, this.fontFamily(element))
      : this.draw(context, text, font, style, masks, { width, height })
    if (!drawn) return
    // 位图字画好后把文本节点自己的字色收掉，否则浏览器会再叠一层系统字。
    element.classList.add('dotabyss-bitmap-text')
    element.append(canvas)
  }

  /**
   * 文本里是否有字体图集覆盖不到的字。
   *
   * 原版字体图集只收日文原文；汉化后的中文混进系统字回退会与图集字形
   * 呈现两种字体。只要缺一个字，整段改走系统字体，保证一段文字字形统一。
   * @param {string} text - 待绘制文本。
   * @param {object} font - 字体文档。
   * @returns {boolean} 是否有缺字。
   */
  hasMissingGlyph(text, font) {
    const glyphs = font?.glyphs
    if (!glyphs || typeof glyphs !== 'object') return true
    for (const char of String(text ?? '')) {
      if (char === '\n' || char === '\r') continue
      if (!Object.prototype.hasOwnProperty.call(glyphs, String(char.codePointAt(0)))) return true
    }
    return false
  }

  /**
   * 取承载元素的字体族，与页面外壳的中文字体保持一致。
   * @param {HTMLElement} element - 承载文字的节点。
   * @returns {string} CSS font-family 列表。
   */
  fontFamily(element) {
    const view = element?.ownerDocument?.defaultView
    if (view && typeof view.getComputedStyle === 'function') {
      try {
        const family = view.getComputedStyle(element).fontFamily
        if (family) return family
      } catch {
        // 读不到计算样式时退回固定字体栈，不影响绘制。
      }
    }
    return '"Noto Sans SC", "PingFang SC", "Microsoft YaHei UI", "Microsoft YaHei", "Yu Gothic UI", "Yu Gothic", "Meiryo", "Hiragino Sans GB", system-ui, sans-serif'
  }

  /**
   * 整段用系统字体排版并绘制。
   *
   * 字体图集缺字时不能逐字混排：图集字与系统字的字宽、字形都不同。这里按
   * 系统字体实测宽度重新断行，描边与正文分两遍画，位置与对齐沿用 TMP 样式。
   * @param {CanvasRenderingContext2D} context - 目标上下文。
   * @param {string} text - 文本。
   * @param {object} font - 字体文档（取字号与行高基准）。
   * @param {object} style - 文字样式。
   * @param {{width: number, height: number}} box - 可用区域。
   * @param {string} family - 系统字体族。
   * @returns {boolean} 是否画上了字。
   */
  drawSystem(context, text, font, style, { width, height }, family) {
    const size = style.size || font.size || 36
    const lineHeight = style.lineHeight || size * LINE_HEIGHT_RATIO
    const spacing = style.spacing || 0
    const fontSpec = `${size}px ${family}`
    context.font = fontSpec
    const lines = [{ chars: [], width: 0 }]
    const clean = String(text).replace(/\r/gu, '')
    for (const char of clean) {
      if (char === '\n') {
        lines.push({ chars: [], width: 0 })
        continue
      }
      const advance = context.measureText(char).width + spacing
      let line = lines[lines.length - 1]
      if (line.chars.length && line.width + advance > width) {
        line = { chars: [], width: 0 }
        lines.push(line)
      }
      line.chars.push({ char, x: line.width })
      line.width += advance
    }
    const layoutHeight = Math.max(size, (lines.length - 1) * lineHeight + size)
    const top = style.vertical === 512
      ? (height - layoutHeight) / 2
      : style.vertical === 1024 ? height - layoutHeight : 0
    const fontSize = Number(font.size) > 0 ? Number(font.size) : size
    const ascent = Number.isFinite(Number(font.ascent)) ? Number(font.ascent) * (size / fontSize) : size * 0.8
    const paintPass = (outline, color) => {
      context.font = fontSpec
      context.textBaseline = 'alphabetic'
      context.textAlign = 'left'
      context.lineJoin = 'round'
      context.lineWidth = size * 0.12
      context.strokeStyle = color
      context.fillStyle = color
      for (const [lineIndex, line] of lines.entries()) {
        const left = style.horizontal === 2
          ? (width - line.width) / 2
          : style.horizontal === 4 ? width - line.width : 0
        const baseline = top + lineIndex * lineHeight + ascent
        for (const item of line.chars) {
          if (outline) context.strokeText(item.char, left + item.x, baseline)
          else context.fillText(item.char, left + item.x, baseline)
        }
      }
    }
    if (style.outline) paintPass(true, rgba(style.outlineColor ?? DARK_OUTLINE, style.outlineColor?.a ?? 1))
    paintPass(false, rgba(style.color ?? { r: 1, g: 1, b: 1, a: 1 }, style.color?.a ?? 1))
    return true
  }

  /**
   * 把文字画进 canvas。
   *
   * 先按样式把字形贴到临时画布，再用 `source-in` 一次性着色：填充与描边各画
   * 一遍，描边先落，正文压在上面。
   * @param {CanvasRenderingContext2D} context - 目标上下文。
   * @param {string} value - 文本。
   * @param {object} font - 字体文档。
   * @param {object} style - 文字样式。
   * @param {{fill: Image, outline: Image}} masks - 字形遮罩。
   * @param {{width: number, height: number}} box - 可用区域。
   * @returns {boolean} 是否画上了字。
   */
  draw(context, value, font, style, masks, { width, height }) {
    const size = style.size || font.size || 36
    const layout = layoutText(value, font, {
      size,
      width,
      lineHeight: style.lineHeight || size * LINE_HEIGHT_RATIO,
      spacing: style.spacing || 0,
    })
    const top = style.vertical === 512
      ? (height - layout.height) / 2
      : style.vertical === 1024 ? height - layout.height : 0
    const draw = (outline, tint) => {
      const ink = context.canvas.ownerDocument.createElement('canvas')
      ink.width = context.canvas.width
      ink.height = context.canvas.height
      const ctx = ink.getContext('2d')
      if (!ctx) return
      for (const [lineIndex, line] of layout.lines.entries()) {
        const left = style.horizontal === 2
          ? (width - line.width) / 2
          : style.horizontal === 4 ? width - line.width : 0
        for (const { char, glyph, x } of line.glyphs) {
          const baseline = top + lineIndex * layout.lineHeight + font.ascent * layout.scale
          if (!glyph) {
            this.drawFallback(ctx, char, size, left + x, baseline, outline, tint)
            continue
          }
          if (!glyph[2] || !glyph[3]) continue
          const [gx, gy, gw, gh, bx, by] = glyph
          const padding = font.padding
          const scale = layout.scale
          ctx.drawImage(
            outline ? masks.outline : masks.fill,
            gx - padding, font.height - gy - gh - padding, gw + 2 * padding, gh + 2 * padding,
            left + x + (bx - padding) * scale,
            top + lineIndex * layout.lineHeight + (font.ascent - by - padding) * scale,
            (gw + 2 * padding) * scale,
            (gh + 2 * padding) * scale,
          )
        }
      }
      ctx.globalCompositeOperation = 'source-in'
      ctx.fillStyle = tint
      ctx.fillRect(0, 0, ink.width, ink.height)
      context.drawImage(ink, 0, 0)
    }
    if (style.outline) draw(true, rgba(style.outlineColor ?? DARK_OUTLINE, style.outlineColor?.a ?? 1))
    draw(false, rgba(style.color ?? { r: 1, g: 1, b: 1, a: 1 }, style.color?.a ?? 1))
    return true
  }

  /**
   * 用系统字体补一个图集里没有的字符。
   * @param {CanvasRenderingContext2D} ctx - 上下文。
   * @param {string} char - 字符。
   * @param {number} size - 字号（像素）。
   * @param {number} x - 左边界。
   * @param {number} baseline - 基线。
   * @param {boolean} stroke - 是否画描边。
   * @param {string|null} tint - 描边颜色。
   * @returns {void}
   */
  drawFallback(ctx, char, size, x, baseline, stroke, tint) {
    ctx.font = `${size}px "Microsoft YaHei UI", "Microsoft YaHei", "PingFang SC", "Hiragino Sans GB", "Noto Sans SC", "Yu Gothic", Meiryo, sans-serif`
    ctx.textBaseline = 'alphabetic'
    if (stroke) {
      ctx.lineWidth = size * 0.12
      ctx.lineJoin = 'round'
      ctx.strokeStyle = tint ?? 'rgba(0,0,0,1)'
      ctx.strokeText(char, x, baseline)
    } else {
      ctx.fillStyle = 'rgba(255,255,255,1)'
      ctx.fillText(char, x, baseline)
    }
  }
}

/**
 * 通用原生视图：把一屏节点表摆成 DOM。
 */
export class NativeView {
  /**
   * @param {HTMLElement} host - 承载视图的元素。
   * @param {object[]} rows - 节点表（`window.json` 的一屏）。
   * @param {object} options - 构造参数。
   * @param {(path: string) => string} options.asset - 路径转地址。
   * @param {object} [options.fonts] - 字体名到字体文档。
   * @param {number} [options.width=1920] - 视图宽（设计稿单位）。
   * @param {number} [options.height=1080] - 视图高（设计稿单位）。
   * @param {GlyphPainter} [options.painter] - 共用画笔；缺省按字体新建。
   * @param {string} [options.className='dotabyss-native-view'] - 节点类名。
   */
  constructor(host, rows, {
    asset,
    fonts = {},
    width = 1920,
    height = 1080,
    painter = null,
    className = 'dotabyss-native-view',
  }) {
    this.host = host
    this.asset = asset
    this.fonts = fonts
    this.width = width
    this.height = height
    this.painter = painter ?? new GlyphPainter(asset, fonts)
    this.nodes = new Map()
    this.ownerDocument = host.ownerDocument
    this.layer = this.ownerDocument.createElement('div')
    this.layer.className = className
    host.append(this.layer)
    // 行数据是文档的一部分，改动（setRect/setText）必须落在副本上，否则同一份
    // 文档被两次打开时会互相污染。
    this.rows = keyedRows(rows).map((row) => ({
      ...row,
      anchor: [...row.anchor],
      position: [...row.position],
      size: [...row.size],
    }))
    this.repaint = () => this.layout()
    this.painter.onReady(this.repaint)
    this.build()
  }

  /** @returns {void} 建节点并做第一次布局。 */
  build() {
    const doc = this.ownerDocument
    for (const row of this.rows) {
      const el = doc.createElement('div')
      el.className = 'dotabyss-native-node'
      el.dataset.nativePath = row.path
      el.hidden = !row.active
      if (row.clip) el.style.overflow = 'hidden'
      let graphic = null
      if (row.image) {
        graphic = doc.createElement('div')
        graphic.className = 'dotabyss-native-image'
        this.applyImage(graphic, row.image)
        el.append(graphic)
      }
      let textNode = null
      if (row.text) {
        textNode = doc.createElement('span')
        textNode.className = 'dotabyss-native-text'
        el.append(textNode)
      }
      const parent = row.parent === null ? null : this.nodes.get(row.parent)?.el
      ;(parent ?? this.layer).append(el)
      // 图片自带的透明度是 Unity 顶点色的 alpha，播放层调窗口透明度时要在它
      // 之上相乘，不能覆盖，否则会画出参考实现里那种发白的错误底色。
      const baseOpacity = row.image ? row.image.opacity ?? 1 : 1
      if (graphic) graphic.style.opacity = String(baseOpacity)
      this.nodes.set(row.key, { el, graphic, text: textNode, row, baseOpacity })
    }
    this.layout()
  }

  /**
   * 给一个图片层套用九宫格或拉伸背景。
   * @param {HTMLElement} graphic - 图片元素。
   * @param {object} image - 行里的图片字段。
   * @returns {void}
   */
  applyImage(graphic, image) {
    const url = `url("${this.asset(image.file)}")`
    if (image.sliced && image.border.some((value) => value > 0)) {
      graphic.style.borderImageSource = url
      graphic.style.borderImageSlice = image.border.join(' ') + ' fill'
      graphic.style.borderWidth = image.border.map(px).join(' ')
      graphic.style.borderStyle = 'solid'
      graphic.style.borderColor = 'transparent'
    } else {
      graphic.style.backgroundImage = url
      graphic.style.backgroundSize = image.preserveAspect ? 'contain' : '100% 100%'
    }
  }

  /** @returns {void} 按文档几何摆放所有节点。 */
  layout() {
    const rects = nativeRects(this.rows, this.width, this.height)
    for (const [key, value] of this.nodes) {
      const { el, row } = value
      const rect = rects.get(key)
      value.rect = rect
      Object.assign(el.style, {
        left: px(rect.x),
        top: px(rect.y),
        width: px(rect.width),
        height: px(rect.height),
        transformOrigin: `${row.pivot[0] * 100}% ${(1 - row.pivot[1]) * 100}%`,
        transform: `rotate(${row.rotation || 0}deg) scale(${row.scale[0]},${row.scale[1]})`,
      })
      if (value.text && row.text) this.paint(key, row.text.value, row.text)
    }
  }

  /**
   * 把路径解析成带重复计数的键；`#n` 直接当键用。
   * @param {string} path - 节点路径。
   * @returns {string} 键。
   */
  resolve(path) {
    return this.nodes.has(path) ? path : [...this.nodes.keys()].find((key) => key.split('#')[0] === path) ?? path
  }

  /**
   * 取节点元素。
   * @param {string} path - 节点路径。
   * @returns {HTMLElement|null} 元素。
   */
  get(path) {
    return this.nodes.get(this.resolve(path))?.el ?? null
  }

  /**
   * 按纯文字路径显示或隐藏节点。
   * @param {string} path - 节点路径。
   * @param {boolean} [visible=true] - 是否显示。
   * @returns {void}
   */
  show(path, visible = true) {
    const el = this.get(path)
    if (el) el.hidden = !visible
  }

  /**
   * 改一个节点的矩形；常用于按内容重排气泡。
   * @param {string} path - 节点路径。
   * @param {object} changes - 覆盖字段（`anchor`/`position`/`size`/`pivot`）。
   * @returns {void}
   */
  setRect(path, changes) {
    const value = this.nodes.get(this.resolve(path))
    if (!value) return
    Object.assign(value.row, changes)
    this.layout()
  }

  /**
   * 写入文字；样式按字段覆盖。
   * @param {string} path - 节点路径。
   * @param {string} text - 文本。
   * @param {object} [style] - 覆盖的文字样式。
   * @returns {void}
   */
  setText(path, text, style) {
    const value = this.nodes.get(this.resolve(path))
    if (!value?.text) return
    value.row.text = { ...value.row.text, ...style, value: String(text) }
    this.paint(value.row.key, value.row.text.value, value.row.text)
  }

  /**
   * 换一张图片（气泡头像）。
   * @param {string} path - 节点路径。
   * @param {string} file - 代际相对路径。
   * @returns {void}
   */
  setImage(path, file) {
    const graphic = this.get(path)?.querySelector(':scope > .dotabyss-native-image')
    if (!graphic) return
    graphic.style.borderImageSource = 'none'
    graphic.style.borderWidth = '0'
    graphic.style.backgroundImage = `url("${this.asset(file)}")`
    graphic.style.backgroundSize = '100% 100%'
  }

  /**
   * 调一个图片层的透明度。
   * @param {string} path - 节点路径。
   * @param {number} value - 0–1。
   * @returns {void}
   */
  setOpacity(path, value) {
    const graphic = this.get(path)?.querySelector(':scope > .dotabyss-native-image')
    if (graphic) graphic.style.opacity = String(value)
  }

  /**
   * 把一个节点做成按钮。
   * @param {string} path - 节点路径。
   * @param {string} label - 无障碍名称。
   * @param {Function} action - 点击回调。
   * @returns {HTMLElement} 按钮元素。
   */
  bind(path, label, action) {
    const el = this.get(path)
    if (!el) throw new Error('原版窗口缺少控件：' + path)
    el.tabIndex = 0
    el.setAttribute('role', 'button')
    el.setAttribute('aria-label', label)
    el.classList.add('dotabyss-native-button')
    el.addEventListener('click', (event) => {
      event.stopPropagation()
      if (el.getAttribute('aria-disabled') !== 'true') action(event)
    })
    el.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.code === 'Space') {
        event.preventDefault()
        event.stopPropagation()
        el.click()
      }
    })
    return el
  }

  /**
   * 把一个节点画上去。
   * @param {string} key - 节点键。
   * @param {string} value - 文本。
   * @param {object} style - 文字样式。
   * @returns {void}
   */
  paint(key, value, style) {
    const node = this.nodes.get(key)
    if (!node?.text || !node.rect) return
    this.painter.paint(node.text, value, this.painter.fontFor(style.font), style, node.rect.width, node.rect.height)
  }

  /** @returns {void} 重画所有文字（字体遮罩载入后调用）。 */
  paintAll() {
    for (const [key, value] of this.nodes) {
      if (value.text && value.row.text) this.paint(key, value.row.text.value, value.row.text)
    }
  }

  /** @returns {void} 卸载视图。 */
  destroy() {
    this.painter.offReady(this.repaint)
    this.layer.remove()
    this.nodes.clear()
  }
}

/**
 * 原生对话框渲染器。
 *
 * 在 :class:`NativeView` 上补对话框语义：成人版/全年龄版切换、说话人、
 * 正文、等待点击的箭头与整体透明度。
 */
export class NativeWindow extends NativeView {
  /**
   * @param {HTMLElement} host - 舞台元素；窗口挂在这里，随 `--dotabyss-unit` 缩放。
   * @param {object} doc - `parseWindow` 的白名单文档。
   * @param {{asset: (path: string) => string}} options - 相对路径转同源地址。
   */
  constructor(host, doc, { asset }) {
    super(host, doc.rows, {
      asset,
      fonts: doc.fonts,
      width: doc.frame.width,
      height: doc.frame.height,
      className: 'dotabyss-native-message',
    })
    this.doc = doc
    this.adult = false
    this.visible = false
    this.marker = false
    this.text = ''
    this.speaker = ''
    this.layer.hidden = true
    this.layer.setAttribute('aria-hidden', 'true')
    this.liftAdultName()
    this.layout()
  }

  /**
   * 把成人版的名字框上移，避免和正文首行叠在一起。
   *
   * R18 的名字框比正文框高，TMP 在框内垂直居中，导致名字下缘压到正文首行。
   * 参考实现按「名字实际文字底边 + 12」上移，这里用同一口径。
   * @returns {void}
   */
  liftAdultName() {
    const name = this.nodes.get(this.resolve('R18/TextName'))
    const body = this.nodes.get(this.resolve('R18/Sample_M_Text'))
    if (!name?.rect || !body?.rect || !name.row.text) return
    const textHeight = Math.min(name.rect.height, name.row.text.size)
    const textTop = (name.rect.height - textHeight) / 2
    // 正数表示名字压住正文，需要上移同样的量。
    const lift = name.rect.y + textTop + textHeight + 12 - body.rect.y
    if (lift <= 0) return
    name.row.position = [name.row.position[0], name.row.position[1] + lift]
  }

  /**
   * 切换全年龄/成人窗口。
   * @param {boolean} adult - 是否成人版。
   * @returns {void}
   */
  setAdult(adult) {
    this.adult = Boolean(adult)
    this.show('Normal', !this.adult)
    this.show('R18', this.adult)
    // Unity 在运行时才生成正文对象，场景里留给它的是未激活的占位矩形。
    this.show('Normal/Sample_M_Text')
    this.show('R18/Sample_M_Text')
  }

  /**
   * 显示窗口并写入一句对白。
   * @param {{speaker?: string, text?: string}} line - 说话人与正文。
   * @returns {void}
   */
  showLine({ speaker = '', text = '' }) {
    this.layer.hidden = false
    this.visible = true
    this.setSpeaker(speaker)
    this.setBody(text)
  }

  /**
   * 设置说话人；空串即隐藏名字。
   * @param {string} value - 说话人。
   * @returns {void}
   */
  setSpeaker(value) {
    this.speaker = String(value ?? '')
    this.setText((this.adult ? 'R18' : 'Normal') + '/TextName', this.speaker)
  }

  /**
   * 设置正文（逐字显示时会反复调用）。
   * @param {string} value - 正文。
   * @returns {void}
   */
  setBody(value) {
    this.text = String(value ?? '')
    this.setText((this.adult ? 'R18' : 'Normal') + '/Sample_M_Text', this.text)
  }

  /**
   * 显示或隐藏等待点击的箭头。
   * @param {boolean} value - 是否显示。
   * @returns {void}
   */
  setMarker(value) {
    this.marker = Boolean(value)
    this.show('Icon_NovelMarker', this.marker)
  }

  /**
   * 调整窗口底色透明度；`0` 到 `1`。
   * @param {number} value - 透明度。
   * @returns {void}
   */
  setOpacity(value) {
    const level = Math.max(0, Math.min(1, Number(value) || 0))
    for (const prefix of ['Normal', 'R18']) {
      const node = this.nodes.get(this.resolve(prefix + '/Box'))
      if (node?.graphic) node.graphic.style.opacity = String(node.baseOpacity * level)
    }
  }

  /** @returns {void} 隐藏窗口。 */
  hide() {
    this.layer.hidden = true
    this.visible = false
  }

  /** @returns {void} 清空文字。 */
  clear() {
    this.text = ''
    this.speaker = ''
    this.setSpeaker('')
    this.setBody('')
  }
}
