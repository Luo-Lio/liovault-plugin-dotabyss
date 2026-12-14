import assert from 'node:assert/strict'
import test from 'node:test'
import {
  DEFAULT_MOSAIC_SCALE,
  MOSAIC_KEY,
  MOSAIC_LEVELS,
  normalizeMosaicScale,
  readMosaicScale,
  writeMosaicScale,
} from '../../viewer/app/core/playback-settings.js'
import { scaledMosaicSize } from '../../viewer/app/games/dotabyss/live2d-materials.js'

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

test('马赛克档位:四档,默认 0.5,非法值归一成默认', () => {
  assert.deepEqual([...MOSAIC_LEVELS], [1, 0.5, 0.25, 0])
  assert.equal(DEFAULT_MOSAIC_SCALE, 0.5)
  assert.equal(normalizeMosaicScale(1), 1)
  assert.equal(normalizeMosaicScale('0.5'), 0.5)
  assert.equal(normalizeMosaicScale(0.25), 0.25)
  assert.equal(normalizeMosaicScale(0), 0)
  assert.equal(normalizeMosaicScale('0'), 0)
  for (const value of [-1, 0.75, 2, Number.NaN, null, undefined, '', 'weak', false, true]) {
    assert.equal(normalizeMosaicScale(value), 0.5, String(value))
  }
})

test('马赛克档位:读取默认 0.5,坏值与存储异常都回落', () => {
  assert.equal(readMosaicScale(memoryStorage()), 0.5)
  assert.equal(readMosaicScale(memoryStorage({ [MOSAIC_KEY]: '1' })), 1)
  assert.equal(readMosaicScale(memoryStorage({ [MOSAIC_KEY]: '0.5' })), 0.5)
  assert.equal(readMosaicScale(memoryStorage({ [MOSAIC_KEY]: '0.25' })), 0.25)
  assert.equal(readMosaicScale(memoryStorage({ [MOSAIC_KEY]: '0' })), 0)
  for (const value of ['true', 'yes', '', ' 0.5', '0.75']) {
    assert.equal(readMosaicScale(memoryStorage({ [MOSAIC_KEY]: value })), 0.5, value)
  }
  assert.equal(readMosaicScale(null), 0.5)
  assert.equal(readMosaicScale({ getItem() { throw new Error('denied') } }), 0.5)
})

test('马赛克档位:写入合法值并能读回,非法值写默认档,存储不可用返回 false', () => {
  const store = memoryStorage()
  assert.equal(writeMosaicScale(0.25, store), true)
  assert.equal(store.data.get(MOSAIC_KEY), '0.25')
  assert.equal(readMosaicScale(store), 0.25)

  assert.equal(writeMosaicScale(0, store), true)
  assert.equal(readMosaicScale(store), 0)

  assert.equal(writeMosaicScale(1, store), true)
  assert.equal(readMosaicScale(store), 1)

  assert.equal(writeMosaicScale(0.75, store), true)
  assert.equal(store.data.get(MOSAIC_KEY), '0.5')

  assert.equal(writeMosaicScale(0.5, null), false)
  assert.equal(writeMosaicScale(0.5, { setItem() { throw new Error('quota') } }), false)
})

test('马赛克块大小:按档位缩放,非法值回落到原档', () => {
  assert.equal(scaledMosaicSize(10, 1), 10)
  assert.equal(scaledMosaicSize(10, 0.5), 5)
  assert.equal(scaledMosaicSize(10, 0.25), 2.5)
  // 缺省与非法值都用原尺寸，不产生 0、负数或 NaN。
  assert.equal(scaledMosaicSize(10), 10)
  assert.equal(scaledMosaicSize(10, 0), 10)
  assert.equal(scaledMosaicSize(10, -1), 10)
  assert.equal(scaledMosaicSize(10, Number.NaN), 10)
  assert.equal(scaledMosaicSize(0, 1), 10)
  assert.equal(scaledMosaicSize(Number.NaN, 1), 10)
  // 极端缩放仍留下一个正数，着色器不会除零。
  assert.ok(scaledMosaicSize(10, 1e-9) > 0)
})
