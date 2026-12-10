import assert from 'node:assert/strict'
import test from 'node:test'
import {
  postProcessActive,
  postProcessSettings,
  srgbToLinear,
} from '../../viewer/app/games/dotabyss/postprocess.js'

/** 导出器在带 Bloom 体积的模型上写出的典型参数。 */
function document(overrides = {}) {
  return {
    version: 1,
    colorSpace: 'linear',
    bloom: {
      threshold: 1,
      intensity: 3.21,
      scatter: 0.7,
      clamp: 65472,
      tint: [0.94, 0, 0],
      downscale: 0,
      maxIterations: 6,
      skipIterations: 1,
      ...(overrides.bloom || {}),
    },
    chromaticAberration: overrides.chromaticAberration ?? 0.07,
  }
}

test('后处理:阈值与色调换算到线性空间', () => {
  const settings = postProcessSettings(document())
  assert.equal(settings.threshold, 1)
  assert.equal(settings.intensity, 3.21)
  assert.equal(settings.scatter, 0.68)
  assert.equal(settings.downscale, 2)
  assert.equal(settings.iterations, 6)
  assert.equal(settings.skip, 1)
  assert.ok(Math.abs(settings.chroma - 0.0035) < 1e-12)

  const luma = srgbToLinear(0.94) * 0.2126
  assert.ok(Math.abs(settings.tint[0] - srgbToLinear(0.94) / luma) < 1e-9)
  assert.equal(settings.tint[1], 0)
  assert.equal(settings.tint[2], 0)
})

test('后处理:降采样档位与迭代上限按 URP 规则收口', () => {
  const settings = postProcessSettings(document({
    bloom: { downscale: 1, maxIterations: 99, skipIterations: -3 },
  }))
  assert.equal(settings.downscale, 4)
  assert.equal(settings.iterations, 6)
  assert.equal(settings.skip, 0)
})

test('后处理:缺字段时用 URP 默认值,强度为 0 表示跳过', () => {
  const settings = postProcessSettings({ version: 1, colorSpace: 'linear' })
  assert.equal(settings.threshold, 1)
  assert.equal(settings.intensity, 0)
  assert.deepEqual(settings.tint, [1, 1, 1])
  assert.equal(postProcessActive(settings), false)

  const chromaOnly = postProcessSettings({ version: 1, colorSpace: 'linear', chromaticAberration: 0.5 })
  assert.equal(postProcessActive(chromaOnly), true)
})

test('后处理:版本不符、色彩空间不符与非有限参数都拒绝', () => {
  assert.throws(() => postProcessSettings(null), /后处理数据无效/u)
  assert.throws(() => postProcessSettings({ version: 2, colorSpace: 'linear' }), /后处理数据无效/u)
  assert.throws(() => postProcessSettings({ version: 1, colorSpace: 'gamma' }), /后处理数据无效/u)
  assert.throws(
    () => postProcessSettings(document({ bloom: { intensity: Number.NaN } })),
    /后处理参数无效/u,
  )
  assert.throws(
    () => postProcessSettings(document({ bloom: { threshold: -1 } })),
    /后处理参数无效/u,
  )
})
