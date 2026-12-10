import assert from 'node:assert/strict'
import test from 'node:test'
import {
  LIVE2D_FRAME_PIXELS,
  SMOOTH_KEY,
  live2dPixelBudget,
  postProcessOptions,
  readSmoothMode,
  writeSmoothMode,
} from '../../viewer/app/core/playback-settings.js'
import { renderResolution } from '../../viewer/app/games/dotabyss/live2d.js'
import { postProcessActive, postProcessSettings } from '../../viewer/app/games/dotabyss/postprocess.js'

/**
 * 内存版 localStorage。
 * @param {object} [initial] - 初始键值。
 * @returns {{getItem: Function, setItem: Function, data: Map<string, string>}} 存储。
 */
function memoryStorage(initial = {}) {
  const data = new Map(Object.entries(initial).map(([key, value]) => [key, String(value)]))
  return {
    data,
    getItem(key) {
      return data.has(key) ? data.get(key) : null
    },
    setItem(key, value) {
      data.set(key, String(value))
    },
  }
}

/** @returns {object} 一份参数完整的后处理文档。 */
function postDoc() {
  return {
    version: 1,
    colorSpace: 'linear',
    bloom: {
      threshold: 1,
      intensity: 0.8,
      scatter: 0.7,
      tint: [1, 1, 1],
      downscale: 2,
      maxIterations: 6,
      skipIterations: 1,
    },
    chromaticAberration: 0.5,
  }
}

test('流畅模式:默认关闭,坏值与存储异常都回退为关闭', () => {
  assert.equal(readSmoothMode(memoryStorage()), false)
  assert.equal(readSmoothMode(memoryStorage({ [SMOOTH_KEY]: '0' })), false)
  assert.equal(readSmoothMode(memoryStorage({ [SMOOTH_KEY]: '1' })), true)
  for (const value of ['true', 'yes', 'on', '', ' 1', '2']) {
    assert.equal(readSmoothMode(memoryStorage({ [SMOOTH_KEY]: value })), false, value)
  }
  assert.equal(readSmoothMode(null), false)
  assert.equal(readSmoothMode({ getItem() { throw new Error('denied') } }), false)
})

test('流畅模式:写入 1/0 并能读回,存储不可用时返回 false', () => {
  const store = memoryStorage()
  assert.equal(writeSmoothMode(true, store), true)
  assert.equal(store.data.get(SMOOTH_KEY), '1')
  assert.equal(readSmoothMode(store), true)

  assert.equal(writeSmoothMode(false, store), true)
  assert.equal(store.data.get(SMOOTH_KEY), '0')
  assert.equal(readSmoothMode(store), false)

  assert.equal(writeSmoothMode(true, null), false)
  assert.equal(writeSmoothMode(true, { setItem() { throw new Error('quota') } }), false)
})

test('像素预算:默认 220 万,流畅模式 110 万', () => {
  assert.equal(LIVE2D_FRAME_PIXELS.normal, 2_200_000)
  assert.equal(LIVE2D_FRAME_PIXELS.smooth, 1_100_000)
  assert.equal(live2dPixelBudget(false), 2_200_000)
  assert.equal(live2dPixelBudget(true), 1_100_000)
})

test('渲染分辨率:流畅预算压到更低倍率,且不低于 1', () => {
  const width = 1280
  const height = 720
  const normal = renderResolution(width, height, 2)
  const smooth = renderResolution(width, height, 2, live2dPixelBudget(true))

  assert.equal(normal, renderResolution(width, height, 2, LIVE2D_FRAME_PIXELS.normal))
  assert.ok(smooth < normal, `流畅档应低于默认档：${smooth} / ${normal}`)
  assert.ok(width * height * smooth * smooth <= 1_100_000 + 1)
  // 4K 连 1× 都超预算，下限仍锁在 1。
  assert.equal(renderResolution(3840, 2160, 2, live2dPixelBudget(true)), 1)
  // 预算缺失或无效时回退默认档，不产生 NaN。
  assert.equal(renderResolution(width, height, 2, 0), normal)
  assert.equal(renderResolution(width, height, 2, Number.NaN), normal)
  assert.equal(renderResolution(width, height, 2, -1), normal)
})

test('后处理:流畅模式关掉泛光与色差,postProcessActive 为 false', () => {
  const normal = postProcessSettings(postDoc())
  assert.equal(normal.intensity, 0.8)
  assert.ok(normal.chroma > 0)
  assert.equal(postProcessActive(normal), true)

  const smooth = postProcessSettings(postDoc(), postProcessOptions(true))
  assert.equal(smooth.intensity, 0)
  assert.equal(smooth.chroma, 0)
  assert.equal(postProcessActive(smooth), false)

  // 关闭流畅模式时恢复原值。
  const restored = postProcessSettings(postDoc(), postProcessOptions(false))
  assert.equal(restored.intensity, 0.8)
  assert.equal(restored.chroma, normal.chroma)
  assert.equal(postProcessActive(restored), true)
})

test('后处理:只关一项时另一项仍可生效', () => {
  const bloomOff = postProcessSettings(postDoc(), { bloom: false })
  assert.equal(bloomOff.intensity, 0)
  assert.ok(bloomOff.chroma > 0)
  assert.equal(postProcessActive(bloomOff), true)

  const chromaOff = postProcessSettings(postDoc(), { chroma: false })
  assert.ok(chromaOff.intensity > 0)
  assert.equal(chromaOff.chroma, 0)
  assert.equal(postProcessActive(chromaOff), true)
})
