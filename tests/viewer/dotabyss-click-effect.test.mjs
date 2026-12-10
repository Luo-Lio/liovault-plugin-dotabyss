import assert from 'node:assert/strict'
import test from 'node:test'
import { particleCurve, particleGradient } from '../../viewer/app/games/dotabyss/click-effect.js'

/**
 * 造一条最小曲线（Unity 的 MinMaxCurve）。
 * @param {object[]} keys - 关键帧。
 * @param {object} [changes] - 覆盖字段。
 * @returns {object} MinMaxCurve。
 */
function curve(keys, changes = {}) {
  return {
    minMaxState: 1,
    scalar: 1,
    maxCurve: { m_Curve: keys },
    ...changes,
  }
}

/**
 * 造一条渐变；颜色与透明度各三帧。
 * @param {number} time - 时间。
 * @returns {object} Gradient。
 */
function gradient(time) {
  return {
    m_NumColorKeys: 2,
    m_NumAlphaKeys: 2,
    key0: { r: 1, g: 0, b: 0, a: 0 },
    key1: { r: 0, g: 0, b: 0, a: 1 },
    ctime0: 0,
    ctime1: 65535,
    atime0: 0,
    atime1: 65535,
    ...time,
  }
}

test('点击粒子:常量曲线直接取值,空曲线退回标量', () => {
  assert.equal(particleCurve({ minMaxState: 0, scalar: 2.5 }, 0.4), 2.5)
  assert.equal(particleCurve({ minMaxState: 1, scalar: 3, maxCurve: { m_Curve: [] } }, 0.4), 3)
  assert.equal(particleCurve(null, 0.4), 1)
})

test('点击粒子:曲线端点与中段按关键帧插值', () => {
  const spec = curve([
    { time: 0, value: 0.2, inSlope: 0, outSlope: 0 },
    { time: 1, value: 0.6, inSlope: 0, outSlope: 0 },
  ])
  assert.equal(particleCurve(spec, 0), 0.2)
  assert.equal(particleCurve(spec, 1), 0.6)
  // 三次 Hermite 在等斜率端点之间对称，中点应落在两端平均。
  assert.ok(Math.abs(particleCurve(spec, 0.5) - 0.4) < 1e-9)
  // 超出两端时夹到端点值，不外推。
  assert.equal(particleCurve(spec, -1), 0.2)
  assert.equal(particleCurve(spec, 2), 0.6)
})

test('点击粒子:曲线标量参与缩放,重复时间不除以零', () => {
  const scaled = curve([
    { time: 0, value: 1, inSlope: 0, outSlope: 0 },
    { time: 1, value: 3, inSlope: 0, outSlope: 0 },
  ], { scalar: 2 })
  assert.equal(particleCurve(scaled, 0), 2)

  const flat = curve([
    { time: 0.5, value: 1, inSlope: 0, outSlope: 0 },
    { time: 0.5, value: 2, inSlope: 0, outSlope: 0 },
  ])
  // 重复时间取第一个命中帧，不能除出 NaN。
  assert.equal(particleCurve(flat, 0.5), 1)
})

test('点击粒子:颜色渐变夹到端点,透明度按 alpha 帧取值', () => {
  const value = gradient()
  assert.deepEqual(particleGradient(value, 0), [255, 0, 0])
  assert.deepEqual(particleGradient(value, 1), [0, 0, 0])
  assert.deepEqual(particleGradient(value, 0.5), [128, 0, 0])
  assert.equal(particleGradient(value, 0, true), 0)
  assert.equal(particleGradient(value, 1, true), 1)
  assert.equal(particleGradient(value, 0.5, true), 0.5)
  // 越界时间同样夹到首尾。
  assert.equal(particleGradient(value, -1, true), 0)
  assert.equal(particleGradient(value, 3, true), 1)
})

test('点击粒子:渐变缺键或键数为 0 时给安全默认值', () => {
  assert.deepEqual(particleGradient(null, 0.5), [255, 255, 255])
  assert.equal(particleGradient(null, 0.5, true), 0)
  assert.deepEqual(particleGradient({ m_NumColorKeys: 0 }, 0.5), [255, 255, 255])
  // 键数超过 8 时只读前 8 个槽位，不会读到 undefined。
  const wide = gradient({ m_NumColorKeys: 12 })
  assert.deepEqual(particleGradient(wide, 0), [255, 0, 0])
})
