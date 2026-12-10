import assert from 'node:assert/strict'
import test from 'node:test'

import { buildArchive, storyGroupKey } from '../../viewer/app/games/dotabyss/dotabyss-archive.js'

/** @param {string} key - 剧情键。 @param {string} series - 系列。 @param {string} title - 标题。 @param {string} [characterId] - 角色。 @param {boolean} [playable] - 可播放。 @returns {object} 目录剧情。 */
function story(key, series, title, characterId = '', playable = false) {
  return { key, series, title, character_id: characterId, playable, blockers: [], program_path: `stories/${key}.json` }
}

/** @returns {object} 合成目录。 */
function catalog() {
  return {
    characters: [
      { id: '1001', name: '测试角色', portrait_key: 'chara/1001' },
      { id: '1002', name: '无剧情角色', portrait_key: 'chara/1002' },
    ],
    stories: [
      story('mas_1001000101', 'main', '序章之一'),
      story('mas_1001000201', 'main', '序章之二', '', true),
      story('mas_1001010101', 'main', '第一章'),
      story('evs_10200010101', 'side', '活动一'),
      story('evs_10200010201', 'side', '活动二', '', true),
      story('evs_10220010101', 'side', '活动三'),
      story('hmn_10010100001', 'chara', '角色剧情', '1001'),
      story('men_10010100001', 'home', '日常剧情', '1001', true),
      story('hmr_10010100111', 'tavern', '酒馆剧情', '1001'),
      story('xyz_1', 'other', '未归类剧情'),
    ],
  }
}

test('归组:主线与支线按剧情键前六位分组,组名取第一条标题', () => {
  const archive = buildArchive(catalog())
  assert.deepEqual(archive.main.map((group) => group.key), ['100100', '100101'])
  assert.equal(archive.main[0].title, '序章之一')
  assert.deepEqual(archive.main[0].stories.map((item) => item.key), ['mas_1001000101', 'mas_1001000201'])
  assert.equal(archive.main[0].playable, 1)
  assert.deepEqual(archive.side.map((group) => group.key), ['102000', '102200'])
  assert.equal(archive.side[0].stories.length, 2)
})

test('角色:角色剧情、日常与 R18 都归到 character_id,没有剧情的角色仍保留', () => {
  const archive = buildArchive(catalog())
  const main = archive.characters[0]
  assert.equal(main.id, '1001')
  assert.deepEqual(main.stories.map((item) => item.series), ['chara', 'tavern', 'home'])
  assert.equal(main.playable, 1)
  assert.equal(archive.characters[1].stories.length, 0)
})

test('角色:新代际 roster 覆盖全部角色,剧情角色不在 roster 时追加', () => {
  const archive = buildArchive({
    characters: [
      { id: '1001', name: '剧情角色', portrait_key: 'chara/1001' },
      { id: '1003', name: '旧目录角色', portrait_key: 'chara/1003' },
    ],
    roster: [
      { id: '1002', name: '无剧情角色', art_id: '100200100', skins: [], live2d: [], voice: null },
      { id: '1001', name: '剧情角色', art_id: '100100100', skins: [], live2d: [], voice: { path: 'voices/1001.json', count: 2 } },
    ],
    stories: [
      story('hmn_10010010001', 'chara', '角色剧情', '1001', true),
      story('hmn_10030010001', 'chara', '旧目录剧情', '1003'),
    ],
  })

  // 顺序跟 roster；不在 roster 里的剧情角色追加在末尾，章节不丢。
  assert.deepEqual(archive.characters.map((item) => item.id), ['1002', '1001', '1003'])
  assert.equal(archive.characters[0].stories.length, 0)
  assert.equal(archive.characters[1].stories[0].key, 'hmn_10010010001')
  assert.equal(archive.characters[1].portrait_key, 'chara/1001')
  assert.equal(archive.characters[1].roster.voice.path, 'voices/1001.json')
  assert.equal(archive.characters[2].roster, null)
  assert.equal(archive.stats.characters, 3)
})

test('角色:没有 roster 的旧目录沿用 characters 顺序', () => {
  const archive = buildArchive(catalog())
  assert.deepEqual(archive.characters.map((item) => item.id), ['1001', '1002'])
  assert.equal(archive.characters[0].roster, null)
})

test('统计:章节、单集、角色与总剧情数来自目录,不混入未归类项', () => {
  const archive = buildArchive(catalog())
  assert.deepEqual(archive.stats, {
    mainChapters: 2,
    mainEpisodes: 3,
    sideChapters: 2,
    sideEpisodes: 3,
    characters: 2,
    stories: 10,
    playable: 3,
  })
})

test('未归类:无法归入任何视图的剧情显式返回,不静默丢弃', () => {
  const archive = buildArchive(catalog())
  assert.deepEqual(archive.unassigned.map((item) => item.key), ['xyz_1'])
})

test('边界:空目录得到全零统计与空列表', () => {
  const archive = buildArchive({ characters: [], stories: [] })
  assert.deepEqual(archive.main, [])
  assert.deepEqual(archive.side, [])
  assert.deepEqual(archive.characters, [])
  assert.deepEqual(archive.unassigned, [])
  assert.equal(archive.stats.mainChapters, 0)
  assert.equal(archive.stats.mainEpisodes, 0)
  assert.equal(archive.stats.stories, 0)
})

test('边界:不符合剧情键形状的剧情不会进入分组', () => {
  assert.equal(storyGroupKey('mas_1001000101'), '100100')
  assert.equal(storyGroupKey('mas_abc'), null)
  assert.equal(storyGroupKey('other_123456'), null)
  const archive = buildArchive({
    characters: [],
    stories: [story('mas_abc', 'main', '坏键'), story('evs_', 'side', '坏键')],
  })
  assert.equal(archive.main.length, 0)
  assert.equal(archive.side.length, 0)
  assert.deepEqual(archive.unassigned.map((item) => item.key), ['mas_abc', 'evs_'])
})
