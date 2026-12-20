import assert from 'node:assert/strict'
import test from 'node:test'
import { LIVE2D_FRAME_PIXELS } from '../../viewer/app/core/playback-settings.js'
import { familyOf, hideDrawables, live2dFrameFit, LiveStage, MotionTracks, renderResolution, sampleChannel, shadedDrawables } from '../../viewer/app/games/dotabyss/live2d.js'
import { buildProfiles, orderedDrawables } from '../../viewer/app/games/dotabyss/live2d-materials.js'
import { parseCatalog, parseLive2d, parsePerformance } from '../../viewer/app/games/dotabyss/dotabyss-catalog.js'

const SOURCE = { asset_version: 'v1', catalog_hash: 'a'.repeat(64) }
const EXPECTED = { generation: 'g0001', source: SOURCE }

test('Live2D 取景:16:9 cover 数学居中,缩放只改变取景范围', () => {
  const model = { width: 2200, height: 1696 }
  const viewport = { width: 960, height: 540 }
  const base = live2dFrameFit(model, viewport)
  const zoomedOut = live2dFrameFit(model, viewport, 0.5)
  const zoomedIn = live2dFrameFit(model, viewport, 2)

  assert.ok(Math.abs(base.scale - 0.5) < 1e-9)
  assert.ok(Math.abs(base.x + 70) < 1e-9)
  assert.ok(Math.abs(base.y + 154) < 1e-9)
  assert.ok(Math.abs(zoomedOut.scale - base.scale * 0.5) < 1e-9)
  assert.ok(Math.abs(zoomedIn.scale - base.scale * 2) < 1e-9)
  assert.ok(Math.abs(zoomedOut.x - (viewport.width - model.width * zoomedOut.scale) / 2) < 1e-9)
  assert.equal(live2dFrameFit(model, viewport, Number.NaN).scale, base.scale)
  assert.equal(live2dFrameFit({ width: 0, height: 1 }, viewport), null)
  assert.equal(live2dFrameFit(model, { width: 960, height: 0 }), null)
})

/** @param {object} [changes] - 覆盖字段。@returns {object} 一份形状完整的模型文档。 */
function modelDoc(changes = {}) {
  return {
    schema: 1, game: 'dotabyss', generation: 'g0001',
    source: { ...SOURCE }, source_mode: 'official_cdn',
    format: 'dotabyss-live2d', version: 1,
    model: 'l2d_10010100012',
    moc: 'assets/live2d/aa/model.moc3',
    textures: ['assets/live2d/bb/texture_00.png'],
    performance: 'assets/live2d/cc/performance.json',
    materials: 'assets/live2d/dd/materials.json',
    grabMask: null,
    ...changes,
  }
}

/** @param {object} [changes] - 覆盖字段。@returns {object} 一段动画。 */
function animation(changes = {}) {
  return {
    duration: 1,
    loop: false,
    channels: [{ target: 'Parameter', id: 'ParamAngleX', kind: 'constant', value: 1 }],
    ...changes,
  }
}

/** @param {object} [animations] - 动画表。@returns {object} 演出数据文档。 */
function performanceDoc(animations = { EyeOpen01: animation() }) {
  return {
    schema: 1, format: 'dotabyss-live2d-performance', version: 1,
    defaults: {
      ParamAngleX: { target: 'Parameter', value: 0 },
      ModelOpacity: { target: 'ModelOpacity', value: 1 },
    },
    animations,
  }
}

test('familyOf:场景、表情族与 Reset 都归到同一个族', () => {
  assert.equal(familyOf('scene02'), 'scene')
  assert.equal(familyOf('scene12_loop'), 'scene')
  assert.equal(familyOf('FaceEmotion00'), 'faceemotion')
  assert.equal(familyOf('EyeOpenReset'), 'eyeopen')
  assert.equal(familyOf('MouthEmotion05'), 'mouthemotion')
  assert.equal(familyOf('EyeOpen03'), 'eyeopen')
  // 认不出的名字去掉尾部编号后小写，作为独立族处理。
  assert.equal(familyOf('Unknown02'), 'unknown')
  assert.equal(familyOf(''), '')
  assert.equal(familyOf(undefined), '')
})

test('sampleChannel:常量、密采样与三次曲线', () => {
  assert.equal(sampleChannel({ kind: 'constant', value: 3 }, 99), 3)

  const dense = { kind: 'dense', rate: 10, begin: 0.5, values: [0, 10, 20] }
  assert.equal(sampleChannel(dense, 0), 0)
  assert.equal(sampleChannel(dense, 0.5), 0)
  // 0.55 秒落在这 10 Hz 采样的第 0.5 帧；插值结果按浮点比较。
  assert.ok(Math.abs(sampleChannel(dense, 0.55) - 5) < 1e-9)
  assert.equal(sampleChannel(dense, 99), 20)

  // 系数形式 ((a·t+b)·t+c)·t+d：a=0、b=0、c=2、d=1 在 t=1 处取 3。
  const cubic = { kind: 'cubic', keys: [[0, [0, 0, 2, 1]], [2, [0, 0, 0, 9]]] }
  assert.equal(sampleChannel(cubic, 0), 1)
  assert.equal(sampleChannel(cubic, 1), 3)
  assert.equal(sampleChannel(cubic, 2), 9)
  // 关键帧之前贴第一段的常量项，之后沿用最后一段。
  assert.equal(sampleChannel(cubic, -3), 1)
  assert.equal(sampleChannel(cubic, 5), 9)
})

test('sampleChannel:空输入与缺字段一律返回 0，不产出 NaN', () => {
  assert.equal(sampleChannel(null, 1), 0)
  assert.equal(sampleChannel({ kind: 'dense', rate: 10, values: [] }, 1), 0)
  assert.equal(sampleChannel({ kind: 'dense', rate: 10 }, 1), 0)
  assert.equal(sampleChannel({ kind: 'cubic', keys: [] }, 1), 0)
  assert.equal(sampleChannel({ kind: 'cubic' }, 1), 0)
})

test('MotionTracks:同族新动作顶掉旧动作,Reset 清轨回到默认值', () => {
  const tracks = new MotionTracks(parsePerformance(performanceDoc({
    EyeOpen01: animation({ channels: [{ target: 'Parameter', id: 'ParamEyeOpen', kind: 'constant', value: 1 }] }),
    EyeOpen02: animation({ channels: [{ target: 'Parameter', id: 'ParamEyeOpen', kind: 'constant', value: 0.5 }] }),
    EyeOpenReset: animation(),
  })))

  assert.equal(tracks.play('EyeOpen01', { time: 0 }), true)
  assert.equal(tracks.play('EyeOpen02', { time: 0 }), true)
  const values = tracks.values(0)
  assert.equal(values.filter((item) => item.id === 'ParamEyeOpen').length, 1)
  assert.equal(values.find((item) => item.id === 'ParamEyeOpen').value, 0.5)

  assert.equal(tracks.play('EyeOpenReset', { time: 0 }), true)
  // Reset 让该参数回到默认值（这里默认表里没有，就不出现在结果里）。
  assert.equal(tracks.values(0).some((item) => item.id === 'ParamEyeOpen'), false)
})

test('MotionTracks:不认识的动画与 Reset 都显式返回 false', () => {
  const tracks = new MotionTracks(parsePerformance(performanceDoc()))
  assert.equal(tracks.play('NoSuchMotion'), false)
  assert.equal(tracks.play('NoSuchReset'), false)
  assert.equal(tracks.play(''), false)
  assert.equal(tracks.play(null), false)
})

test('MotionTracks:场景动作播完接自己的循环段,非循环片段停在末帧', () => {
  const tracks = new MotionTracks(parsePerformance(performanceDoc({
    scene01: animation({
      duration: 1,
      channels: [{ target: 'Parameter', id: 'ParamScene', kind: 'dense', rate: 10, begin: 0, values: [0, 10] }],
    }),
    scene01_loop: animation({
      duration: 2,
      loop: true,
      channels: [{ target: 'Parameter', id: 'ParamSceneLoop', kind: 'dense', rate: 1, begin: 0, values: [0, 10, 20] }],
    }),
    EyeOpen01: animation({
      duration: 1,
      channels: [{ target: 'Parameter', id: 'ParamEye', kind: 'dense', rate: 10, begin: 0, values: [0, 10] }],
    }),
  })))

  assert.equal(tracks.play('scene01', { time: 0 }), true)
  assert.equal(tracks.play('EyeOpen01', { time: 0, loop: false }), true)

  // 1 秒时场景片段播完，切到循环段；表情片段停在末帧。
  const atEnd = tracks.values(1.5)
  assert.equal(atEnd.find((item) => item.id === 'ParamSceneLoop').value, 5)
  assert.equal(atEnd.find((item) => item.id === 'ParamEye').value, 10)

  // 循环段按自己的时长取模：3.5 秒回到 1.5 秒的位置。
  assert.equal(tracks.values(3.5).find((item) => item.id === 'ParamSceneLoop').value, 5)
  // 2.5 秒是循环段 1.5 秒处，插值取 15。
  assert.equal(tracks.values(2.5).find((item) => item.id === 'ParamSceneLoop').value, 15)
})

test('MotionTracks:默认值先铺底,场景轨最后写入', () => {
  const tracks = new MotionTracks(parsePerformance(performanceDoc({
    scene01: animation({
      channels: [
        { target: 'Parameter', id: 'ParamAngleX', kind: 'constant', value: 5 },
        { target: 'ModelOpacity', id: 'ModelOpacity', kind: 'constant', value: 0.25 },
      ],
    }),
  })))
  tracks.play('scene01', { time: 0 })

  const values = tracks.values(0)
  assert.equal(values.find((item) => item.id === 'ParamAngleX').value, 5)
  assert.equal(values.find((item) => item.id === 'ModelOpacity').value, 0.25)
})

/** @param {object} [changes] - 覆盖字段。@returns {object} 控制器状态机文档。 */
function controllerDoc(changes = {}) {
  return {
    states: {
      'Scene.scene01': {
        name: 'scene01', layer: 'Scene', order: 0, clip: 'scene01',
        weight: 1, additive: false, speed: 1, loop: false,
        next: { state: 'Scene.scene01_loop', exit: 0.5, duration: 0.2, fixed: true },
      },
      'Scene.scene01_loop': {
        name: 'scene01_loop', layer: 'Scene', order: 0, clip: 'scene01_loop',
        weight: 1, additive: false, speed: 1, loop: true,
      },
      'EyeOpen.Stay': {
        name: 'Stay', layer: 'EyeOpen', order: 1, clip: null,
        weight: 1, additive: false, speed: 1, loop: true,
      },
      'EyeOpen.Open': {
        name: 'Open', layer: 'EyeOpen', order: 1, clip: 'EyeOpen01',
        weight: 1, additive: false, speed: 1, loop: false,
      },
    },
    actions: { eyeopen01: 'EyeOpen.Open' },
    initial: ['Scene.scene01', 'EyeOpen.Stay'],
    transitions: {},
    anyTransitions: {},
    ...changes,
  }
}

/** @returns {object} 带控制器、场景与表情片段的一整套演出数据。 */
function controllerPerformance() {
  const doc = performanceDoc({
    scene01: animation({
      duration: 1,
      channels: [
        { target: 'Parameter', id: 'ParamAngleX', kind: 'constant', value: 10 },
        { target: 'Parameter', id: 'ParamScene', kind: 'dense', rate: 1, begin: 0, values: [0, 10] },
      ],
    }),
    scene01_loop: animation({
      duration: 2,
      loop: true,
      channels: [
        { target: 'Parameter', id: 'ParamAngleX', kind: 'constant', value: 0 },
        { target: 'Parameter', id: 'ParamSceneLoop', kind: 'dense', rate: 1, begin: 0, values: [0, 10, 20] },
      ],
    }),
    EyeOpen01: animation({
      duration: 1,
      channels: [{ target: 'Parameter', id: 'ParamEye', kind: 'dense', rate: 1, begin: 0, values: [0, 10] }],
    }),
  })
  doc.controller = controllerDoc()
  return doc
}

test('Controller:默认状态起步,等待期间持续循环,过渡按退出时间切段', () => {
  const tracks = new MotionTracks(parsePerformance(controllerPerformance()))
  tracks.initialize(0)

  // 默认表情状态没有片段（clip 为 null），不建立空轨道。
  assert.equal(tracks.tracks.has('eyeopen'), false)
  assert.equal(tracks.values(0).find((item) => item.id === 'ParamScene').value, 0)
  // 0.4 秒在首段内，密采样线性推进。
  assert.equal(tracks.values(0.4).find((item) => item.id === 'ParamScene').value, 4)
  // 0.5 秒到退出时间，自动接循环段；不用等剧本命令。
  const atLoop = tracks.values(1.5).find((item) => item.id === 'ParamSceneLoop')
  assert.equal(atLoop.value, 10)
  // 等待输入期间脚本时间继续走，循环段照常取模。
  assert.equal(tracks.values(3.5).find((item) => item.id === 'ParamSceneLoop').value, 10)
  assert.equal(tracks.values(3).find((item) => item.id === 'ParamSceneLoop').value, 5)
})

test('Controller:过渡期间新旧片段都继续推进,按进度线性混合', () => {
  const tracks = new MotionTracks(parsePerformance(controllerPerformance()))
  tracks.initialize(0)

  // 过渡从 0.5 秒开始、固定 0.2 秒；共有的 ParamAngleX 从 10 渐到 0。
  assert.equal(tracks.values(0.5).find((item) => item.id === 'ParamAngleX').value, 10)
  const angle = (time) => tracks.values(time).find((item) => item.id === 'ParamAngleX').value
  assert.ok(Math.abs(angle(0.55) - 7.5) < 1e-9, `0.55 秒应到 7.5，实际 ${angle(0.55)}`)
  assert.ok(Math.abs(angle(0.65) - 2.5) < 1e-9, `0.65 秒应到 2.5，实际 ${angle(0.65)}`)
  assert.equal(tracks.values(0.75).find((item) => item.id === 'ParamAngleX').value, 0)
})

test('Controller:动作表按层换轨,不认识的触发名返回 false', () => {
  const tracks = new MotionTracks(parsePerformance(controllerPerformance()))
  tracks.initialize(0)

  assert.equal(tracks.play('EyeOpen01', { time: 2 }), true)
  assert.equal(tracks.play('NoSuchTrigger', { time: 2 }), false)
  assert.equal(tracks.values(2.5).find((item) => item.id === 'ParamEye').value, 5)
  // 同层换轨后场景层不受影响。
  assert.equal(tracks.values(2.5).some((item) => item.id === 'ParamSceneLoop'), true)
})

test('parsePerformance:控制器可缺省,缺字段与悬空引用都要拒绝', () => {
  const parsed = parsePerformance(controllerPerformance())
  assert.equal(parsed.controller.states['Scene.scene01'].next.exit, 0.5)
  assert.equal(parsed.controller.actions.eyeopen01, 'EyeOpen.Open')
  // 没有控制器时退回按名播片段。
  assert.equal(parsePerformance(performanceDoc()).controller, null)

  const bad = [
    (doc) => { doc.controller.states = {} },
    (doc) => { doc.controller.actions.eyeopen01 = 'Missing.State' },
    (doc) => { doc.controller.initial = ['Missing.State'] },
    (doc) => { doc.controller.states['Scene.scene01'].order = -1 },
    (doc) => { doc.controller.states['Scene.scene01'].weight = Number.NaN },
    (doc) => { doc.controller.states['Scene.scene01'].loop = 'yes' },
    (doc) => { doc.controller.states['Scene.scene01'].next.duration = -1 },
    (doc) => { doc.controller.states['Scene.scene01'].next.fixed = 1 },
    (doc) => { doc.controller.transitions = { 'A>B': { duration: -1, fixed: true } } },
    (doc) => { doc.controller.anyTransitions = { 'Missing.State': { duration: 0, fixed: false } } },
  ]
  for (const mutate of bad) {
    const doc = controllerPerformance()
    mutate(doc)
    assert.throws(() => parsePerformance(doc), undefined, String(mutate))
  }
})

test('parseLive2d:身份、版本与路径都要合规格', () => {
  const parsed = parseLive2d(modelDoc(), EXPECTED)
  assert.deepEqual(parsed.textures, ['assets/live2d/bb/texture_00.png'])
  assert.equal(parsed.grabMask, null)
  assert.equal(parsed.model, 'l2d_10010100012')

  const cases = [
    (doc) => { doc.schema = 2 },
    (doc) => { doc.game = 'other' },
    (doc) => { doc.source = { asset_version: 'v2', catalog_hash: 'a'.repeat(64) } },
    (doc) => { doc.source_mode = 'online' },
    (doc) => { doc.format = 'dotabyss-portrait' },
    (doc) => { doc.version = 2 },
    (doc) => { doc.model = '../l2d_1' },
    (doc) => { doc.textures = [] },
    (doc) => { doc.moc = '/etc/passwd' },
    (doc) => { doc.performance = 'assets/../performance.json' },
  ]
  for (const mutate of cases) {
    const doc = modelDoc()
    mutate(doc)
    assert.throws(() => parseLive2d(doc, EXPECTED), undefined, String(mutate))
  }
  assert.throws(() => parseLive2d(null, EXPECTED))
  assert.throws(() => parseLive2d(modelDoc(), { generation: 'g0001' }))
})

test('parseLive2d:来源一致时允许代际号落后', () => {
  const stale = modelDoc({ generation: 'g0000' })
  assert.deepEqual(parseLive2d(stale, EXPECTED), parseLive2d(modelDoc(), EXPECTED))
})

test('parsePerformance:三种通道编码都能读入,非法编码与空动画表拒绝', () => {
  const parsed = parsePerformance(performanceDoc({
    EyeOpen01: animation({
      channels: [
        { target: 'Parameter', id: 'A', kind: 'constant', value: 1 },
        { target: 'Parameter', id: 'B', kind: 'dense', rate: 30, values: [0, 1], begin: 0 },
        { target: 'PartOpacity', id: 'C', kind: 'cubic', keys: [[0, [0, 0, 1, 0]]] },
        { target: 'ModelOpacity', id: 'ModelOpacity', kind: 'constant', value: 1 },
      ],
    }),
  }))
  assert.equal(parsed.animations.EyeOpen01.channels.length, 4)
  assert.equal(parsed.defaults.ParamAngleX.value, 0)

  const bad = [
    (doc) => { doc.schema = 2 },
    (doc) => { doc.format = 'other' },
    (doc) => { doc.version = 2 },
    (doc) => { doc.animations = {} },
    (doc) => { doc.animations.EyeOpen01.duration = 0 },
    (doc) => { doc.animations.EyeOpen01.channels[0].kind = 'linear' },
    (doc) => { doc.animations.EyeOpen01.channels[0].target = 'Texture' },
    (doc) => { doc.animations.EyeOpen01.channels[0].value = Number.NaN },
    (doc) => { doc.animations.EyeOpen01.channels[0] = { target: 'Parameter', id: 'A', kind: 'dense', rate: 0, values: [] } },
    (doc) => { doc.animations.EyeOpen01.channels[0] = { target: 'Parameter', id: 'A', kind: 'cubic', keys: [[0, [0, 1]]] } },
    (doc) => { doc.defaults.ParamAngleX.value = 'x' },
  ]
  for (const mutate of bad) {
    const doc = performanceDoc()
    mutate(doc)
    assert.throws(() => parsePerformance(doc), undefined, String(mutate))
  }
  assert.throws(() => parsePerformance(null))
})

test('parseCatalog:live2d 字段可缺省,键必须是模型 id', () => {
  const doc = {
    schema: 1, game: 'dotabyss', generation: 'g0001',
    source: { ...SOURCE }, source_mode: 'official_cdn',
    characters: [], stories: [],
  }
  assert.deepEqual(parseCatalog(doc, EXPECTED).live2d, {})

  doc.live2d = { l2d_10010100012: 'live2d/l2d_10010100012.json' }
  assert.equal(parseCatalog(doc, EXPECTED).live2d.l2d_10010100012, 'live2d/l2d_10010100012.json')

  doc.live2d = { '../evil': 'live2d/x.json' }
  assert.throws(() => parseCatalog(doc, EXPECTED), /模型 id/)
  doc.live2d = { l2d_1: '../x.json' }
  assert.throws(() => parseCatalog(doc, EXPECTED))
})

/** @returns {object} 一份材质表：普通层、乘法层与两层马赛克。 */
function materialsDoc() {
  return {
    materials: {
      material0: { shader: 'unlit' },
      material3: { shader: 'unlit' },
      material6: { shader: 'mosaic' },
      material8: { shader: 'mosaic' },
    },
    drawables: {
      'l2d_1/Drawables/Body': 'material0',
      'l2d_1/Drawables/Cheek_A': 'material3',
      'l2d_1/Drawables/Mosaic_01': 'material6',
      'l2d_1/Drawables/MosaicInsted_01': 'material8',
    },
  }
}

test('shadedDrawables:只挑非 unlit 的绘制对象,名字取末段', () => {
  assert.deepEqual([...shadedDrawables(materialsDoc())].sort(), ['MosaicInsted_01', 'Mosaic_01'])

  // 材质表缺字段、类型不对或引用了不存在的材质时不产出任何项，不能误伤普通层。
  assert.equal(shadedDrawables(null).size, 0)
  assert.equal(shadedDrawables({}).size, 0)
  assert.equal(shadedDrawables({ materials: {}, drawables: { 'l2d_1/Drawables/A': 'material0' } }).size, 0)
  assert.equal(shadedDrawables({ materials: { material0: { shader: 'unlit' } }, drawables: {} }).size, 0)
  assert.equal(shadedDrawables({ materials: { material0: {} }, drawables: { 'l2d_1/Drawables/A': 'material0' } }).size, 0)
  assert.equal(shadedDrawables({ materials: { material0: { shader: 'unlit' } }, drawables: 'x' }).size, 0)
  // 没有前缀的键同样按原样处理。
  assert.deepEqual([...shadedDrawables({ materials: { m: { shader: 'mosaic' } }, drawables: { A: 'm' } })], ['A'])
  // 新格式（值带 material 字段）走同一套判断。
  assert.deepEqual(
    [...shadedDrawables({ materials: { m: { shader: 'mosaic' } }, drawables: { A: { material: 'm' } } })],
    ['A'],
  )
  assert.equal(
    shadedDrawables({ materials: { m: { shader: 'unlit' } }, drawables: { A: { material: 'm' } } }).size,
    0,
  )
})

test('renderResolution:小画布用满设备像素比', () => {
  // 519×291 ≈ 15 万像素，离预算很远，2× 与 3× 都该原样保留。
  assert.equal(renderResolution(519, 291, 2), 2)
  assert.equal(renderResolution(519, 291, 3), 3)
  assert.equal(renderResolution(320, 180, 1.5), 1.5)
})

test('renderResolution:大画布按像素预算降采样', () => {
  const budget = LIVE2D_FRAME_PIXELS.normal
  // 1080p 按 2× 会是 830 万像素，超过 420 万预算；降采样后仍明显高于 1。
  const hd = renderResolution(1920, 1080, 2)
  assert.ok(hd > 1.4 && hd < 2, `1080p 的倍率应明显高于 1 且不超过 2，实际 ${hd}`)
  assert.ok(1920 * 1080 * hd * hd <= budget + 1)
  // 4K 连 1× 都超预算，下限固定在 1，不再往下压。
  assert.equal(renderResolution(3840, 2160, 2), 1)
  // 预算边界：面积正好等于预算时倍率正好是 1，再大就锁定在 1。
  assert.equal(renderResolution(Math.sqrt(budget), Math.sqrt(budget), 1.5), 1)
  // 面积是预算的一半时，上限是 √2，仍低于 1.5 的设备像素比。
  const half = renderResolution(Math.sqrt(budget / 2), Math.sqrt(budget / 2), 1.5)
  assert.ok(Math.abs(half - Math.SQRT2) < 1e-9, `半预算应为 √2，实际 ${half}`)
})

test('renderResolution:设备像素比缺失或无效时按 1 处理', () => {
  assert.equal(renderResolution(800, 600), 1)
  assert.equal(renderResolution(800, 600, undefined), 1)
  assert.equal(renderResolution(800, 600, 0), 1)
  assert.equal(renderResolution(800, 600, -2), 1)
  assert.equal(renderResolution(800, 600, Number.NaN), 1)
  assert.equal(renderResolution(800, 600, '2'), 2)
})

test('renderResolution:零尺寸或非法尺寸不产生 NaN/0', () => {
  // 舞台还没布局时尺寸是 0；此时面积按 1 算，倍率取设备像素比。
  assert.equal(renderResolution(0, 0, 2), 2)
  assert.equal(renderResolution(0, 900, 1.5), 1.5)
  assert.equal(renderResolution(Number.NaN, Number.NaN, 2), 2)
  assert.equal(renderResolution(-100, -100, 2), 2)
})

test('hideDrawables:把选中的绘制对象不透明度钉成 0,其余照旧', () => {
  const calls = []
  const core = {
    getDrawableIds: () => ['Body', 'Cheek_A', 'Mosaic_01'],
    getDrawableOpacity(at) {
      calls.push(at)
      return 0.75
    },
  }
  const model = { internalModel: { coreModel: core } }

  assert.equal(hideDrawables(model, new Set(['Mosaic_01'])), 1)
  assert.equal(core.getDrawableOpacity(0), 0.75)
  assert.equal(core.getDrawableOpacity(2), 0)
  assert.deepEqual(calls, [0])

  // 空集合、空模型、认不出的 id 都返回 0，且不改动模型。
  const untouched = { internalModel: { coreModel: { getDrawableIds: () => ['Body'], getDrawableOpacity: () => 1 } } }
  assert.equal(hideDrawables(untouched, new Set()), 0)
  assert.equal(hideDrawables(untouched, new Set(['NoSuchLayer'])), 0)
  assert.equal(untouched.internalModel.coreModel.getDrawableOpacity(0), 1)
  assert.equal(hideDrawables(null, new Set(['A'])), 0)
  assert.equal(hideDrawables({}, new Set(['A'])), 0)
})

/** @returns {object} 一份可读到材质参数的导出文档。 */
function renderDoc() {
  const material = (shader, extra = {}) => ({
    shader, queue: 2450, blend: [1, 10, 1, 10], cull: 0, emission: [0, 0, 0], ...extra,
  })
  return {
    version: 1,
    materials: {
      material0: material('unlit'),
      material1: material('unlit'),
      material2: material('mosaic', { queue: 2501, mosaic: { size: 10, offset: [0.005, 0.005] } }),
      material3: material('effect', { queue: 2000, cull: 2, emission: [0.1, 0.2, 0.3] }),
      flat: material('mosaic', { queue: 2501, size: 8, offset: [0, 0] }),
    },
    drawables: {
      'l2d_1/Drawables/Body': 'material0',
      'l2d_1/Drawables/EffectObject/Bg': 'material3',
      'l2d_1/Drawables/Mosaic_01': 'material2',
      'l2d_1/Drawables/FlatMosaic': 'flat',
    },
  }
}

test('buildProfiles:按末段名字对上导出表,effect 与两种马赛克写法都能读', () => {
  const ids = ['Body', 'Bg', 'Mosaic_01', 'FlatMosaic']
  const profiles = buildProfiles(renderDoc(), ids.length, (index) => ids[index])

  assert.equal(profiles.length, 4)
  assert.deepEqual(profiles[0].blend, [1, 10, 1, 10])
  assert.equal(profiles[0].mosaic, null)
  // MultiEffectUnlit 没有专门后处理，按 unlit 路径画，发光参数照材质表走。
  assert.equal(profiles[1].mosaic, null)
  assert.equal(profiles[1].queue, 2000)
  assert.deepEqual(profiles[1].emission, [0.1, 0.2, 0.3])
  assert.deepEqual(profiles[2].mosaic, { size: 10, offset: [0.005, 0.005] })
  // 老格式把 size/offset 直接放在材质上，也要认。
  assert.deepEqual(profiles[3].mosaic, { size: 8, offset: [0, 0] })
})

test('buildProfiles:新格式带每层颜色与覆盖色,老格式回落为 null', () => {
  const doc = renderDoc()
  doc.drawables['l2d_1/Drawables/Body'] = { material: 'material0', color: [1, 1, 1, 0.5] }
  doc.drawables['l2d_1/Drawables/Mosaic_01'] = {
    material: 'material2', color: [0.5, 0.25, 0.5, 1], multiply: [1, 0.5, 1], screen: [0, 0, 0.2],
  }
  const ids = ['Body', 'Bg', 'Mosaic_01', 'FlatMosaic']
  const profiles = buildProfiles(doc, ids.length, (index) => ids[index])

  assert.deepEqual(profiles[0].color, [1, 1, 1, 0.5])
  assert.equal(profiles[0].multiply, null)
  assert.equal(profiles[0].screen, null)
  assert.deepEqual(profiles[2].color, [0.5, 0.25, 0.5, 1])
  assert.deepEqual(profiles[2].multiply, [1, 0.5, 1])
  assert.deepEqual(profiles[2].screen, [0, 0, 0.2])
  // 老格式（值就是材质键）没有颜色，保持 null。
  assert.equal(profiles[1].color, null)

  // 颜色形状不对就当没给：缺分量、多分量、含 NaN 都不接受。
  for (const color of [[1, 1, 1], [1, 1, 1, 1, 1], [1, 1, 1, Number.NaN], 'white', null]) {
    const broken = renderDoc()
    broken.drawables['l2d_1/Drawables/Body'] = { material: 'material0', color }
    assert.equal(buildProfiles(broken, 1, () => 'Body')[0].color, null, String(color))
  }
})

test('buildProfiles:缺表、缺层、坏混合与坏马赛克参数都明确失败', () => {
  const ids = (count) => (index) => ['Body', 'B', 'C'][index] ?? 'Body'
  assert.throws(() => buildProfiles(null, 0, ids(0)), /材质数据无效/)
  assert.throws(() => buildProfiles({ version: 2, materials: {}, drawables: {} }, 0, ids(0)), /材质数据无效/)
  assert.throws(() => buildProfiles({ version: 1, materials: {}, drawables: {} }, 1, ids(0)), /图层材质不完整/)

  const doc = renderDoc()
  delete doc.drawables['l2d_1/Drawables/Body']
  assert.throws(() => buildProfiles(doc, 1, () => 'Body'), /图层材质不完整/)

  const unknown = renderDoc()
  unknown.materials.material0.shader = 'outline'
  assert.throws(() => buildProfiles(unknown, 1, () => 'Body'), /图层材质不完整/)

  const blend = renderDoc()
  blend.materials.material0.blend = [1, 10, 1]
  assert.throws(() => buildProfiles(blend, 1, () => 'Body'), /图层材质不完整/)

  const order = renderDoc()
  order.materials.material0.queue = Number.NaN
  assert.throws(() => buildProfiles(order, 1, () => 'Body'), /图层材质不完整/)

  const mosaic = renderDoc()
  mosaic.materials.material2.mosaic.size = 0
  assert.throws(
    () => buildProfiles(mosaic, 3, (index) => ['Body', 'Bg', 'Mosaic_01'][index]),
    /马赛克参数不完整/,
  )

  // 数量为 0 时不读任何层，也不报错。
  assert.deepEqual(buildProfiles(renderDoc(), 0, () => 'Body'), [])
})

test('orderedDrawables:按材质队列重排,同队列保持 Cubism 原顺序', () => {
  // 索引 0 是前景（队列 2501），1/2 是普通层（2450），3 是背景（2000）。
  const profiles = [{ queue: 2501 }, { queue: 2450 }, { queue: 2450 }, { queue: 2000 }]
  assert.deepEqual([...orderedDrawables([0, 10, 20, 30], profiles)], [3, 1, 2, 0])

  // 空表与单层不产生越界或 NaN。
  assert.equal(orderedDrawables([], []).length, 0)
  assert.deepEqual([...orderedDrawables([7], [{ queue: 2450 }])], [0])
})

test('动态 CG 口型:有语音时覆盖 ParamMouthOpenY,语音结束后归零并放手', () => {
  const written = []
  const core = { setParameterValueById: (id, value) => written.push([id, value]) }
  let level = 0.6
  const stage = new LiveStage({
    layer: {},
    asset: (value) => value,
    fetchJson: async () => ({}),
    clock: () => 0,
    mouth: () => level,
  })
  stage.model = { internalModel: { coreModel: core } }
  stage.tracks = { values: () => [] }
  stage.mouthIds = ['ParamMouthOpenY']

  stage.apply(0)
  assert.deepEqual(written.at(-1), ['ParamMouthOpenY', 0.6])

  level = null
  stage.apply(0)
  assert.deepEqual(written.at(-1), ['ParamMouthOpenY', 0])

  // 没有语音后不再每帧覆盖,表情动画重新接管嘴部。
  const count = written.length
  stage.apply(0)
  assert.equal(written.length, count)
})
