import assert from 'node:assert/strict'
import test from 'node:test'
import {
  applyCatalogOverlay,
  assetFilePathUrl,
  assetImageUrl,
  assetSections,
  catalogUrl,
  characterPortraitUrl,
  entryImageUrl,
  findDotabyssGeneration,
  formatBytes,
  gameAssetBase,
  indexedIconUrl,
  kindLabel,
  loadDotabyssCatalog,
  loadDotabyssOverlay,
  loadDotabyssProgram,
  parseCatalog,
  parseCharacterVoice,
  parsePortraitScene,
  parseProgram,
  programAssetUrls,
  programUrl,
  derivedPathUrl,
  safeRelativePath,
  storyBlockReason,
  viewOverlayUrl,
} from '../../viewer/app/games/dotabyss/dotabyss-catalog.js'
import { res } from './helpers.mjs'

const SOURCE = { asset_version: 'v1', catalog_hash: 'a'.repeat(64) }

/** @returns {object} 一份形状完整、身份正确的目录文档。 */
function catalogDoc() {
  return {
    schema: 1,
    game: 'dotabyss',
    generation: 'g0001',
    source: { ...SOURCE },
    source_mode: 'offline_snapshot',
    characters: [{ id: 'ch1', name: '测试角色', portrait_key: 'Characters/ch1/portrait.png' }],
    stories: [{
      key: 's1', title: '第一话', series: '主线', character_id: 'ch1',
      playable: true, blockers: [], missing: [], warnings: [], ignored_count: 0,
      program_path: 'stories/s1.json',
    }],
  }
}

/** @returns {object} 一份覆盖全部事件类型的程序文档。 */
function programDoc() {
  return {
    schema: 1,
    game: 'dotabyss',
    generation: 'g0001',
    source: { ...SOURCE },
    source_mode: 'offline_snapshot',
    story_key: 's1',
    canvas: { width: 1920, height: 1080 },
    dot_stage: false,
    events: [
      ['b', 'Bg/room.png', 'bg_001'],
      ['+', 'chara_1', 'Characters/ch1/stand.png', '100100100G', '测试角色', 0],
      ['x', 'chara_1', 62.5],
      ['y', 'chara_1', 12],
      ['s', 'chara_1', 1.2],
      ['f', 'chara_1', 'FaceHappy'],
      ['e', 'chara_1', 'Anger', 'CONT'],
      ['m', '测试角色', '你好。', 'chara_1'],
      ['n', '窗外下着雨。', 'c'],
      ['h', 'chara_1'],
      ['sh', 'chara_1'],
      ['se', 'assets/se/abc/se4800018.wav'],
      ['clr'],
    ],
    ignored: [{ command: 'zoom', count: 2 }],
    missing: ['背景:bg_missing'],
    warnings: ['无效跳转:nowhere'],
  }
}

test('相对路径:按 POSIX 段解析,拒绝点段、反斜杠、绝对地址与编码绕过', () => {
  assert.deepEqual(safeRelativePath('stories/s1.json'), ['stories', 's1.json'])
  assert.deepEqual(safeRelativePath('stories/2026/第 1 话.json'), ['stories', '2026', '第 1 话.json'])
  for (const bad of ['', '.', '..', './a', 'a/./b', 'a/../b', '/a', '//remote/x', 'https://remote/x',
    'C:/x', 'a\\b', 'a//b', 'a?x=1', 'a#frag', 'a/%2e%2e/b', 'a/%2E/b', 'a/%2F/b', 'a/%5C/b',
    'a/%00', 'a/%ZZ', 'a/\u0000']) {
    assert.throws(() => safeRelativePath(bad), undefined, bad)
  }
  assert.throws(() => safeRelativePath(null))
})

test('地址:派生文档使用稳定路径,资源使用稳定游戏根', () => {
  assert.equal(catalogUrl('/lib', 'g0001'), '/lib/derived/dotabyss/catalog.json')
  assert.equal(catalogUrl('/', 'g 1'), '/derived/dotabyss/catalog.json')
  assert.equal(programUrl('/lib', 'g0001', 'stories/第 1 话.json'),
    '/lib/derived/dotabyss/stories/%E7%AC%AC%201%20%E8%AF%9D.json')
  assert.equal(derivedPathUrl('/lib', 'g0001', 'voices/1001.json'),
    '/lib/derived/dotabyss/voices/1001.json')
  assert.equal(gameAssetBase('/lib'), '/lib/dotabyss')
  assert.equal(gameAssetBase('/'), '/dotabyss')
  for (const generation of ['', '.', '..', 'g/1', 'g\\1', null]) {
    assert.throws(() => catalogUrl('/lib', generation))
  }
})

test('音频地址:代际内相对路径按段编码,拒绝越界路径', () => {
  assert.equal(assetFilePathUrl('/lib/dotabyss', 'assets/se/ab12/se1.wav'),
    '/lib/dotabyss/assets/se/ab12/se1.wav')
  // 根地址带尾斜杠时不能拼出双斜杠。
  assert.equal(assetFilePathUrl('/lib/dotabyss/', 'assets/se/se1.wav'),
    '/lib/dotabyss/assets/se/se1.wav')
  assert.equal(assetFilePathUrl('/lib', 'assets/se/第 1 话.wav'),
    '/lib/assets/se/%E7%AC%AC%201%20%E8%AF%9D.wav')
  for (const bad of ['', '../x.wav', '/abs.wav', 'a\\b.wav', 'a/../b.wav', 'a?x=1']) {
    assert.throws(() => assetFilePathUrl('/lib', bad), undefined, bad)
  }
})

test('目录:严格校验身份、来源与字段,未知顶层字段不进结果', () => {
  const parsed = parseCatalog(catalogDoc(), { generation: 'g0001', source: SOURCE })
  assert.deepEqual(parsed.stories[0], {
    key: 's1', title: '第一话', series: '主线', character_id: 'ch1', part: 1, parts: 1,
    playable: true, blockers: [], missing: [], warnings: [], ignored_count: 0,
    program_path: 'stories/s1.json',
  })
  assert.equal(parsed.characters[0].id, 'ch1')
  assert.equal(parsed.extra, undefined)
  assert.deepEqual(parsed.roster, [])

  const empty = catalogDoc()
  empty.characters = []
  empty.stories = []
  assert.deepEqual(parseCatalog(empty, { generation: 'g0001', source: SOURCE }).stories, [])
})

/** @returns {object} 一份覆盖皮肤、动态与语音的角色目录记录。 */
function rosterDoc() {
  return {
    id: 'ch1',
    name: '测试角色',
    art_id: '100100100',
    skins: [{
      skin_id: 10,
      art_id: '100100100',
      label: '基本衣装',
      order: 1,
      variants: {
        G: {
          art_id: '100100100G',
          key: 'CharaStand100100100G.prefab',
          image: 'assets/charastand/ab/chara_g.png',
          scene: 'portraits/ab.json',
          icon: 'assets/icon/ab/icon_g.png',
        },
        X: {
          art_id: '100100100X',
          key: 'CharaStand100100100X.prefab',
          image: null,
          scene: 'portraits/cd.json',
          icon: null,
        },
      },
    }],
    live2d: [{ id: 'l2d_10010010012', path: 'live2d/l2d_10010010012.json' }],
    live2dGroups: [],
    voice: { path: 'voices/ch1.json', count: 4 },
    voiceGroups: ['hmn_10010010001', 'hmr_10010010011', 'outv_100100100'],
  }
}

test('角色目录:皮肤 G/X、动态与语音索引按白名单解析', () => {
  const doc = catalogDoc()
  doc.roster = [rosterDoc()]

  const parsed = parseCatalog(doc, { generation: 'g0001', source: SOURCE })

  assert.deepEqual(parsed.roster, [rosterDoc()])
  // 只保留 G 与 X；缺省的可选路径归一为 null。
  assert.equal(parsed.roster[0].skins[0].variants.X.image, null)
  assert.equal(parsed.roster[0].skins[0].variants.X.icon, null)
})

test('角色目录:重复角色、坏立绘 id、越界路径与非法字段都拒绝', () => {
  const expected = { generation: 'g0001', source: SOURCE }
  const mutations = [
    (doc) => { doc.roster = {} },
    (doc) => { doc.roster = [rosterDoc(), rosterDoc()] },
    (doc) => { doc.roster[0].art_id = '1001001' },
    (doc) => { doc.roster[0].name = '' },
    (doc) => { doc.roster[0].skins[0].art_id = '10010010' },
    (doc) => { doc.roster[0].skins[0].order = 0 },
    (doc) => { doc.roster[0].skins[0].variants.Y = rosterDoc().skins[0].variants.G },
    (doc) => { doc.roster[0].skins[0].variants.G.image = '../escape.png' },
    (doc) => { doc.roster[0].skins[0].variants.G.scene = 'a\\b.json' },
    (doc) => { doc.roster[0].skins[0].variants.G.key = '' },
    (doc) => { doc.roster[0].live2d[0].id = 'model_1' },
    (doc) => { doc.roster[0].live2d[0].path = '/abs.json' },
    (doc) => { doc.roster[0].voice.count = -1 },
    (doc) => { doc.roster[0].voice.path = '../voices.json' },
    (doc) => { doc.roster[0].voiceGroups = 'hmn_10010010001' },
    (doc) => { doc.roster[0].voiceGroups = ['chara_100100100'] },
    (doc) => { doc.roster[0].voiceGroups = ['hmn_10010010001/../x'] },
  ]
  for (const apply of mutations) {
    const doc = catalogDoc()
    doc.roster = [rosterDoc()]
    apply(doc)
    assert.throws(() => parseCatalog(doc, expected))
  }
})

test('目录:续篇序号可选,缺省为 1;越界或非整数拒绝', () => {
  const doc = catalogDoc()
  doc.stories[0].part = 2
  doc.stories[0].parts = 3
  const parsed = parseCatalog(doc, { generation: 'g0001', source: SOURCE })
  assert.equal(parsed.stories[0].part, 2)
  assert.equal(parsed.stories[0].parts, 3)

  for (const [part, parts] of [[0, 1], [2, 1], [1, 0], [1.5, 2], ['2', 3]]) {
    const bad = catalogDoc()
    bad.stories[0].part = part
    bad.stories[0].parts = parts
    assert.throws(() => parseCatalog(bad, { generation: 'g0001', source: SOURCE }), undefined, `${part}/${parts}`)
  }
})

test('目录:版本、游戏、来源与 source_mode 任何一处不符都拒绝', () => {
  const expected = { generation: 'g0001', source: SOURCE }
  const mutations = [
    (doc) => { doc.schema = 2 },
    (doc) => { doc.game = 'tskx' },
    (doc) => { doc.source = { ...SOURCE, asset_version: 'v2' } },
    (doc) => { doc.source = { ...SOURCE, catalog_hash: 'b'.repeat(64) } },
    (doc) => { doc.source = { asset_version: 'v1' } },
    (doc) => { doc.source_mode = 'online' },
    (doc) => { delete doc.source_mode },
  ]
  for (const apply of mutations) {
    const doc = catalogDoc()
    apply(doc)
    assert.throws(() => parseCatalog(doc, expected))
  }
  assert.throws(() => parseCatalog(null, expected))
  assert.throws(() => parseCatalog(catalogDoc(), { generation: 'g0001' }))
})

test('目录:官方 CDN 与本机快照两种来源模式都放行且原样保留', () => {
  const expected = { generation: 'g0001', source: SOURCE }
  for (const mode of ['offline_snapshot', 'official_cdn']) {
    const doc = catalogDoc()
    doc.source_mode = mode
    assert.equal(parseCatalog(doc, expected).source_mode, mode)
    const program = programDoc()
    program.source_mode = mode
    assert.deepEqual(
      parseProgram(program, { ...expected, storyKey: 's1' }).events,
      parseProgram(programDoc(), { ...expected, storyKey: 's1' }).events,
    )
  }
})

test('目录:角色与章节字段、唯一性、引用和路径安全都要校验', () => {
  const expected = { generation: 'g0001', source: SOURCE }
  const mutations = [
    (doc) => { doc.characters = [{ id: 'ch1', name: '', portrait_key: 'k' }] },
    (doc) => { doc.characters = [{ id: 'ch1', name: 'A' }] },
    (doc) => { doc.characters = [{ id: 'ch1', name: 'A', portrait_key: 'k' }, { id: 'ch1', name: 'B', portrait_key: 'k' }] },
    (doc) => { doc.stories = [{ ...doc.stories[0], key: '' }] },
    (doc) => { doc.stories = [{ ...doc.stories[0], title: '' }] },
    (doc) => { doc.stories = [{ ...doc.stories[0], series: '' }] },
    (doc) => { doc.stories = [{ ...doc.stories[0], playable: 'yes' }] },
    (doc) => { doc.stories = [{ ...doc.stories[0], blockers: 'none' }] },
    (doc) => { doc.stories = [{ ...doc.stories[0], blockers: [7] }] },
    (doc) => { doc.stories = [{ ...doc.stories[0], missing: 'none' }] },
    (doc) => { doc.stories = [{ ...doc.stories[0], warnings: [7] }] },
    (doc) => { doc.stories = [{ ...doc.stories[0], ignored_count: -1 }] },
    (doc) => { doc.stories = [{ ...doc.stories[0], ignored_count: 1.5 }] },
    (doc) => { doc.stories = [{ ...doc.stories[0], character_id: 'missing' }] },
    (doc) => { doc.stories = [{ ...doc.stories[0], program_path: '../escape.json' }] },
    (doc) => { doc.stories = [{ ...doc.stories[0], program_path: 'a\\b.json' }] },
    (doc) => { doc.stories = [doc.stories[0], { ...doc.stories[0] }] },
  ]
  for (const apply of mutations) {
    const doc = catalogDoc()
    apply(doc)
    assert.throws(() => parseCatalog(doc, expected))
  }
})

/** @returns {object} 一份 v2 命令流程序。 */
function commandProgramDoc() {
  return {
    ...programDoc(),
    version: 2,
    commands: [
      { op: 'bg', args: ['abg001'], source: 0, resource: 'assets/bg/abcd/abg001.png' },
      { op: 'charaload', args: ['chara_1', '100100100G', '甲'], source: 1 },
      { op: 'message', args: ['甲', '你好'], source: 2, dialogue: 0, speaker: '甲', text: '你好', actor: 'chara_1' },
      { op: 'seplay', args: ['setag1', 'se1'], source: 3, async: true, skipMode: 'CONT', delay: 0.2, audio: 'assets/se/abcd/se1.wav' },
      { op: 'prefabshowall', args: ['alleffect_0', 'Rain/Prefabs/NovelEF_HeavyRain000'], source: 4, effect: 'effects/470fdc4ec13b90a2.json' },
    ],
    actors: {
      chara_1: { id: '100100100G', name: '甲', file: 'assets/charastand/abcd/chara.png' },
    },
    dialogue: 1,
  }
}

test('程序:v2 命令流被校验并保留等待、异步与角色表', () => {
  const expected = { generation: 'g0001', source: SOURCE, storyKey: 's1' }
  const parsed = parseProgram(commandProgramDoc(), expected)
  assert.equal(parsed.version, 2)
  assert.equal(parsed.dialogue, 1)
  assert.deepEqual(parsed.actors, {
    chara_1: { id: '100100100G', name: '甲', file: 'assets/charastand/abcd/chara.png' },
  })
  assert.deepEqual(parsed.commands[3], {
    op: 'seplay', args: ['setag1', 'se1'], source: 3, async: true, skipMode: 'CONT', delay: 0.2,
    audio: 'assets/se/abcd/se1.wav',
  })
  // 演出特效的派生路径必须保留，否则播放层拿不到文档地址。
  assert.equal(parsed.commands[4].effect, 'effects/470fdc4ec13b90a2.json')
  assert.deepEqual(programAssetUrls({ entries: [] }, '/lib/g', parsed), [
    '/lib/g/assets/bg/abcd/abg001.png',
    '/lib/g/assets/charastand/abcd/chara.png',
  ])
})

test('程序预载:分层角色跳过兜底立绘,无场景角色与 Spine 贴图仍预载', () => {
  const doc = commandProgramDoc()
  doc.commands = []
  doc.actors = {
    layered: {
      id: '100100100G',
      name: '分层角色',
      file: 'assets/charastand/fallback.png',
      scene: 'portraits/layered.json',
    },
    flat: {
      id: '100100200G',
      name: '合成角色',
      file: 'assets/charastand/flat.png',
    },
    spine: {
      id: '',
      name: '',
      file: 'assets/charastand/spine-fallback.png',
      scene: 'portraits/spine.json',
      spine: {
        skel: 'assets/spine/a/actor.skel',
        atlas: 'assets/spine/a/actor.atlas',
        images: ['assets/spine/a/texture.png'],
      },
    },
  }
  const program = parseProgram(doc, { generation: 'g0001', source: SOURCE, storyKey: 's1' })

  assert.deepEqual(programAssetUrls({ entries: [] }, '/lib/dotabyss', program), [
    '/lib/dotabyss/assets/charastand/flat.png',
    '/lib/dotabyss/assets/spine/a/texture.png',
  ])
})

test('程序:Spine 角色按资源白名单解析,贴图预加载而骨架与 atlas 不用 Image', () => {
  const doc = commandProgramDoc()
  doc.commands = []
  doc.actors = {
    chara_1: {
      id: '',
      name: '',
      spine: {
        skel: 'assets/spine/aa/Chara300101000.skel',
        atlas: 'assets/spine/bb/Chara300101000.atlas',
        images: ['assets/spine/cc/SpineSD.png'],
        animation: 'C_Wait',
        skin: 'face1',
        width: 720,
        height: 840,
        scale: 1.2,
      },
    },
  }
  const parsed = parseProgram(doc, { generation: 'g0001', source: SOURCE, storyKey: 's1' })
  assert.deepEqual(parsed.actors.chara_1.spine, doc.actors.chara_1.spine)
  assert.deepEqual(programAssetUrls({ entries: [] }, '/lib/dotabyss', parsed), [
    '/lib/dotabyss/assets/spine/cc/SpineSD.png',
  ])

  for (const mutate of [
    (actor) => { actor.spine.skel = '../escape.skel' },
    (actor) => { actor.spine.atlas = 'assets\\bad.atlas' },
    (actor) => { actor.spine.images = [] },
    (actor) => { actor.spine.images = ['assets\\bad.png'] },
    (actor) => { actor.spine.width = Number.POSITIVE_INFINITY },
    (actor) => { actor.spine.scale = 0 },
  ]) {
    const invalid = structuredClone(doc)
    mutate(invalid.actors.chara_1)
    assert.throws(() => parseProgram(invalid, { generation: 'g0001', source: SOURCE, storyKey: 's1' }))
  }
})

test('程序:v2 命令与角色表的非法值在播放前阻断', () => {
  const expected = { generation: 'g0001', source: SOURCE, storyKey: 's1' }
  const mutations = [
    (doc) => { doc.version = 3 },
    (doc) => { doc.commands = 'no' },
    (doc) => { doc.commands = [{ op: '', args: [], source: 0 }] },
    (doc) => { doc.commands = [{ op: 'bg', args: 'x', source: 0 }] },
    (doc) => { doc.commands = [{ op: 'bg', args: [1], source: 0 }] },
    (doc) => { doc.commands = [{ op: 'bg', args: [], source: -1 }] },
    (doc) => { doc.commands = [{ op: 'bg', args: [], source: 0, dialogue: 1.5 }] },
    (doc) => { doc.commands = [{ op: 'bg', args: [], source: 0, skipMode: 'ONCE' }] },
    (doc) => { doc.commands = [{ op: 'bg', args: [], source: 0, delay: -1 }] },
    (doc) => { doc.commands = [{ op: 'bg', args: [], source: 0, resource: '../escape.png' }] },
    (doc) => { doc.commands = [{ op: 'bg', args: [], source: 0, audio: 'a\\b.wav' }] },
    (doc) => { doc.commands = [{ op: 'bg', args: [], source: 0, effect: '../escape.json' }] },
    (doc) => { doc.commands = [{ op: 'bg', args: [], source: 0, effect: 'effects\\a.json' }] },
    (doc) => { delete doc.dialogue },
    (doc) => { doc.dialogue = -1 },
    (doc) => { doc.actors = [] },
    (doc) => { doc.actors = { '': { id: 'x' } } },
    (doc) => { doc.actors = { chara_1: { id: '', name: '' } } },
    (doc) => { doc.actors = { chara_1: { id: 'x', file: 'a\\b.png' } } },
  ]
  for (const apply of mutations) {
    const doc = commandProgramDoc()
    apply(doc)
    assert.throws(() => parseProgram(doc, expected), undefined, String(apply))
  }
})

test('程序:v1 事件流仍可读,命令流字段为空', () => {
  const parsed = parseProgram(programDoc(), { generation: 'g0001', source: SOURCE, storyKey: 's1' })
  assert.equal(parsed.version, 1)
  assert.deepEqual(parsed.commands, [])
  assert.deepEqual(parsed.actors, {})
  assert.equal(parsed.dialogue, 2)
})

test('程序:身份、story_key、画布与全部事件类型都校验并规范化', () => {
  const parsed = parseProgram(programDoc(), {
    generation: 'g0001', source: SOURCE, storyKey: 's1',
  })
  assert.deepEqual(parsed.events, programDoc().events)
  assert.deepEqual(parsed.ignored, [{ command: 'zoom', count: 2 }])
  assert.deepEqual(parsed.missing, ['背景:bg_missing'])
  assert.deepEqual(parsed.warnings, ['无效跳转:nowhere'])
  assert.equal(parsed.dot_stage, false)
  assert.deepEqual(parseProgram({ ...programDoc(), events: [], ignored: [], missing: [], warnings: [] }, {
    generation: 'g0001', source: SOURCE, storyKey: 's1',
  }).events, [])
})

test('程序:对白允许空文本但有说话人,旁白必须非空;槽位不受三栏限制', () => {
  const expected = { generation: 'g0001', source: SOURCE, storyKey: 's1' }
  const doc = programDoc()
  doc.events = [['+', 'chara_4', 'a.png', '100100100G', '甲', 0], ['m', '甲', '', 'chara_4'], ['m', '', '旁白式对白']]
  assert.deepEqual(parseProgram(doc, expected).events, doc.events)
  doc.events = [['n', '文本']]
  assert.deepEqual(parseProgram(doc, expected).events, [['n', '文本']])
})

test('程序:身份、来源模式、故事键、画布和未知事件都在播放前阻断', () => {
  const expected = { generation: 'g0001', source: SOURCE, storyKey: 's1' }
  const mutations = [
    (doc) => { doc.schema = 2 },
    (doc) => { doc.game = 'tskx' },
    (doc) => { doc.source = { ...SOURCE, catalog_hash: 'b'.repeat(64) } },
    (doc) => { doc.source_mode = 'online' },
    (doc) => { delete doc.source_mode },
    (doc) => { doc.story_key = 's2' },
    (doc) => { doc.canvas = { width: 1280, height: 720 } },
    (doc) => { doc.canvas = { width: '1920', height: 1080 } },
    (doc) => { delete doc.canvas },
    (doc) => { doc.dot_stage = 'no' },
    (doc) => { doc.events = 'no' },
    (doc) => { doc.events = [['wait', 1]] },
    (doc) => { doc.events = [{ type: 'm' }] },
    (doc) => { doc.ignored = [{ command: '', count: 1 }] },
    (doc) => { doc.ignored = [{ command: 'x', count: 0 }] },
    (doc) => { doc.missing = null },
    (doc) => { doc.warnings = [7] },
  ]
  for (const apply of mutations) {
    const doc = programDoc()
    apply(doc)
    assert.throws(() => parseProgram(doc, expected), undefined, String(apply))
  }
})

test('程序:每种事件的长度、类型与数值范围都拒绝非法值', () => {
  const expected = { generation: 'g0001', source: SOURCE, storyKey: 's1' }
  const bad = [
    [],
    ['b'],
    ['b', '', ''],
    ['b', 1, 'ref'],
    ['+', 'chara_1', 'k', 'a', 'n'],
    ['+', 'chara_1', 'k', 'a', 'n', 2],
    ['sh'],
    ['h', ''],
    ['x', 'chara_1', '50'],
    ['x', 'chara_1', Number.NaN],
    ['y', 'chara_1', Number.POSITIVE_INFINITY],
    ['s', 'chara_1', 0],
    ['s', 'chara_1', -1],
    ['f', 'chara_1', ''],
    ['e', 'chara_1', 'Anger', 'ONCE'],
    ['e', 'chara_1', 'Anger', 'CONT', 'extra'],
    ['m'],
    ['m', '', ''],
    ['m', 'A', 'B', ''],
    ['m', 'A', 'B', 'c', 'x'],
    ['n', ''],
    ['n', 'text', 'x'],
    ['clr', 'extra'],
    ['se'],
    ['se', ''],
    ['se', '../escape.wav'],
    ['se', 'C:/se.wav'],
    ['se', 'assets/se/a.wav', 'extra'],
  ]
  for (const event of bad) {
    const doc = programDoc()
    doc.events = [event]
    assert.throws(() => parseProgram(doc, expected), undefined, JSON.stringify(event))
  }
})

test('程序资源预检:已缓存素材解析成地址,缺失键跳过,索引不一致仍阻断', () => {
  const program = parseProgram(programDoc(), { generation: 'g0001', source: SOURCE, storyKey: 's1' })
  const index = {
    entries: [
      { key: 'Bg/room.png', files: [{ role: 'texture', path: 'bg/room.png' }] },
      { key: 'Characters/ch1/stand.png', files: [{ role: 'texture', path: 'chara/stand.png' }] },
    ],
  }
  assert.deepEqual(programAssetUrls(index, '/lib/dotabyss', program), [
    '/lib/dotabyss/bg/room.png',
    '/lib/dotabyss/chara/stand.png',
  ])
  assert.deepEqual(programAssetUrls(index, '/lib', { events: [] }), [])

  const withMissing = structuredClone(program)
  withMissing.events.push(['b', '', 'bg_missing'])
  withMissing.events.push(['+', 'chara_9', '', '', '', 0])
  assert.equal(programAssetUrls(index, '/lib', withMissing).length, 2)

  const repeated = structuredClone(program)
  repeated.events.push(['b', 'Bg/room.png', 'bg_001'])
  assert.equal(programAssetUrls(index, '/lib', repeated).length, 2)

  const unknown = structuredClone(program)
  unknown.events.push(['b', 'Bg/not-indexed.png', 'bg_x'])
  assert.throws(() => programAssetUrls(index, '/lib', unknown), /背景不在本代际索引中/)
  const ambiguous = structuredClone(index)
  ambiguous.entries[1].files.push({ role: 'texture', path: 'chara/stand-alt.png' })
  assert.throws(() => programAssetUrls(ambiguous, '/lib', program), /歧义/)
})

test('章节状态:playable false 或存在 blockers 都算阻断', () => {
  const story = { playable: true, blockers: [] }
  assert.equal(storyBlockReason(story), '')
  assert.match(storyBlockReason({ playable: false, blockers: [] }), /未标记/)
  assert.match(storyBlockReason({ playable: true, blockers: ['缺立绘', '缺背景'] }), /缺立绘/)
  assert.match(storyBlockReason({ playable: false, blockers: ['缺背景'] }), /缺背景/)
})

test('图片:精确键命中,按角色挑唯一文件,缺件与歧义不猜', () => {
  const index = {
    entries: [
      { key: 'Bg/room.png', files: [{ role: 'texture', path: 'assets/room.png' }] },
      { key: 'Characters/ch1/portrait.png', files: [{ role: 'image', path: 'assets/ch1 图.png' }] },
      { key: 'no-image', files: [{ role: 'text', path: 'a.txt' }] },
      { key: 'ambiguous', files: [{ role: 'texture', path: 'a.png' }, { role: 'texture', path: 'b.png' }] },
    ],
  }
  assert.equal(assetImageUrl(index, '/lib/dotabyss/', 'Bg/room.png'),
    '/lib/dotabyss/assets/room.png')
  assert.equal(characterPortraitUrl(index, '/lib/dotabyss/', 'Characters/ch1/portrait.png'),
    '/lib/dotabyss/assets/ch1%20%E5%9B%BE.png')
  assert.equal(characterPortraitUrl(index, '/lib/dotabyss/', 'missing'), null)
  assert.equal(characterPortraitUrl(index, '/lib/dotabyss/', 'no-image'), null)
  assert.equal(characterPortraitUrl(index, '/lib/dotabyss/', 'ambiguous'), null)
  assert.equal(entryImageUrl('/lib/dotabyss/', index.entries[2]), null)
  assert.throws(() => entryImageUrl('/lib/dotabyss/', index.entries[3]), /歧义/)
  assert.throws(() => assetImageUrl(index, '/lib/dotabyss/', 'missing'), /不在本代际索引/)
  assert.throws(() => assetImageUrl(index, '/lib/dotabyss/', 'no-image'), /缺少图片/)
  assert.throws(() => assetImageUrl({ entries: [] }, '/lib', 'x'))
})

test('头像兜底:失效的旧图标路径按文件名在索引里找唯一同名图标', () => {
  const index = {
    entries: [
      {
        key: 'Assets/Icon/CharaIcon/M/G/Common_CharaIcon_M_100401000G.png',
        kind: 'icon',
        files: [{ role: 'texture', path: 'assets/icon/350bd5f2/Common_CharaIcon_M_100401000G.png' }],
      },
      {
        key: 'Assets/Icon/CharaIcon/M/G/Other.png',
        kind: 'icon',
        files: [{ role: 'texture', path: 'assets/icon/aaaa1111/Other.png' }],
      },
      {
        key: 'Assets/Icon/CharaIcon/M/X/Dup.png',
        kind: 'icon',
        files: [{ role: 'texture', path: 'assets/icon/bbbb2222/Dup.png' }],
      },
      {
        key: 'Assets/Icon/CharaIcon/M/X/Dup2.png',
        kind: 'icon',
        files: [{ role: 'texture', path: 'assets/icon/cccc3333/Dup.png' }],
      },
      {
        key: 'Assets/CharaStand/NotIcon.png',
        kind: 'charastand',
        files: [{ role: 'texture', path: 'assets/icon/gggg4444/NotIcon.png' }],
      },
    ],
  }
  assert.equal(
    indexedIconUrl(index, '/lib/dotabyss', 'assets/icon/deadbeef/Common_CharaIcon_M_100401000G.png'),
    '/lib/dotabyss/assets/icon/350bd5f2/Common_CharaIcon_M_100401000G.png',
  )
  // 同名图标有多份时不猜，找不到或不是图标条目时也不猜。
  assert.equal(indexedIconUrl(index, '/lib/dotabyss', 'assets/icon/deadbeef/Dup.png'), null)
  assert.equal(indexedIconUrl(index, '/lib/dotabyss', 'assets/icon/deadbeef/Unknown.png'), null)
  assert.equal(indexedIconUrl(index, '/lib/dotabyss', 'assets/icon/deadbeef/NotIcon.png'), null)
  assert.equal(indexedIconUrl(index, '/lib/dotabyss', ''), null)
  assert.equal(indexedIconUrl(null, '/lib/dotabyss', 'assets/icon/x/y.png'), null)
  // 资源根不同则重建地址。
  assert.equal(
    indexedIconUrl(index, '/lib/other', 'assets/icon/deadbeef/Common_CharaIcon_M_100401000G.png'),
    '/lib/other/assets/icon/350bd5f2/Common_CharaIcon_M_100401000G.png',
  )
})

test('分类:固定类别顺序在前,未知 kind 追加;派生条目被排除', () => {
  const entries = [
    { key: 'v', kind: 'voice', group: 'g', tags: [], files: [], ext: {} },
    { key: 'b', kind: 'bg', group: 'g', tags: [], files: [], ext: {} },
    { key: 'c', kind: 'chara', group: 'g', tags: [], files: [], ext: {} },
    { key: 'w', kind: 'weird', group: 'g', tags: [], files: [], ext: {} },
    { key: 'x', kind: 'other', group: 'g', tags: ['viewer-ext'], files: [], ext: {} },
  ]
  const sections = assetSections(entries)
  assert.deepEqual(sections.map((section) => [section.id, section.entries.map((entry) => entry.key)]), [
    ['chara', ['c']], ['bg', ['b']], ['voice', ['v']], ['weird', ['w']],
  ])
  assert.equal(kindLabel('weird'), 'weird')
  assert.equal(kindLabel('bg'), '背景')
  assert.deepEqual(assetSections([]), [])
  assert.throws(() => assetSections(null))
  assert.throws(() => assetSections([null]))
})

test('字节展示:边界值按 B/KiB/MiB 显示,坏值显式拒绝', () => {
  assert.equal(formatBytes(0), '0 B')
  assert.equal(formatBytes(1023), '1023 B')
  assert.equal(formatBytes(1024), '1.0 KiB')
  assert.equal(formatBytes(1536), '1.5 KiB')
  assert.equal(formatBytes(1024 * 1024), '1.0 MiB')
  for (const bad of [-1, 1.5, null, '1']) assert.throws(() => formatBytes(bad))
})

test('manifest:只认 dotabyss 的激活代际,缺记录时返回 null', () => {
  const manifest = { schema: 1, games: [{ id: 'tskx', generation: 'g1' }, { id: 'dotabyss', generation: 'g0007' }] }
  assert.equal(findDotabyssGeneration(manifest).generation, 'g0007')
  assert.equal(findDotabyssGeneration({ games: [] }), null)
  assert.throws(() => findDotabyssGeneration({ games: null }))
  assert.throws(() => findDotabyssGeneration(null))
})

test('加载器:目录与程序都走固定派生路径,错误原样抛出', async () => {
  const urls = []
  const catalog = await loadDotabyssCatalog({
    libraryRoot: '/lib', generation: 'g0001', source: SOURCE,
    fetchImpl: async (url) => {
      urls.push(url)
      if (url.endsWith('/view/overlay.json')) return res({}, 404)
      return res(catalogDoc())
    },
  })
  assert.equal(urls[0], '/lib/derived/dotabyss/catalog.json')
  assert.equal(urls[1], '/lib/derived/dotabyss/view/overlay.json')
  assert.equal(catalog.stories[0].key, 's1')

  const program = await loadDotabyssProgram({
    libraryRoot: '/lib', generation: 'g0001', source: SOURCE, storyKey: 's1',
    programPath: 'stories/第 1 话.json',
    fetchImpl: async (url) => (urls.push(url), res(programDoc())),
  })
  assert.equal(urls[2], '/lib/derived/dotabyss/stories/%E7%AC%AC%201%20%E8%AF%9D.json')
  assert.equal(program.events.length, 13)
  await assert.rejects(loadDotabyssCatalog({
    libraryRoot: '/lib', generation: 'g0001', source: SOURCE,
    fetchImpl: async () => res({}, 404),
  }), /HTTP 404/)
})

test('增量目录:按 key 与 id 叠加补丁,代际不符时保持基础目录', () => {
  const base = catalogDoc()
  base.roster = [{ id: 'ch1', name: '测试角色', art_id: '100100100', skins: [], live2d: [], voice: null }]
  base.stories.push({
    key: 's2', title: '第二话', series: '支线', character_id: 'ch1',
    playable: false, blockers: ['缺素材'], missing: [], warnings: [],
    ignored_count: 0, program_path: 'stories/s2.json',
  })
  const overlay = {
    schema: 1, game: 'dotabyss', generation: 'g0001', entries: [],
    catalog: {
      stories: [{
        key: 's2', title: '第二话', series: '支线', character_id: 'ch1',
        playable: true, blockers: [], missing: [], warnings: [],
        ignored_count: 0, program_path: 'stories/s2.json',
      }],
      roster: [{
        id: 'ch1', name: '测试角色', art_id: '100100100', skins: [], live2d: [],
        voice: { path: 'voices/ch1.json', count: 2 },
      }],
      live2d: { l2d_1: 'live2d/1.json' },
      ui: 'ui/window.json',
    },
  }

  assert.equal(viewOverlayUrl('/lib', 'g0001'), '/lib/derived/dotabyss/view/overlay.json')
  const merged = applyCatalogOverlay(base, overlay, 'g0001')
  const parsed = parseCatalog(merged, { generation: 'g0001', source: SOURCE })
  const story = parsed.stories.find((row) => row.key === 's2')
  assert.equal(story.playable, true)
  assert.deepEqual(story.blockers, [])
  assert.equal(parsed.roster[0].voice.count, 2)
  assert.equal(parsed.live2d.l2d_1, 'live2d/1.json')
  assert.equal(parsed.ui, 'ui/window.json')
  // 代际不符的旧增量不能混进当前目录。
  assert.equal(applyCatalogOverlay(base, { ...overlay, generation: 'g0002' }, 'g0001'), base)
  // 没有补丁时原样返回，加载器不必重新解析。
  assert.equal(applyCatalogOverlay(base, { schema: 1, game: 'dotabyss', generation: 'g0001' }, 'g0001'), base)
})

test('加载器:启动时叠加增量目录补丁,补丁损坏时退回基础目录', async () => {
  const doc = catalogDoc()
  const overlay = {
    schema: 1, game: 'dotabyss', generation: 'g0001', entries: [],
    catalog: {
      stories: [{
        key: 's1', title: '第一话', series: '主线', character_id: 'ch1',
        playable: true, blockers: [], missing: [], warnings: [],
        ignored_count: 0, program_path: 'stories/s1-new.json',
      }],
    },
  }
  const catalog = await loadDotabyssCatalog({
    libraryRoot: '/lib', generation: 'g0001', source: SOURCE,
    fetchImpl: async (url) => (url.endsWith('/view/overlay.json') ? res(overlay) : res(doc)),
  })
  assert.equal(catalog.stories[0].program_path, 'stories/s1-new.json')

  const broken = { ...overlay, catalog: { stories: [{ key: 's1' }] } }
  const fallback = await loadDotabyssCatalog({
    libraryRoot: '/lib', generation: 'g0001', source: SOURCE,
    fetchImpl: async (url) => (url.endsWith('/view/overlay.json') ? res(broken) : res(doc)),
  })
  assert.equal(fallback.stories[0].program_path, 'stories/s1.json')
})

test('overlay 加载器:校验身份与精简条目,损坏时返回 null', async () => {
  const valid = {
    schema: 1,
    game: 'dotabyss',
    generation: 'g0001',
    entries: [{
      key: 'voice-key', kind: 'voice', group: 'outv_100100100', tags: [],
      files: [{ role: 'audio', path: 'assets/voice/cue.m4a' }],
    }],
  }
  const loaded = await loadDotabyssOverlay({
    libraryRoot: '/lib', generation: 'g0001', fetchImpl: async () => res(valid),
  })
  assert.deepEqual(loaded, valid)

  for (const overlay of [
    { ...valid, schema: 2 },
    { ...valid, game: 'tskx' },
    { ...valid, generation: 'g0002' },
    { ...valid, entries: [{ ...valid.entries[0], files: [{ role: 'audio' }] }] },
    { ...valid, entries: [{ ...valid.entries[0], files: [{ role: 'audio', path: '../secret' }] }] },
    { ...valid, entries: [valid.entries[0], valid.entries[0]] },
  ]) {
    assert.equal(await loadDotabyssOverlay({
      libraryRoot: '/lib', generation: 'g0001', fetchImpl: async () => res(overlay),
    }), null)
  }
  assert.equal(await loadDotabyssOverlay({
    libraryRoot: '/lib', generation: 'g0001', fetchImpl: async () => res({}, 404),
  }), null)
})

test('目录加载器:调用方传入 overlay 时不重复读取', async () => {
  const calls = []
  const catalog = await loadDotabyssCatalog({
    libraryRoot: '/lib', generation: 'g0001', source: SOURCE,
    overlay: null,
    fetchImpl: async (url) => (calls.push(url), res(catalogDoc())),
  })
  assert.equal(catalog.stories[0].key, 's1')
  assert.deepEqual(calls, ['/lib/derived/dotabyss/catalog.json'])
})

test('加载器:目录身份不匹配时即使 HTTP 成功也失败关闭', async () => {
  const doc = catalogDoc()
  doc.source.catalog_hash = 'b'.repeat(64)
  await assert.rejects(loadDotabyssCatalog({
    libraryRoot: '/lib', generation: 'g0001', source: SOURCE,
    fetchImpl: async () => res(doc),
  }), /来源/)
})

/** @returns {object} 一份身份正确、含整身图与表情层的立绘场景。 */
function portraitSceneDoc() {
  return {
    schema: 1,
    game: 'dotabyss',
    generation: 'g0001',
    source: { ...SOURCE },
    source_mode: 'offline_snapshot',
    format: 'dotabyss-portrait',
    version: 1,
    width: 100,
    height: 200,
    layers: [
      { order: 0, name: 'Pose/Body', file: 'assets/charastand/aaaa/Body.png', x: -50, y: -100, width: 100, height: 200, active: true },
      { order: 1, name: 'Pose/Body/FaceContent/Normal', file: 'assets/charastand/bbbb/Normal.png', x: -10, y: -90, width: 20, height: 20, active: true },
    ],
  }
}

test('立绘场景:身份、图层矩形与路径都要校验', () => {
  const expected = { generation: 'g0001', source: SOURCE }
  const parsed = parsePortraitScene(portraitSceneDoc(), expected)
  assert.deepEqual(parsed, {
    width: 100,
    height: 200,
    layers: [
      { order: 0, name: 'Pose/Body', file: 'assets/charastand/aaaa/Body.png', x: -50, y: -100, width: 100, height: 200, active: true },
      { order: 1, name: 'Pose/Body/FaceContent/Normal', file: 'assets/charastand/bbbb/Normal.png', x: -10, y: -90, width: 20, height: 20, active: true },
    ],
  })

  const mutations = [
    (doc) => { doc.schema = 2 },
    (doc) => { doc.game = 'other' },
    (doc) => { doc.source.catalog_hash = 'b'.repeat(64) },
    (doc) => { doc.source_mode = 'local' },
    (doc) => { doc.format = 'window' },
    (doc) => { doc.version = 2 },
    (doc) => { doc.width = 0 },
    (doc) => { doc.height = '200' },
    (doc) => { doc.layers = [] },
    (doc) => { doc.layers = [{ ...doc.layers[0], order: -1 }] },
    (doc) => { doc.layers = [{ ...doc.layers[0], order: 1.5 }] },
    (doc) => { doc.layers = [{ ...doc.layers[0], name: '' }] },
    (doc) => { doc.layers = [{ ...doc.layers[0], file: '../escape.png' }] },
    (doc) => { doc.layers = [{ ...doc.layers[0], file: 'a\\b.png' }] },
    (doc) => { doc.layers = [{ ...doc.layers[0], x: Number.NaN }] },
    (doc) => { doc.layers = [{ ...doc.layers[0], width: 0 }] },
    (doc) => { doc.layers = [{ ...doc.layers[0], active: 'yes' }] },
    (doc) => {
      doc.layers = [{ ...doc.layers[0], name: 'Pose/Body/FaceContent/Normal' }]
    },
  ]
  for (const mutate of mutations) {
    const doc = portraitSceneDoc()
    mutate(doc)
    assert.throws(() => parsePortraitScene(doc, expected), undefined, String(mutate))
  }
})

/** @returns {object} 一份形状完整的角色语音文档。 */
function voiceDoc() {
  return {
    schema: 1,
    game: 'dotabyss',
    generation: 'g0001',
    source: { ...SOURCE },
    source_mode: 'offline_snapshot',
    format: 'dotabyss-character-voice',
    version: 1,
    character_id: 'ch1',
    name: '测试角色',
    art_id: '100100100',
    groups: [
      { id: 'daily', label: '日常' },
      { id: 'touch', label: '互动' },
    ],
    cues: [
      { code: 'obtain', label: '获得', group: 'daily', group_label: '日常', path: 'assets/voice/ab/obtain.m4a' },
      { code: 'touch_voice_01', label: '触摸 1', group: 'touch', group_label: '互动', path: 'assets/voice/cd/touch_voice_01.m4a' },
    ],
  }
}

test('角色语音:身份、分组引用与音频路径都校验', () => {
  const expected = { generation: 'g0001', source: SOURCE }
  const parsed = parseCharacterVoice(voiceDoc(), expected)

  assert.equal(parsed.character_id, 'ch1')
  assert.deepEqual(parsed.cues.map((cue) => cue.code), ['obtain', 'touch_voice_01'])
  assert.equal(parsed.cues[1].path, 'assets/voice/cd/touch_voice_01.m4a')

  const mutations = [
    (doc) => { doc.schema = 2 },
    (doc) => { doc.game = 'other' },
    (doc) => { doc.source.catalog_hash = 'b'.repeat(64) },
    (doc) => { doc.source_mode = 'local' },
    (doc) => { doc.format = 'dotabyss-portrait' },
    (doc) => { doc.version = 2 },
    (doc) => { doc.art_id = '1001001' },
    (doc) => { doc.groups = [] },
    (doc) => { doc.groups = [doc.groups[0], doc.groups[0]] },
    (doc) => { doc.groups[0].label = '' },
    (doc) => { doc.cues[0].group = 'missing' },
    (doc) => { doc.cues[0].code = '' },
    (doc) => { doc.cues[0].label = '' },
    (doc) => { doc.cues[0].path = '../escape.m4a' },
    (doc) => { doc.cues[0].path = 'a\\b.m4a' },
  ]
  for (const mutate of mutations) {
    const doc = voiceDoc()
    mutate(doc)
    assert.throws(() => parseCharacterVoice(doc, expected), undefined, String(mutate))
  }
})

test('派生文档:来源一致时允许代际号落后(增量导入复用上一代文件)', () => {
  const expected = { generation: 'g0001', source: SOURCE }
  const stale = 'g0000'
  assert.equal(parseCatalog({ ...catalogDoc(), generation: stale }, expected).generation, 'g0001')
  assert.equal(
    parseProgram({ ...programDoc(), generation: stale }, { ...expected, storyKey: 's1' }).generation,
    'g0001',
  )
  assert.deepEqual(
    parsePortraitScene({ ...portraitSceneDoc(), generation: stale }, expected),
    parsePortraitScene(portraitSceneDoc(), expected),
  )
  assert.deepEqual(
    parseCharacterVoice({ ...voiceDoc(), generation: stale }, expected),
    parseCharacterVoice(voiceDoc(), expected),
  )
})
