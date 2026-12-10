import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { layoutText, nativeRects } from '../../viewer/app/games/dotabyss/nativeui.js'
import { parseCatalog, parseWindow } from '../../viewer/app/games/dotabyss/dotabyss-catalog.js'
import { clearDotabyssWindowCache, DotabyssPlayer } from '../../viewer/app/games/dotabyss/player.js'

afterEach(clearDotabyssWindowCache)

const SOURCE = { asset_version: 'v1', catalog_hash: 'a'.repeat(64) }

/** @param {object} changes - 覆盖字段。@returns {object} 一行节点。 */
function row(changes) {
  return {
    path: '', name: 'node', active: true,
    anchor: [0, 0, 1, 1], pivot: [0.5, 0.5], position: [0, 0], size: [0, 0],
    scale: [1, 1], rotation: 0, ...changes,
  }
}

/** @param {object} [changes] - 覆盖字段。@returns {object} 字体文档。 */
function font(changes = {}) {
  return {
    size: 30, ascent: 26.4, descent: -3.6, lineHeight: 60, padding: 7,
    width: 4096, height: 4096,
    fill: 'assets/ui/aa/fill.png', outline: 'assets/ui/bb/outline.png',
    glyphs: { 65: [0, 0, 20, 20, 0, 20, 25] }, ...changes,
  }
}

/** @returns {object} 一份形状完整的原生窗口文档。 */
function windowDoc(generation = 'g0001') {
  return {
    schema: 1, game: 'dotabyss', generation,
    source: { ...SOURCE }, source_mode: 'official_cdn',
    format: 'dotabyss-window', version: 1,
    frame: { width: 1920, height: 1080 }, messageHeight: 280.5,
    views: {
      message: [
        row({ path: '', name: 'MessageArea', anchor: [0, 0, 1, 0], pivot: [0.5, 0], size: [0, 280.5] }),
        row({ path: 'Normal', name: 'Normal', size: [0, 2] }),
        row({
          path: 'Normal/Box', name: 'Box', anchor: [0, 0, 1, 0],
          position: [0, 67.37], size: [0, 504.27],
          image: {
            file: 'assets/ui/aa/image.png', name: 'Common_Box_Grad', sliced: true,
            border: [125, 3, 3, 3], preserveAspect: false, opacity: 1,
          },
        }),
        row({
          path: 'Normal/Sample_M_Text', name: 'Sample_M_Text',
          anchor: [0, 1, 0, 1], pivot: [0, 1], position: [247.5, -880.75],
          size: [1428, 165],
          text: {
            value: '', font: 'FOT', size: 36, color: { r: 1, g: 1, b: 1, a: 1 },
            outline: 0.15, outlineColor: { r: 0.1, g: 0.1, b: 0.2, a: 1 },
            horizontal: 1, vertical: 256, spacing: 0,
          },
        }),
      ],
    },
    fonts: { FOT: font() },
  }
}

const EXPECTED = { generation: 'g0001', source: SOURCE }

/** @param {object} [options] - 播放器与请求设置。@returns {DotabyssPlayer} 窄屏窗口文档加载器。 */
function windowPlayer({ generation = 'g0001', sceneBase = `/lib/dotabyss/${generation}/derived`, fetchJson } = {}) {
  const player = Object.create(DotabyssPlayer.prototype)
  Object.assign(player, {
    window: null,
    windowNote: '',
    nativeWindow: false,
    windowPath: 'ui/window.json',
    sceneBase,
    program: { generation, source: SOURCE },
    fetchJson: fetchJson ?? (async () => windowDoc(generation)),
    installClickEffect() {},
  })
  return player
}

test('窗口文档缓存:同一代际连续创建播放器只请求一次', async () => {
  let requests = 0
  const createPlayer = () => windowPlayer({
    fetchJson: async () => { requests += 1; return windowDoc() },
  })

  await createPlayer().loadWindow()
  await createPlayer().loadWindow()

  assert.equal(requests, 1)
})

test('窗口文档缓存:相同 URL 并发请求共享进行中的 Promise', async () => {
  let requests = 0
  const createPlayer = () => windowPlayer({
    fetchJson: async () => { requests += 1; return windowDoc() },
  })

  await Promise.all([createPlayer().loadWindow(), createPlayer().loadWindow()])

  assert.equal(requests, 1)
})

test('窗口文档缓存:不同代际使用独立缓存项', async () => {
  let requests = 0
  const createPlayer = (generation) => windowPlayer({
    generation,
    fetchJson: async () => { requests += 1; return windowDoc(generation) },
  })

  await createPlayer('g0001').loadWindow()
  await createPlayer('g0002').loadWindow()
  await createPlayer('g0001').loadWindow()

  assert.equal(requests, 2)
})

test('窗口文档缓存:首次加载失败后允许下一次重试', async () => {
  let requests = 0
  const retryingPlayer = windowPlayer({
    fetchJson: async () => {
      requests += 1
      if (requests === 1) throw new Error('网络错误')
      return windowDoc()
    },
  })

  await retryingPlayer.loadWindow()
  await windowPlayer({ fetchJson: retryingPlayer.fetchJson }).loadWindow()
  await windowPlayer({ fetchJson: retryingPlayer.fetchJson }).loadWindow()

  assert.equal(requests, 2)
})

test('窗口文档缓存:超过四项时按 FIFO 淘汰最早代际', async () => {
  let requests = 0
  const createPlayer = (generation) => windowPlayer({
    generation,
    fetchJson: async () => { requests += 1; return windowDoc(generation) },
  })

  for (let index = 1; index <= 4; index += 1) {
    await createPlayer(`g${String(index).padStart(4, '0')}`).loadWindow()
  }
  await createPlayer('g0001').loadWindow()
  assert.equal(requests, 4)

  await createPlayer('g0005').loadWindow()
  await createPlayer('g0001').loadWindow()

  assert.equal(requests, 6)
})

test('合法规格:帧尺寸、节点树与字体都保留', () => {
  const parsed = parseWindow(windowDoc(), EXPECTED)
  assert.deepEqual(parsed.frame, { width: 1920, height: 1080 })
  assert.equal(parsed.messageHeight, 280.5)
  assert.equal(parsed.rows.length, 4)
  assert.equal(parsed.rows[2].image.border[0], 125)
  assert.equal(parsed.rows[3].text.size, 36)
  assert.deepEqual(parsed.fonts.FOT.glyphs['65'], [0, 0, 20, 20, 0, 20, 25])
})

test('身份与版本:来源、format、version 任一不符都拒绝', () => {
  const cases = [
    (doc) => { doc.schema = 2 },
    (doc) => { doc.game = 'other' },
    (doc) => { doc.source = { asset_version: 'v2', catalog_hash: 'a'.repeat(64) } },
    (doc) => { doc.source_mode = 'online' },
    (doc) => { doc.format = 'dotabyss-portrait' },
    (doc) => { doc.version = 2 },
  ]
  for (const mutate of cases) {
    const doc = windowDoc()
    mutate(doc)
    assert.throws(() => parseWindow(doc, EXPECTED), undefined, String(mutate))
  }
  assert.throws(() => parseWindow(null, EXPECTED))
  assert.throws(() => parseWindow(windowDoc(), { generation: 'g0001' }))
})

test('原生窗口:来源一致时允许代际号落后', () => {
  assert.deepEqual(parseWindow(windowDoc('g0000'), EXPECTED), parseWindow(windowDoc(), EXPECTED))
})

test('空节点与空字体:没有对话框节点或字体时显式报错', () => {
  const noRows = windowDoc()
  noRows.views.message = []
  assert.throws(() => parseWindow(noRows, EXPECTED), /对话框节点/)

  const noFonts = windowDoc()
  noFonts.fonts = {}
  assert.throws(() => parseWindow(noFonts, EXPECTED), /没有字体/)
})

test('图片字段:负边框、越界透明度与越界路径都拒绝', () => {
  const negative = windowDoc()
  negative.views.message[2].image.border = [-1, 3, 3, 3]
  assert.throws(() => parseWindow(negative, EXPECTED), /不能为负/)

  const opacity = windowDoc()
  opacity.views.message[2].image.opacity = 1.5
  assert.throws(() => parseWindow(opacity, EXPECTED), /0 与 1/)

  const traversal = windowDoc()
  traversal.views.message[2].image.file = '../secret.png'
  assert.throws(() => parseWindow(traversal, EXPECTED))
})

test('文字字段:非正字号、越界颜色都拒绝', () => {
  const tiny = windowDoc()
  tiny.views.message[3].text.size = 0
  assert.throws(() => parseWindow(tiny, EXPECTED), /大于 0/)

  const color = windowDoc()
  color.views.message[3].text.color = { r: 1, g: 1, b: 2, a: 1 }
  assert.throws(() => parseWindow(color, EXPECTED), /0 与 1/)

  const missing = windowDoc()
  missing.views.message[3].text.color = [1, 1, 1, 1]
  assert.throws(() => parseWindow(missing, EXPECTED))
})

test('字形表:键必须是十进制码位,宽高不能为负', () => {
  const badKey = windowDoc()
  badKey.fonts.FOT.glyphs = { x41: [0, 0, 20, 20, 0, 20, 25] }
  assert.throws(() => parseWindow(badKey, EXPECTED), /十进制码位/)

  const badSize = windowDoc()
  badSize.fonts.FOT.glyphs = { 65: [0, 0, -1, 20, 0, 20, 25] }
  assert.throws(() => parseWindow(badSize, EXPECTED), /宽高不能为负/)

  const short = windowDoc()
  short.fonts.FOT.glyphs = { 65: [0, 0, 20] }
  assert.throws(() => parseWindow(short, EXPECTED))
})

/**
 * 按给定节点表算矩形；节点顺序必须是父在子前。
 * @param {object[]} rows - 节点表。
 * @returns {Map<string, object>} 键到矩形。
 */
function rects(rows) {
  const counts = new Map()
  const parents = new Map()
  const keyed = rows.map((item) => {
    const count = counts.get(item.path) ?? 0
    const key = item.path + (count ? '#' + count : '')
    counts.set(item.path, count + 1)
    const parentPath = item.path.includes('/') ? item.path.slice(0, item.path.lastIndexOf('/')) : ''
    const parent = item.path ? parents.get(parentPath) ?? null : null
    parents.set(item.path, key)
    return { ...item, key, parent }
  })
  return nativeRects(keyed)
}

test('nativeRects:贴底窗口与正文框按锚点换算', () => {
  const parsed = parseWindow(windowDoc(), EXPECTED)
  const rectsMap = rects(parsed.rows)
  const root = rectsMap.get('')
  const body = rectsMap.get('Normal/Sample_M_Text')

  // 根节点 0×280.5、轴心在底边：占满宽度并贴住舞台下缘。
  assert.deepEqual(root, { x: 0, y: 799.5, width: 1920, height: 280.5 })
  // 正文框用左上锚点加偏移；它会挂进 Normal 节点内部，所以数值相对父节点。
  assert.equal(body.x, 247.5)
  assert.equal(Math.round(body.y * 100) / 100, 880.75)
  assert.deepEqual([body.width, body.height], [1428, 165])
})

test('nativeRects:父节点尺寸参与换算,累加后底图伸出画面', () => {
  const parsed = parseWindow(windowDoc(), EXPECTED)
  const rectsMap = rects(parsed.rows)
  const normal = rectsMap.get('Normal')
  const box = rectsMap.get('Normal/Box')

  // Normal 的高度由根节点（280.5）决定，而不是设计稿高度。
  assert.equal(normal.height, 282.5)
  // Box 高 504.27、中心在底上 67.37，累加三层后下缘超出 1080，属渐变贴图的正常表现。
  const absolute = rectsMap.get('').y + normal.y + box.y + box.height
  assert.equal(Math.round(absolute * 100) / 100, 1265.76)
  assert.equal(box.height, 504.27)
})

test('layoutText:按宽度折行并累计步进', () => {
  const text = 'AAA'
  const wide = layoutText(text, font(), { size: 36, width: 1000, lineHeight: 64 })
  assert.equal(wide.lines.length, 1)
  assert.equal(wide.lines[0].width, 90)
  assert.equal(wide.width, 90)

  const narrow = layoutText(text, font(), { size: 36, width: 40, lineHeight: 64 })
  assert.equal(narrow.lines.length, 3)
  assert.equal(narrow.height, 2 * 64 + 36)
})

test('layoutText:换行符、空串与缺字形', () => {
  const parsed = parseWindow(windowDoc(), EXPECTED)
  const doc = parsed.fonts.FOT

  const lines = layoutText('A\nA', doc, { size: 36, width: 1000, lineHeight: 64 })
  assert.equal(lines.lines.length, 2)

  // 导出的标签常带尾随换行；它不能多算一行，否则居中文字会被裁掉。
  const trailing = layoutText('BGV\n', doc, { size: 36, width: 1000, lineHeight: 64 })
  assert.equal(trailing.lines.length, 1)
  assert.equal(trailing.height, 36)

  const empty = layoutText('', doc, { size: 36, width: 1000, lineHeight: 64 })
  assert.equal(empty.lines.length, 1)
  assert.equal(empty.height, 36)

  // 图集没有的字形按字体自身尺寸推进，不塌成 0 宽。
  const missing = layoutText('Z', doc, { size: 36, width: 1000, lineHeight: 64 })
  assert.equal(missing.lines[0].width, 36)
  assert.equal(missing.lines[0].glyphs[0].glyph, undefined)
})

test('parseCatalog:ui 字段可缺省也可为相对路径', () => {
  const doc = {
    schema: 1, game: 'dotabyss', generation: 'g0001',
    source: { ...SOURCE }, source_mode: 'official_cdn',
    characters: [], stories: [],
  }
  assert.equal(parseCatalog(doc, EXPECTED).ui, null)
  doc.ui = 'ui/window.json'
  assert.equal(parseCatalog(doc, EXPECTED).ui, 'ui/window.json')
  doc.ui = '../window.json'
  assert.throws(() => parseCatalog(doc, EXPECTED))
})

/** @param {object} [changes] - 覆盖的层字段。@returns {object} 点击特效文档。 */
function clickDoc(changes = {}) {
  return {
    duration: 0.8,
    pixelsPerUnit: 108,
    layers: [{
      name: 'DotL03', file: 'assets/ui/click/DotL03.png',
      delay: 0.05, lifetime: 0.5, size: 0.4, scale: -2.58, rotation: 0.785,
      count: 30, sizeCurve: {}, color: {}, fade: {},
      shape: { m_Scale: { x: 1, y: 1, z: 1 } },
      ...changes,
    }],
  }
}

test('点击特效:合法层保留,计数夹到 1–50,路径按段编码', () => {
  const doc = windowDoc()
  doc.click = clickDoc()
  const click = parseWindow(doc, EXPECTED).click
  assert.equal(click.duration, 0.8)
  assert.equal(click.pixelsPerUnit, 108)
  assert.equal(click.layers[0].file, 'assets/ui/click/DotL03.png')
  assert.equal(click.layers[0].count, 30)
  assert.equal(click.layers[0].scale, -2.58)

  doc.click = clickDoc({ count: 999 })
  assert.equal(parseWindow(doc, EXPECTED).click.layers[0].count, 50)
  doc.click = clickDoc({ count: 0 })
  assert.equal(parseWindow(doc, EXPECTED).click.layers[0].count, 1)
})

test('点击特效:缺字段为 null,坏层逐层丢弃,全坏也不连累窗口', () => {
  const doc = windowDoc()
  assert.equal(parseWindow(doc, EXPECTED).click, null)

  doc.click = clickDoc({ lifetime: 0 })
  assert.equal(parseWindow(doc, EXPECTED).click, null)

  doc.click = clickDoc({ file: '../escape.png' })
  assert.equal(parseWindow(doc, EXPECTED).click, null)

  doc.click = clickDoc()
  doc.click.layers.push({ file: 'assets/ui/click/ok.png', delay: 0, lifetime: 0.5, size: 0.2, scale: 1, rotation: 0, count: 2 })
  const click = parseWindow(doc, EXPECTED).click
  assert.equal(click.layers.length, 1)
  assert.equal(click.layers[0].name, 'DotL03')

  doc.click = { duration: -1, pixelsPerUnit: 108, layers: [] }
  assert.equal(parseWindow(doc, EXPECTED).click, null)
})
