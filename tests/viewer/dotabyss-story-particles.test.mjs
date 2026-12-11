import assert from 'node:assert/strict'
import test from 'node:test'
import { parseEffect } from '../../viewer/app/games/dotabyss/dotabyss-catalog.js'
import {
  particleRandom,
  particleSample,
  particleSeeds,
  particleTint,
  sizeScale,
} from '../../viewer/app/core/story-particles.js'

const EXPECTED = {
  generation: 'g0020',
  source: { asset_version: '123', catalog_hash: 'a'.repeat(64) },
}

/**
 * 造一层演出粒子参数。
 * @param {object} [changes] - 覆盖字段。
 * @returns {object} 层参数。
 */
function layer(changes = {}) {
  return {
    name: 'BT_Light',
    file: 'image-a.png',
    position: [0, 0, 0],
    scale: [1, 1, 1],
    localScale: [1, 1, 1],
    scalingMode: 0,
    lengthInSec: 1,
    looping: false,
    startDelay: { minMaxState: 0, scalar: 0 },
    blend: 'additive',
    renderMode: 0,
    initial: {
      startLifetime: { minMaxState: 0, scalar: 1 },
      startSize: { minMaxState: 0, scalar: 1 },
      startSpeed: { minMaxState: 0, scalar: 0 },
      startColor: { maxColor: { r: 1, g: 1, b: 1, a: 1 } },
    },
    emission: {
      enabled: true,
      rateOverTime: { minMaxState: 0, scalar: 0 },
      m_Bursts: [],
    },
    shape: {},
    velocity: { enabled: false },
    size: { enabled: false },
    color: { enabled: false },
    rotation: { enabled: false },
    ...changes,
  }
}

/**
 * 造一份演出特效文档。
 * @param {object[]} layers - 粒子层。
 * @param {object} [changes] - 覆盖字段。
 * @returns {object} 特效文档。
 */
function document(layers, changes = {}) {
  return {
    schema: 1,
    game: 'dotabyss',
    generation: 'g0020',
    source: EXPECTED.source,
    source_mode: 'official_cdn',
    format: 'dotabyss-effect',
    version: 1,
    pixelsPerUnit: 108,
    layers,
    ...changes,
  }
}

test('演出粒子:伪随机落在 0–1 且同种子稳定', () => {
  for (const seed of [0, 1, 17.5, 10000, 123456]) {
    const value = particleRandom(seed)
    assert.ok(value >= 0 && value < 1)
    assert.equal(particleRandom(seed), value)
  }
  assert.notEqual(particleRandom(1), particleRandom(2))
})

test('演出粒子:双常量按种子在区间取值,常量与曲线走原采样', () => {
  const two = { minMaxState: 3, scalar: 30, minScalar: 10 }
  const values = [0, 1, 2, 3, 4].map((seed) => particleSample(two, 0, seed))
  for (const value of values) assert.ok(value >= 10 && value <= 30)
  assert.ok(new Set(values).size > 1)

  assert.equal(particleSample({ minMaxState: 0, scalar: 2.5 }, 0.4), 2.5)
  assert.equal(particleSample(null, 0.4), 0)
  assert.equal(particleSample({ minMaxState: 3, scalar: 5 }, 0, 7), 5)
})

test('演出粒子:未到启动时刻的层不排粒子', () => {
  const delayed = layer({ startDelay: { minMaxState: 0, scalar: 0.5 } })
  assert.equal(particleSeeds(delayed, 0, 0.2).time, -1)
  assert.deepEqual(particleSeeds(delayed, 0, 0.2).seeds, [])
  // 关掉发射的层同样不排。
  assert.equal(particleSeeds(layer({ emission: { enabled: false } }), 0, 1).time, -1)
})

test('演出粒子:一次性爆发只发一轮,数量按曲线取整', () => {
  const burst = layer({
    emission: {
      enabled: true,
      rateOverTime: { minMaxState: 0, scalar: 0 },
      m_Bursts: [{ time: 0, countCurve: { minMaxState: 0, scalar: 5 }, cycleCount: 1 }],
    },
  })
  const first = particleSeeds(burst, 0, 0.1)
  assert.equal(first.seeds.length, 5)
  // 不循环的层不会在下一轮再喷；这一轮过了寿命就没有粒子了。
  assert.equal(particleSeeds(burst, 0, 1.5).seeds.length, 0)
})

test('演出粒子:循环层每轮重新爆发,只回看寿命覆盖到的轮次', () => {
  const looping = layer({
    looping: true,
    lengthInSec: 1,
    initial: {
      startLifetime: { minMaxState: 0, scalar: 2.5 },
      startSize: { minMaxState: 0, scalar: 1 },
      startSpeed: { minMaxState: 0, scalar: 0 },
      startColor: { maxColor: { r: 1, g: 1, b: 1, a: 1 } },
    },
    emission: {
      enabled: true,
      rateOverTime: { minMaxState: 0, scalar: 0 },
      m_Bursts: [{ time: 0, countCurve: { minMaxState: 0, scalar: 2 } }],
    },
  })
  // t=3.5：寿命 2.5 秒，窗口是 1.0–3.5；第 1、2、3 轮的爆发都还活着。
  const { seeds } = particleSeeds(looping, 0, 3.5)
  assert.equal(seeds.length, 6)
  const born = new Set(seeds.map(([, at]) => at))
  assert.deepEqual([...born].sort((left, right) => left - right), [1, 2, 3])
})

test('演出粒子:连续发射只排寿命窗口内且不超过上限', () => {
  const steady = layer({
    emission: {
      enabled: true,
      rateOverTime: { minMaxState: 0, scalar: 10 },
      m_Bursts: [],
    },
  })
  // 寿命 1 秒、速率 10/秒；t=0.5 时窗口里是第 0–5 颗。
  const { seeds } = particleSeeds(steady, 0, 0.5)
  assert.equal(seeds.length, 6)

  const capped = particleSeeds(steady, 0, 0.5, 3)
  assert.equal(capped.seeds.length, 3)
  const sizes = capped.seeds.map(([id]) => id)
  assert.equal(Math.max(...sizes) - Math.min(...sizes), 2)
})

test('演出粒子:尺寸缩放按 scalingMode 取层级', () => {
  // Local：只吃自身局部缩放，父级 5× 不算进去（否则魔法阵会铺满整屏）。
  assert.deepEqual(
    sizeScale({ scalingMode: 1, scale: [5, 5, 5], localScale: [1, 1, 1] }),
    [1, 1],
  )
  // Hierarchy：吃父级累积缩放。
  assert.deepEqual(
    sizeScale({ scalingMode: 0, scale: [2, 4, 1], localScale: [1, 1, 1] }),
    [2, 4],
  )
  // Shape：尺寸由形状决定，整体缩放不影响。
  assert.deepEqual(
    sizeScale({ scalingMode: 2, scale: [8, 8, 8], localScale: [8, 8, 8] }),
    [1, 1],
  )
  // 旧文档没有这两个字段时退回累积缩放；零或负值兜底成 1。
  assert.deepEqual(sizeScale({ scale: [3, -2, 1] }), [3, 2])
  assert.deepEqual(sizeScale({ scalingMode: 1, scale: [3, 3, 3], localScale: [0, 0, 0] }), [1, 1])
  assert.deepEqual(sizeScale({}), [1, 1])
})

test('演出粒子:染色按材质色乘起始色,自发光折成强度', () => {
  const tinted = particleTint({
    tint: { main: [1, 0.5, 0.25, 0.5], emission: [2, 2, 2, 1] },
    initial: { startColor: { maxColor: { r: 0.8, g: 1, b: 1, a: 0.8 } } },
  })
  assert.deepEqual(tinted, { r: 0.8, g: 0.5, b: 0.25, a: 0.4, glow: 1 })

  // 没有 tint 的旧文档按白色处理，只剩起始色。
  assert.deepEqual(
    particleTint({ initial: { startColor: { maxColor: { r: 1, g: 1, b: 1, a: 0.3 } } } }),
    { r: 1, g: 1, b: 1, a: 0.3, glow: 0 },
  )
  // 超出 0–1 的材质色钳住；自发光强度 = 三通道均值的一半并封顶在 1。
  assert.equal(particleTint({ tint: { main: [2, 1, 1, 2], emission: [0, 0, 0, 1] }, initial: {} }).a, 1)
  assert.ok(Math.abs(particleTint({ tint: { main: [1, 1, 1, 1], emission: [0.6, 0.3, 0, 1] }, initial: {} }).glow - 0.15) < 1e-9)
})

test('演出特效文档:合法文档通过白名单', () => {
  const parsed = parseEffect(document([layer()]), EXPECTED)
  assert.equal(parsed.pixelsPerUnit, 108)
  assert.equal(parsed.layers.length, 1)
  assert.equal(parsed.layers[0].blend, 'additive')
  assert.equal(parsed.layers[0].looping, false)
  assert.equal(parsed.layers[0].scalingMode, 0)
  assert.deepEqual(parsed.layers[0].localScale, [1, 1, 1])
})

test('演出特效文档:tint 透传,缺失时不带字段', () => {
  const parsed = parseEffect(document([
    layer({ tint: { main: [1, 0.5, 0.25, 0.75], emission: [0, 0, 0, 1] } }),
    layer({ name: 'plain' }),
  ]), EXPECTED)
  assert.deepEqual(parsed.layers[0].tint, { main: [1, 0.5, 0.25, 0.75], emission: [0, 0, 0, 1] })
  assert.equal('tint' in parsed.layers[1], false)
})

test('演出特效文档:缺 localScale 时按累积缩放补齐', () => {
  const raw = layer({ scale: [4, 4, 4] })
  delete raw.localScale
  delete raw.scalingMode
  const parsed = parseEffect(document([raw]), EXPECTED)
  assert.deepEqual(parsed.layers[0].localScale, [4, 4, 4])
  assert.equal(parsed.layers[0].scalingMode, 0)
})

test('演出特效文档:身份、格式或层数不对时整份拒绝', () => {
  const cases = [
    [document([layer()], { format: 'other' }), /format/],
    [document([layer()], { version: 2 }), /version/],
    [document([layer()], { game: 'other' }), /游戏身份/],
    [document([layer()], { generation: 'g0020/x' }), /generation/],
    [document([layer()], { source_mode: 'x' }), /source_mode/],
    [document([]), /粒子层/],
  ]
  for (const [doc, pattern] of cases) {
    assert.throws(() => parseEffect(doc, EXPECTED), pattern)
  }
  assert.throws(
    () => parseEffect(document([layer()], { pixelsPerUnit: 0 }), EXPECTED),
    /pixelsPerUnit/,
  )
})

test('演出特效文档:来源一致时允许代际号落后', () => {
  const parsed = parseEffect(document([layer()], { generation: 'g0001' }), EXPECTED)
  assert.equal(parsed.layers.length, 1)
})

test('演出特效文档:playable false 的空文档按静止特效接受', () => {
  const parsed = parseEffect(document([], { playable: false }), EXPECTED)
  assert.deepEqual(parsed.layers, [])
  assert.equal(parsed.pixelsPerUnit, 108)
})

test('演出特效文档:单层坏参数只丢这一层', () => {
  const parsed = parseEffect(document([
    layer({ file: '../escape.png' }),
    layer({ file: 'image-b.png' }),
  ]), EXPECTED)
  assert.deepEqual(parsed.layers.map((item) => item.file), ['image-b.png'])
})
