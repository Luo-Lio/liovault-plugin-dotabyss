import assert from 'node:assert/strict'
import test from 'node:test'
import {
  STORY_SERIES,
  groupStoriesBySeries,
  isR18Story,
  storyCoverModel,
  storySeriesId,
} from '../../viewer/app/games/dotabyss/dotabyss-story-series.js'

/** @param {string} key - 剧情键。 @param {string} series - 系列。 @returns {object} 剧情。 */
function story(key, series) {
  return { key, series, title: key }
}

test('分类:固定三类,顺序与 R18 标记稳定', () => {
  assert.deepEqual(STORY_SERIES.map((item) => item.id), ['chara', 'home', 'tavern'])
  assert.deepEqual(STORY_SERIES.map((item) => item.label), ['角色剧情', '日常', 'R18'])
  assert.deepEqual(STORY_SERIES.map((item) => item.r18), [false, false, true])
})

test('系列:未登记的系列与缺失字段都归为未知', () => {
  assert.equal(storySeriesId(story('hmn_10010100001', 'chara')), 'chara')
  assert.equal(storySeriesId(story('mas_1001000101', 'main')), '')
  assert.equal(storySeriesId({}), '')
  assert.equal(storySeriesId(null), '')
})

test('R18:按系列判定,键前缀兜底', () => {
  assert.equal(isR18Story(story('hmr_10010100012', 'tavern')), true)
  assert.equal(isR18Story(story('hmr_10010100012', '')), true)
  assert.equal(isR18Story(story('hmn_10010100001', 'chara')), false)
  assert.equal(isR18Story(null), false)
})

test('封面模型:只有 R18 剧情键能推出模型 id', () => {
  assert.equal(storyCoverModel('hmr_10010100012'), 'l2d_10010100012')
  assert.equal(storyCoverModel('hmn_10010100001'), '')
  assert.equal(storyCoverModel('hmr_bad'), '')
  assert.equal(storyCoverModel(''), '')
})

test('分组:保留原下标,空组不返回,未知系列不进任何组', () => {
  const stories = [
    story('hmn_10010100001', 'chara'),
    story('men_10010100001', 'home'),
    story('hmr_10010100012', 'tavern'),
    story('hmn_10010100002', 'chara'),
    story('mas_1001000101', 'main'),
  ]
  const groups = groupStoriesBySeries(stories)
  assert.deepEqual(groups.map((group) => group.id), ['chara', 'home', 'tavern'])
  assert.deepEqual(groups[0].items.map((item) => item.index), [0, 3])
  assert.deepEqual(groups[1].items.map((item) => item.index), [1])
  assert.deepEqual(groups[2].items.map((item) => item.index), [2])
  assert.equal(groups[2].r18, true)
})

test('分组:空输入与非法输入返回空数组', () => {
  assert.deepEqual(groupStoriesBySeries([]), [])
  assert.deepEqual(groupStoriesBySeries(null), [])
  assert.deepEqual(groupStoriesBySeries([story('mas_1', 'main')]), [])
})
