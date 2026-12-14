import assert from 'node:assert/strict'
import test from 'node:test'
import {
  CharacterGallery,
  DEFAULT_FACE,
  MAX_ZOOM,
  MIN_ZOOM,
  artPlacement,
  clampPan,
  clampZoom,
  contentBounds,
  faceLabel,
  faceLayerName,
  faceOptions,
  fitScale,
  initialFace,
  layerVisible,
  mediaErrorText,
  panForZoom,
  portraitEntries,
  sortedSkins,
} from '../../viewer/app/games/dotabyss/character-gallery.js'

/** @param {string} name - 层路径。 @param {boolean} [active] - 初始显隐。 @returns {object} 场景层。 */
function layer(name, active = false) {
  return { name, active, file: 'a.png', x: 0, y: 0, width: 10, height: 10, order: 0 }
}

test('表情:从 FaceContent 层提取并去重,闭眼层不算新表情', () => {
  const scene = {
    layers: [
      layer('StandZoomPos/Pose/Body', true),
      layer('StandZoomPos/Pose/Body/FaceContent/Normal', true),
      layer('StandZoomPos/Pose/Body/FaceContent/Normal/Closed'),
      layer('StandZoomPos/Pose/Body/FaceContent/Happy'),
      layer('StandZoomPos/Pose/Body/FaceContent/Happy/Closed'),
      layer('StandZoomPos/Pose1/Body/FaceContent/Anger'),
    ],
  }
  assert.deepEqual(faceOptions(scene), ['Normal', 'Happy', 'Anger'])
  assert.equal(faceLayerName('.../FaceContent/Unique01'), 'Unique01')
  assert.equal(faceLayerName('.../Pose/Body'), null)
  assert.deepEqual(faceOptions(null), [])
})

test('表情:初始值取第一条激活的非闭眼表情层', () => {
  const scene = {
    layers: [
      layer('.../FaceContent/Happy'),
      layer('.../FaceContent/Normal', true),
      layer('.../FaceContent/Normal/Closed', true),
    ],
  }
  assert.equal(initialFace(scene), 'Normal')
  assert.equal(initialFace({ layers: [layer('.../FaceContent/Normal/Closed', true)] }), DEFAULT_FACE)
  assert.equal(initialFace(null), DEFAULT_FACE)
})

test('图层显隐:与 scene.js 同规则,表情层忽略 active,姿势只留 0 与无编号层', () => {
  assert.equal(layerVisible(layer('.../Pose/Body', true)), true)
  assert.equal(layerVisible(layer('.../Pose/Body', false)), false)
  assert.equal(layerVisible(layer('.../FaceContent/Normal', false), { face: 'Normal' }), true)
  assert.equal(layerVisible(layer('.../FaceContent/Normal', true), { face: '' }), false)
  assert.equal(layerVisible(layer('.../FaceContent/Happy', true), { face: 'Normal' }), false)
  assert.equal(layerVisible(layer('.../FaceContent/Normal/Closed', true), { face: 'Normal' }), false)
  assert.equal(layerVisible(layer('.../Pose1/Body', true), { face: DEFAULT_FACE, pose: 0 }), false)
  assert.equal(layerVisible(layer('.../Pose2/FaceContent/Happy', true), { face: 'Happy', pose: 0 }), false)
  assert.equal(layerVisible(layer('.../Pose/Body', true)), true)
})

test('表情名:登记项翻中文,Unique 编号与未知名字原样保留信息', () => {
  assert.equal(faceLabel('Normal'), '平静')
  assert.equal(faceLabel('Cry'), '哭')
  assert.equal(faceLabel('Unique01'), '特殊 1')
  assert.equal(faceLabel('Unique12'), '特殊 12')
  assert.equal(faceLabel('Mystery'), 'Mystery')
  assert.equal(faceLabel(undefined), '')
})

test('缩放:等比贴合、边界与过滤非法值', () => {
  assert.equal(fitScale(400, 800, 200, 200), 0.25)
  assert.equal(fitScale(800, 400, 200, 200), 0.25)
  assert.equal(fitScale(400, 800, 200, 600), 0.5)
  assert.equal(fitScale(0, 800, 200, 200), 0)
  assert.equal(clampZoom(0.5), MIN_ZOOM)
  assert.equal(clampZoom(9), MAX_ZOOM)
  assert.equal(clampZoom(Number.NaN), MIN_ZOOM)
  assert.equal(clampPan(80, 200, 100), 50)
  assert.equal(clampPan(-80, 200, 100), -50)
  assert.equal(clampPan(30, 80, 100), 0)
  assert.equal(clampPan(Number.POSITIVE_INFINITY, 200, 100), 0)
})

test('立绘边界:按图层在场景画布中的并集计算真实内容范围', () => {
  const bounds = contentBounds([
    { x: -519.88, y: -278, width: 1030, height: 1272 },
    { x: -50, y: -59.38, width: 100, height: 134 },
  ], 1030, 1272)
  assert.ok(bounds)
  assert.ok(Math.abs(bounds.x - (-4.88)) < 1e-9)
  assert.ok(Math.abs(bounds.y - 358) < 1e-9)
  assert.ok(Math.abs(bounds.width - 1030) < 1e-9)
  assert.ok(Math.abs(bounds.height - 1272) < 1e-9)
})

test('立绘布局:正方形视口 100% 时内容中心落在舞台中心', () => {
  const bounds = { x: -4.88, y: 358, width: 1030, height: 1272 }
  const placement = artPlacement(bounds, 400, 400, 1, 0, 0)
  const centerX = placement.left + (bounds.x + bounds.width / 2) * placement.scale
  const centerY = placement.top + (bounds.y + bounds.height / 2) * placement.scale
  assert.ok(Math.abs(centerX - 200) < 1e-9)
  assert.ok(Math.abs(centerY - 200) < 1e-9)
})

test('立绘布局:放大后垂直平移可夹到脚部进入视口', () => {
  const bounds = { x: -4.88, y: 358, width: 1030, height: 1272 }
  const placement = artPlacement(bounds, 400, 400, 1.5, 0, -999)
  const contentHeight = bounds.height * placement.scale
  const span = (contentHeight - 400) / 2
  assert.ok(Math.abs(placement.panY + span) < 1e-9)
  const bottom = placement.top + (bounds.y + bounds.height) * placement.scale
  assert.ok(Math.abs(bottom - 400) < 1e-9)
  const opposite = artPlacement(bounds, 400, 400, 1.5, 0, 999)
  assert.ok(Math.abs(opposite.panY - span) < 1e-9)
})

test('立绘布局:空图层与非法边界返回安全结果', () => {
  assert.equal(contentBounds([], 1030, 1272), null)
  assert.equal(contentBounds([{ x: 'bad', y: 0, width: 10, height: 10 }], 1030, 1272), null)
  assert.equal(contentBounds([{ x: 0, y: 0, width: 10, height: 10 }], NaN, 1272), null)
  assert.deepEqual(artPlacement(null, 400, 400, 1, 0, 0), {
    scale: 0,
    left: 0,
    top: 0,
    panX: 0,
    panY: 0,
  })
  assert.deepEqual(artPlacement({ x: 0, y: 0, width: 10, height: 10 }, NaN, 400, 1, 0, 0), {
    scale: 0,
    left: 0,
    top: 0,
    panX: 0,
    panY: 0,
  })
})

test('缩放:以光标为锚点平移,缩小时平移量回落', () => {
  assert.deepEqual(panForZoom(2, { x: 0, y: 0 }, { x: 50, y: 0 }, 4), { x: -50, y: 0 })
  assert.deepEqual(panForZoom(4, { x: -50, y: 0 }, { x: 50, y: 0 }, 2), { x: 0, y: 0 })
  assert.deepEqual(panForZoom(2, { x: 20, y: -10 }, { x: 0, y: 0 }, 2), { x: 20, y: -10 })
  // 目标倍率超过上限时按 4 倍算。
  assert.deepEqual(panForZoom(2, { x: 0, y: 0 }, { x: 0, y: 0 }, 99), { x: 0, y: 0 })
})

test('衣装:按 order 排序,同序按 skin_id,不改原数组', () => {
  const skins = [
    { order: 2, skin_id: 20, label: 'B' },
    { order: 1, skin_id: 11, label: 'A2' },
    { order: 1, skin_id: 10, label: 'A1' },
  ]
  assert.deepEqual(sortedSkins(skins).map((item) => item.label), ['A1', 'A2', 'B'])
  assert.equal(skins[0].label, 'B')
  assert.deepEqual(sortedSkins(null), [])
})

test('立绘条目:皮肤与版本展平,双版本才带版本后缀,G 在 X 前', () => {
  const skins = [
    {
      order: 1,
      skin_id: 1,
      label: '基本',
      art_id: '100',
      variants: { X: { art_id: '100X' }, G: { art_id: '100G' } },
    },
    { order: 2, skin_id: 2, label: '皮肤二', art_id: '101', variants: { G: { art_id: '101G' } } },
    { order: 3, skin_id: 3, label: '没有版本', art_id: '102' },
  ]
  const entries = portraitEntries(skins)
  assert.deepEqual(entries.map((item) => item.artId), ['100G', '100X', '101G'])
  assert.deepEqual(entries.map((item) => item.variant), ['G', 'X', 'G'])
  assert.deepEqual(entries.map((item) => item.label), ['基本 · 常态 G', '基本 · X 版', '皮肤二'])
  // 展平只读目录数据,不改原数组。
  assert.equal(skins[0].variants.X.art_id, '100X')
  assert.deepEqual(portraitEntries(null), [])
  assert.deepEqual(portraitEntries([{ label: '空', variants: {} }]), [])
})

test('立绘条目:皮肤缺 label 时退回通用名', () => {
  const entries = portraitEntries([{ order: 1, skin_id: 1, art_id: '100', variants: { G: { art_id: '100G' } } }])
  assert.equal(entries.length, 1)
  assert.equal(entries[0].label, '立绘')
})

test('语音:媒体错误码翻成可读原因', () => {
  assert.equal(mediaErrorText({ code: 1 }), '播放被中止')
  assert.equal(mediaErrorText({ code: 2 }), '网络读取失败')
  assert.equal(mediaErrorText({ code: 3 }), '音频解码失败')
  assert.equal(mediaErrorText({ code: 4 }), '浏览器不支持这个音频格式')
  assert.equal(mediaErrorText(null), '未知音频错误')
})

/** @returns {object} 只够 activate 用的小画廊替身。 */
function galleryStub() {
  const gallery = Object.create(CharacterGallery.prototype)
  gallery.state = { tab: 'story' }
  gallery.panels = new Map(['art', 'voice', 'story'].map((key) => [key, {}]))
  gallery.tabButtons = new Map(['art', 'voice', 'story'].map((key) => [key, {
    setAttribute() {},
    tabIndex: -1,
  }]))
  gallery.pauseVoice = () => {}
  gallery.ensureVoice = () => {}
  gallery.syncZoomUi = () => {}
  gallery.openStory = null
  gallery.changes = []
  gallery.onTabChange = (tab, previous) => gallery.changes.push([tab, previous])
  return gallery
}

test('标签:切走剧情时通知页面停播,同一标签不重复通知', () => {
  const gallery = galleryStub()
  gallery.activate('voice')
  assert.equal(gallery.state.tab, 'voice')
  assert.deepEqual(gallery.changes, [['voice', 'story']])
  gallery.activate('voice')
  assert.deepEqual(gallery.changes, [['voice', 'story']])
  gallery.activate('art')
  assert.deepEqual(gallery.changes, [['voice', 'story'], ['art', 'voice']])
})

test('标签:首次进入剧情才执行一次打开回调', () => {
  const gallery = galleryStub()
  gallery.state.tab = 'voice'
  let opened = 0
  gallery.openStory = () => { opened += 1 }
  gallery.activate('story')
  gallery.activate('voice')
  gallery.activate('story')
  assert.equal(opened, 1)
  assert.equal(gallery.openStory, null)
})
