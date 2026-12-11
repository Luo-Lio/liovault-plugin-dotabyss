import assert from 'node:assert/strict'
import test from 'node:test'
import {
  characterBatchGroups,
  characterStoryGroups,
  mergeOverlayEntries,
} from '../../viewer/app/games/dotabyss/dotabyss-batch.js'

const roster = {
  art_id: '100100100',
  skins: [
    {
      art_id: '100100100',
      variants: {
        G: { art_id: '100100100G' },
        X: { art_id: '100100100X' },
      },
    },
    {
      art_id: '100200100',
      variants: { G: { art_id: '100200100G' } },
    },
  ],
  live2d: [{ id: 'l2d_1001' }],
}

const characters = [
  { id: '1001', name: '角色一', roster },
  { id: '2002', name: '角色二', roster: { art_id: '200200200', skins: [], live2d: [] } },
  { id: '3003', name: '旧角色' },
]

const entries = [
  { kind: 'voice', group: 'outv_100100100' },
  { kind: 'voice', group: 'hmn_10010010001' },
  { kind: 'voice', group: 'hmr_10010010011' },
  { kind: 'voice', group: 'hmn_10020010001' },
  { kind: 'voice', group: 'hmn_20020020001' },
  { kind: 'voice', group: 'outv_999999999' },
  { kind: 'story', group: 'hmn_99999999901' },
  { kind: 'voice', group: 'hmn_10010010001' },
]

test('characterBatchGroups:立绘取衣装变体与 Live2D,语音按九位立绘前缀归类', () => {
  const groups = characterBatchGroups(characters, entries)
  assert.deepEqual(groups['1001'], {
    sprites: ['CharaStand100100100G', 'CharaStand100100100X', 'CharaStand100200100G', 'l2d_1001'],
    voice: ['hmn_10010010001', 'hmn_10020010001', 'hmr_10010010011', 'outv_100100100'],
  })
  assert.deepEqual(groups['2002'], {
    sprites: [],
    voice: ['hmn_20020020001'],
  })
})

test('characterBatchGroups:优先使用角色目录里的官方 voiceGroups', () => {
  const official = {
    ...roster,
    voiceGroups: ['outv_100100100', 'hmn_10010010001', 'hmr_10010010011'],
  }
  const groups = characterBatchGroups([{ id: '1001', roster: official }], [])

  assert.deepEqual(groups['1001'].voice, [
    'hmn_10010010001',
    'hmr_10010010011',
    'outv_100100100',
  ])
})

test('characterBatchGroups:voiceGroups 与已下载索引组去重', () => {
  const official = { ...roster, voiceGroups: ['outv_100100100'] }
  const groups = characterBatchGroups(
    [{ id: '1001', roster: official }],
    [{ kind: 'voice', group: 'outv_100100100' }],
  )

  assert.deepEqual(groups['1001'].voice, ['outv_100100100'])
})

test('characterBatchGroups:语音文档已入库时过滤已完成且有文件的语音与立绘组', () => {
  const groups = characterBatchGroups(
    [{ id: '1001', roster: { ...roster, voice: { count: 3 }, voiceGroups: [
      'outv_100100100', 'hmn_10010010001', 'hmn_10010010002', 'hmr_10010010011',
    ] } }],
    [
      { kind: 'voice', group: 'hmn_10010010001', complete: true, files: [{ path: 'voice.m4a' }] },
      { kind: 'voice', group: 'hmn_10010010001', complete: false, files: [] },
      { kind: 'voice', group: 'hmn_10010010002', complete: true, files: [{ path: 'voice-a.m4a' }] },
      { kind: 'voice', group: 'hmn_10010010002', complete: true, files: [{ path: 'voice-b.m4a' }] },
      { kind: 'charastand', group: 'CharaStand100100100G', complete: true, files: [{ path: 'stand.png' }] },
      { kind: 'charastand', group: 'CharaStand100100100G', complete: false, files: [] },
      { kind: 'charastand', group: 'CharaStand100200100G', complete: true, files: [{ path: 'stand-2.png' }] },
      { kind: 'live2d', group: 'l2d_1001', complete: true, files: [{ path: 'model.json' }] },
      { kind: 'voice', group: 'hmr_10010010011', complete: true, files: [] },
      { kind: 'voice', group: 'outv_100100100', complete: false, files: [{ path: 'pending' }] },
    ],
  )

  assert.deepEqual(groups['1001'], {
    sprites: ['CharaStand100100100G', 'CharaStand100100100X'],
    voice: ['hmn_10010010001', 'hmr_10010010011', 'outv_100100100'],
  })
})

test('characterBatchGroups:语音文档没入库时保留图鉴语音的下载入口', () => {
  // 增量下载可能只把 `outv_` 语音文件写进索引，语音文档仍是空的；页面会显示
  // “未下载 · N 组可下载”，此时不能因为组已完成就禁用下载按钮。
  const groups = characterBatchGroups(
    [{ id: '1001', roster: { ...roster, voice: null, voiceGroups: ['outv_100100100'] } }],
    [{ kind: 'voice', group: 'outv_100100100', complete: true, files: [{ path: 'voice.m4a' }] }],
  )

  assert.deepEqual(groups['1001'].voice, ['outv_100100100'])
})

test('characterBatchGroups:没有语音文档的剧情语音下载后不再显示待下载', () => {
  // `hmr_`/`hmn_` 剧情语音不生成语音文档，文件齐全就是已下载。
  const groups = characterBatchGroups(
    [{ id: '1001', roster: { ...roster, voice: null, voiceGroups: ['hmr_10010010011'] } }],
    [{ kind: 'voice', group: 'hmr_10010010011', complete: true, files: [{ path: 'voice.m4a' }] }],
  )

  assert.deepEqual(groups['1001'].voice, [])
})

test('characterBatchGroups:没有 roster 的旧角色返回空分组,不猜资源名', () => {
  const groups = characterBatchGroups([{ id: '3003' }], entries)
  assert.deepEqual(groups, { 3003: { sprites: [], voice: [] } })
})

test('characterBatchGroups:非 voice 条目与不匹配的前缀都不进语音组', () => {
  const groups = characterBatchGroups(
    [{ id: '1001', roster }],
    [
      { kind: 'story', group: 'hmn_10010010001' },
      { kind: 'voice', group: 'bgm_10010010001' },
      { kind: 'voice', group: 'hmn_99999999901' },
      { kind: 'voice', group: 'outv_100200100' },
    ],
  )
  assert.deepEqual(groups['1001'].voice, ['outv_100200100'])
})

test('characterBatchGroups:坏输入返回空对象或空分组,不抛错', () => {
  assert.deepEqual(characterBatchGroups(null, entries), {})
  assert.deepEqual(characterBatchGroups(characters, null)['1001'], {
    sprites: ['CharaStand100100100G', 'CharaStand100100100X', 'CharaStand100200100G', 'l2d_1001'],
    voice: [],
  })

  const broken = characterBatchGroups([
    null,
    'bad',
    { id: '4004', roster: { art_id: '999999999', skins: [null, { variants: null }], live2d: [null, { id: '' }] } },
  ], [])
  assert.deepEqual(broken, { 4004: { sprites: [], voice: [] } })
})

test('characterBatchGroups:重复的语音组只保留一次并排序', () => {
  const groups = characterBatchGroups(
    [{ id: '1001', roster }],
    [
      { kind: 'voice', group: 'outv_100100100' },
      { kind: 'voice', group: 'outv_100100100' },
      { kind: 'voice', group: 'hmn_10010010001' },
    ],
  )
  assert.deepEqual(groups['1001'].voice, ['hmn_10010010001', 'outv_100100100'])
})

test('characterStoryGroups:hmn 与 men 进角色剧情,hmr 进仅 R18,去重并排序', () => {
  const groups = characterStoryGroups([
    { id: '1001', stories: [
      { key: 'hmr_3' }, { key: 'hmn_2' }, { key: 'men_5' }, { key: 'hmr_1' },
      { key: 'hmn_2' }, { key: 'mas_4' }, { key: '' },
    ] },
    { id: '2002', stories: [] },
    { id: '3003' },
  ])

  assert.deepEqual(groups, {
    1001: { story: ['hmn_2', 'men_5'], r18: ['hmr_1', 'hmr_3'] },
    2002: { story: [], r18: [] },
    3003: { story: [], r18: [] },
  })
})

test('characterStoryGroups:只返回尚未 playable 的 story 与 R18', () => {
  const groups = characterStoryGroups([{
    id: '1001',
    stories: [
      { key: 'hmn_done', playable: true },
      { key: 'hmn_missing', playable: false },
      { key: 'men_unknown' },
      { key: 'hmr_done', playable: true },
      { key: 'hmr_missing', playable: false },
    ],
  }])

  assert.deepEqual(groups['1001'], {
    story: ['hmn_missing', 'men_unknown'],
    r18: ['hmr_missing'],
  })
})

test('characterStoryGroups:坏输入返回空对象并跳过坏角色', () => {
  assert.deepEqual(characterStoryGroups(null), {})
  assert.deepEqual(characterStoryGroups([null, 'bad', {}, { id: '4004', stories: 'bad' }]), {
    4004: { story: [], r18: [] },
  })
})

test('mergeOverlayEntries:同 key 的增量索引覆盖基础条目并识别已有文件', () => {
  const merged = mergeOverlayEntries(
    [
      { key: 'same', kind: 'voice', group: 'old', complete: false, files: [] },
      { key: 'base', kind: 'bg', group: 'bg', complete: true, files: [{ path: 'bg.png' }] },
    ],
    [
      { key: 'same', kind: 'voice', group: 'new', files: [{ role: 'audio', path: 'voice.m4a' }] },
      { key: 'added', kind: 'voice', group: 'new', files: [] },
    ],
  )

  assert.deepEqual(merged, [
    { key: 'same', kind: 'voice', group: 'new', files: [{ role: 'audio', path: 'voice.m4a' }], complete: true },
    { key: 'base', kind: 'bg', group: 'bg', complete: true, files: [{ path: 'bg.png' }] },
    { key: 'added', kind: 'voice', group: 'new', files: [], complete: false },
  ])
})
