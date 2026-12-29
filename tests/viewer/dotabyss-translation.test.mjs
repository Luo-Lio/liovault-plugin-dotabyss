import assert from 'node:assert/strict'
import test from 'node:test'

import {
  createAbyssTranslationLoader,
  createNovelTranslationStore,
  hasTranslation,
  loadStoryTitleOverrides,
  mergeMasterDictionaries,
  novelIdsForStory,
  resolveStoryTitle,
  sourceUrl,
  translateText,
  translatedStoryText,
  translatedName,
} from '../../viewer/app/games/dotabyss/translation.js'
import { DotabyssPlayer } from '../../viewer/app/games/dotabyss/player.js'

const CDN = 'https://cdn.jsdelivr.net/gh/liuyuns2/Dot-abyess-Lienchu-version@main/dotabyss-translation-client-version-s88037zz'

test('剧情标题按人工覆盖、精确标题词典、角色名回退的顺序解析', () => {
  const key = 'hmr_11010100012'
  assert.deepEqual(resolveStoryTitle('カテル的剧情', key, {
    titles: { 'カテル的剧情': '词典标题' },
    names: { カテル: '卡緹爾' },
    overrides: { [key]: '人工标题' },
  }), { text: '人工标题', fallback: false })
  assert.deepEqual(resolveStoryTitle('カテル的剧情', key, {
    titles: { 'カテル的剧情': '词典标题' },
    names: { カテル: '卡緹爾' },
  }), { text: '词典标题', fallback: true })
  assert.deepEqual(resolveStoryTitle('カテル的剧情', key, {
    names: { カテル: '卡緹爾' },
  }), { text: '卡緹爾的剧情', fallback: true })
  assert.deepEqual(resolveStoryTitle('タイトル', key), { text: `剧情 ${key}`, fallback: true })
  assert.deepEqual(resolveStoryTitle('', key), { text: `剧情 ${key}`, fallback: true })
  assert.deepEqual(resolveStoryTitle(`剧情 ${key}`, key), { text: `剧情 ${key}`, fallback: true })
  assert.deepEqual(resolveStoryTitle('明确标题', key), { text: '明确标题', fallback: false })
})

test('剧情标题覆盖表同源读取,404 与非法文档不缓存,成功结果缓存', async () => {
  const calls = []
  const responses = [
    { ok: false, status: 404 },
    { ok: true, json: async () => ({ hmn_1001000101: '有效标题', bad_key: 1 }) },
    { ok: true, json: async () => ({ hmn_1001000101: '人工标题' }) },
  ]
  const fetchImpl = async (url, options) => {
    calls.push({ url, options })
    return responses.shift()
  }

  assert.deepEqual(await loadStoryTitleOverrides(fetchImpl, '/library/'), {})
  assert.deepEqual(await loadStoryTitleOverrides(fetchImpl, '/library/'), {})
  assert.deepEqual(await loadStoryTitleOverrides(fetchImpl, '/library/'), { hmn_1001000101: '人工标题' })
  assert.deepEqual(await loadStoryTitleOverrides(fetchImpl, '/library/'), { hmn_1001000101: '人工标题' })
  assert.equal(calls.length, 3)
  assert.equal(calls[0].url, '/library/dotabyss/overrides/story-titles.json')
  assert.equal(calls[0].options.credentials, 'same-origin')
  assert.equal(calls[0].options.cache, 'no-store')
  assert.equal(calls[0].options.headers.Accept, 'application/json')
})

test('剧情标题覆盖表网络失败不缓存,后续请求可恢复', async () => {
  let calls = 0
  const fetchImpl = async () => {
    calls += 1
    if (calls === 1) throw new Error('offline')
    return { ok: true, json: async () => ({ men_1001000101: '恢复标题' }) }
  }
  assert.deepEqual(await loadStoryTitleOverrides(fetchImpl), {})
  assert.deepEqual(await loadStoryTitleOverrides(fetchImpl), { men_1001000101: '恢复标题' })
  assert.equal(calls, 2)
})

test('词表来源固定到指定 CDN，并校验剧本 id', () => {
  assert.equal(sourceUrl('names'), `${CDN}/names/zh_Hant.json`)
  assert.equal(sourceUrl('static'), `${CDN}/static/zh_Hant.json`)
  assert.equal(sourceUrl('novels', 'hmn_1001000101'), `${CDN}/novels/hmn_1001000101/zh_Hant.json`)
  assert.equal(sourceUrl('novelPackages', 'hmr'), `${CDN}/novels_hmr_all/zh_Hant.json`)
  assert.throws(() => sourceUrl('external'), TypeError)
  assert.throws(() => sourceUrl('novels', '../names'), TypeError)
  assert.throws(() => sourceUrl('novelPackages', 'hmx'), TypeError)
})

test('酒馆中段 key 展开为三段,首段末段与其它系列保持单集', () => {
  assert.deepEqual(novelIdsForStory({ key: 'hmr_10480100022', series: 'tavern' }), [
    'hmr_10480100021', 'hmr_10480100022', 'hmr_10480100023',
  ])
  assert.deepEqual(novelIdsForStory('hmr_10010100012'), [
    'hmr_10010100011', 'hmr_10010100012', 'hmr_10010100013',
  ])
  assert.deepEqual(novelIdsForStory('hmr_10480100021'), ['hmr_10480100021'])
  assert.deepEqual(novelIdsForStory('hmr_10480100023'), ['hmr_10480100023'])
  assert.deepEqual(novelIdsForStory({ key: 'hmr_10480100023', series: 'tavern' }), ['hmr_10480100023'])
  for (const key of ['hmn_10480100022', 'men_10480100022', 'evs_10480100022', 'mas_10480100022']) {
    assert.deepEqual(novelIdsForStory(key), [key])
  }
})

test('静态主数据优先于 names 平表，缺失译名保留原文', () => {
  const dictionaries = mergeMasterDictionaries({
    m_novel_mains: { title: { '原剧情标题': '主线译名' } },
    m_chapter_quests: { name: { '原任务标题': '任务译名' } },
    m_characters: { name: { '原角色名': '静态角色译名' } },
  }, {
    '原角色名': '平表角色译名',
    '额外名称': '平表名称',
    '空译名': '',
  })

  assert.equal(dictionaries.titles['原剧情标题'], '主线译名')
  assert.equal(Object.hasOwn(dictionaries.titles, '原任务标题'), false)
  assert.equal(dictionaries.names['原角色名'], '静态角色译名')
  assert.equal(dictionaries.names['额外名称'], '平表名称')
  assert.equal(Object.hasOwn(dictionaries.names, '空译名'), false)
  assert.equal(translatedName('空译名', dictionaries.names), '空译名')
  assert.equal(translateText('空译名', { '空译名': '' }), '空译名')
  assert.equal(translateText('未知标题', dictionaries.titles), '未知标题')
  assert.equal(translatedName('未知角色', dictionaries.names), '未知角色')
  assert.equal(translateText('', dictionaries.titles), '')
})

test('逐剧本词表按剧情 key 和语言隔离，并缓存成功结果', async () => {
  const calls = []
  const loader = createAbyssTranslationLoader(async (url) => {
    calls.push(url)
    const request = new URL(url, 'https://liovault.example')
    const source = request.searchParams.get('url')
    const variant = request.searchParams.get('variant')
    const prefix = source.match(/\/novels_([a-z]+)_all\//u)?.[1]
    if (prefix) {
      const storyKey = prefix === 'men' ? 'men_10360100001' : 'evs_10200010101'
      return { ok: true, json: async () => ({ [storyKey]: { '原句': `${variant}:${source}` } }) }
    }
    return { ok: true, json: async () => ({ '原句': `${variant}:${source}` }) }
  })
  const store = createNovelTranslationStore(loader)
  const first = await store.load('men_10360100001', 'hans')
  assert.deepEqual(await store.load('men_10360100001', 'hans'), first)
  const nextStory = await store.load('evs_10200010101', 'hans')
  const otherVariant = await store.load('men_10360100001', 'hant')

  assert.equal(calls.length, 3)
  for (const [index, prefix, variant] of [
    [0, 'men', 'hans'],
    [1, 'evs', 'hans'],
    [2, 'men', 'hant'],
  ]) {
    const request = new URL(calls[index], 'https://liovault.example')
    assert.equal(request.searchParams.get('url'), `${CDN}/novels_${prefix}_all/zh_Hant.json`)
    assert.equal(request.searchParams.get('variant'), variant)
  }
  assert.notDeepEqual(first, nextStory)
  assert.notDeepEqual(first, otherVariant)
  assert.equal(store.get('men_10360100001', 'hans')['原句'], first['原句'])
  assert.equal(store.get('men_10360100001', 'hant')['原句'], otherVariant['原句'])
})

test('分包缺条目时回退单文件，分包缺件不阻断整段翻译', async () => {
  const requested = []
  const loader = createAbyssTranslationLoader(async (url) => {
    const request = new URL(url, 'https://liovault.example')
    const source = request.searchParams.get('url')
    requested.push(source)
    if (source.includes('/novels_hmr_all/')) {
      return { ok: true, json: async () => ({ hmr_10010100011: { '已在分包': '分包译文' } }) }
    }
    return { ok: true, json: async () => ({ '单文件原句': '单文件译文' }) }
  })
  const store = createNovelTranslationStore(loader)
  const dictionary = await store.load('hmr_10010100011', 'hans')
  assert.deepEqual(dictionary, { '已在分包': '分包译文' })
  assert.deepEqual(requested, [`${CDN}/novels_hmr_all/zh_Hant.json`])

  const fallbackLoader = createAbyssTranslationLoader(async (url) => {
    const request = new URL(url, 'https://liovault.example')
    const source = request.searchParams.get('url')
    if (source.includes('/novels_hmr_all/')) {
      return { ok: true, json: async () => ({ hmr_10010100009: { '别的剧情': '别的译文' } }) }
    }
    return { ok: true, json: async () => ({ '单文件原句': '单文件译文' }) }
  })
  const fallbackStore = createNovelTranslationStore(fallbackLoader)
  assert.deepEqual(await fallbackStore.load('hmr_10010100011', 'hant'), { '单文件原句': '单文件译文' })
})

test('酒馆三段词表合并时中段优先,兄弟段只补缺失键', async () => {
  const calls = []
  const documents = {
    hmr_10480100021: { '重复原句': '首段译文', '首段原句': '首段补充', '空译文原句': '兄弟译文' },
    hmr_10480100022: { '重复原句': '中段译文', '中段原句': '中段内容', '空译文原句': '' },
    hmr_10480100023: { '重复原句': '末段译文', '末段原句': '末段补充', '空译文原句': '末段译文' },
  }
  const storyKey = 'hmr_10480100022'
  const store = createNovelTranslationStore({
    load: async (category, options) => {
      calls.push({ category, ...options })
      if (category === 'novelPackages') {
        return Object.fromEntries(novelIdsForStory(storyKey).map((id) => [id, documents[id]]))
      }
      return documents[options.id]
    },
  })
  const dictionary = await store.load({ key: storyKey, series: 'tavern' }, 'hans')

  assert.deepEqual(calls, [{ category: 'novelPackages', id: 'hmr', variant: 'hans' }])
  assert.equal(dictionary['重复原句'], '中段译文')
  assert.equal(dictionary['首段原句'], '首段补充')
  assert.equal(dictionary['中段原句'], '中段内容')
  assert.equal(dictionary['末段原句'], '末段补充')
  assert.equal(dictionary['空译文原句'], '')
  assert.equal(translatedStoryText('空译文原句', {
    enabled: true,
    novelDictionary: dictionary,
    titleDictionary: { '空译文原句': '静态标题译文' },
  }), '静态标题译文')
  assert.strictEqual(await store.load(storyKey, 'hans'), dictionary)
  assert.equal(calls.length, 1)
  assert.equal(translatedStoryText('首段原句', { enabled: true, novelDictionary: dictionary }), '首段补充')
  assert.equal(translatedStoryText('首段原句', { enabled: false, novelDictionary: dictionary }), '首段原句')
})

test('酒馆单段词表 404 不阻断其它段,全部失败时回退原文', async () => {
  const missingId = 'hmr_10480100021'
  const loader = createAbyssTranslationLoader(async (url) => {
    const request = new URL(url, 'https://liovault.example')
    const source = request.searchParams.get('url')
    if (source.includes('/novels_hmr_all/')) {
      return {
        ok: true,
        json: async () => ({
          hmr_10480100022: { '中段原句': '中段译文' },
          hmr_10480100023: { '末段原句': '末段译文' },
        }),
      }
    }
    const id = source.match(/\/novels\/([^/]+)\/zh_Hant\.json$/u)?.[1]
    if (id === missingId) return { ok: false, status: 404 }
    const dictionary = id.endsWith('22')
      ? { '中段原句': '中段译文' }
      : { '末段原句': '末段译文' }
    return { ok: true, json: async () => dictionary }
  })
  const store = createNovelTranslationStore(loader)
  const dictionary = await store.load('hmr_10480100022', 'hans')
  assert.equal(dictionary['中段原句'], '中段译文')
  assert.equal(dictionary['末段原句'], '末段译文')
  assert.equal(translatedStoryText('末段原句', { enabled: true, novelDictionary: dictionary }), '末段译文')

  let failures = 0
  const failedLoader = createAbyssTranslationLoader(async () => {
    failures += 1
    return { ok: false, status: 404 }
  })
  const failedStore = createNovelTranslationStore(failedLoader)
  const failedDictionary = await failedStore.load('hmr_10480100022', 'hans')
  assert.equal(failures, 4)
  assert.equal(failedDictionary, null)
  assert.equal(translatedStoryText('未命中原句', { enabled: true, novelDictionary: failedDictionary }), '未命中原句')
})

test('novels 的 404 与网络失败都不重试、不缓存失败，缺词和空译文回退原文', async () => {
  let notFoundCalls = 0
  const notFoundLoader = createAbyssTranslationLoader(async () => {
    notFoundCalls += 1
    return notFoundCalls <= 2
      ? { ok: false, status: 404 }
      : { ok: true, json: async () => ({ '原句': '译句' }) }
  })
  const notFoundStore = createNovelTranslationStore(notFoundLoader)
  assert.equal(await notFoundStore.load('hmr_10010100011', 'hans'), null)
  assert.equal(notFoundStore.get('hmr_10010100011', 'hans'), null)
  assert.deepEqual(await notFoundStore.load('hmr_10010100011', 'hans'), { '原句': '译句' })
  assert.equal(notFoundCalls, 4)

  let networkCalls = 0
  const networkLoader = createAbyssTranslationLoader(async () => {
    networkCalls += 1
    if (networkCalls <= 2) throw new Error('offline')
    return { ok: true, json: async () => ({ '原句': '译句' }) }
  })
  const networkStore = createNovelTranslationStore(networkLoader)
  assert.equal(await networkStore.load('men_10010100012', 'hant'), null)
  assert.equal(networkStore.get('men_10010100012', 'hant'), null)
  assert.deepEqual(await networkStore.load('men_10010100012', 'hant'), { '原句': '译句' })
  assert.equal(networkCalls, 4)

  assert.equal(hasTranslation('空译文', { '空译文': '' }), false)
  assert.equal(translatedStoryText('未命中', { enabled: true, novelDictionary: {} }), '未命中')
  assert.equal(translatedStoryText('空译文', {
    enabled: true,
    novelDictionary: { '空译文': '' },
    titleDictionary: { '空译文': '标题词表译文' },
  }), '标题词表译文')
})

test('逐集译文优先于标题词表，关闭汉化后立即恢复原文', () => {
  const text = '标题或台词'
  const dictionaries = {
    novelDictionary: { [text]: '逐集译文' },
    titleDictionary: { [text]: '标题译文' },
  }
  assert.equal(translatedStoryText(text, { enabled: true, ...dictionaries }), '逐集译文')
  assert.equal(translatedStoryText(text, { enabled: false, ...dictionaries }), text)
})

test('逐集精确键优先,空白和标签差异只做无冲突归一化兜底', () => {
  const dictionary = {
    '<color=#ffffff>前<br>后</color>': '格式译文',
    '全角　空格': '空格译文',
    '<user>你好': '标签译文',
    '你你好': '语义译文',
    '<b>完全一致</b>': '兜底译文',
    '完全一致': '精确译文',
    '同<br>一句': '冲突译文一',
    '同  一句': '冲突译文二',
    '原句': '',
  }

  assert.equal(translatedStoryText('前　<br />\n后', { enabled: true, novelDictionary: dictionary }), '格式译文')
  assert.equal(translatedStoryText('全角 空格', { enabled: true, novelDictionary: dictionary }), '空格译文')
  assert.equal(translatedStoryText('你好', { enabled: true, novelDictionary: dictionary }), '标签译文')
  assert.equal(translatedStoryText('完全一致', { enabled: true, novelDictionary: dictionary }), '精确译文')
  assert.equal(translatedStoryText('同\n一句', { enabled: true, novelDictionary: dictionary }), '同\n一句')
  assert.equal(translatedStoryText('甲\r乙', {
    enabled: true,
    novelDictionary: { '甲 乙': '换行译文' },
  }), '换行译文')
  assert.equal(translatedStoryText('甲\n乙', {
    enabled: true,
    novelDictionary: { '甲\\n乙': '字面量反斜杠译文' },
  }), '甲\n乙')
  assert.equal(translatedStoryText('原句', {
    enabled: true,
    novelDictionary: dictionary,
    titleDictionary: { 原句: '标题词表译文' },
  }), '标题词表译文')
})

test('逐集词表命中原文时仍优先于标题词表', () => {
  assert.equal(translatedStoryText('正文', {
    enabled: true,
    novelDictionary: { 正文: '正文' },
    titleDictionary: { 正文: '标题译文' },
  }), '正文')
})

test('播放器当前对白与旁白随设置即时重绘，关闭后显示原文', () => {
  let enabled = true
  const nodes = {
    text: { hidden: true },
    dialogue: { hidden: true },
    speaker: { hidden: true, textContent: '' },
    line: { textContent: '', className: '' },
    narration: { hidden: true, textContent: '', dataset: {} },
  }
  const player = Object.create(DotabyssPlayer.prototype)
  Object.assign(player, {
    nodes,
    window: null,
    scene: { overlay: { hidden: true }, refreshTranslation() {} },
    translateName: (name) => enabled && name === '原角色' ? '译名' : name,
    translateStoryText: (text) => enabled && text === '原句\n续行' ? '译句\n续行'
      : enabled && text === '原旁白' ? '译旁白' : text,
    textInterval: 0,
    typeTimer: 0,
    token: 1,
    typing: false,
  })

  player.showText({ op: 'message', speaker: '原角色', text: '原句<br>续行' }, true)
  assert.equal(nodes.line.textContent, '译句\n续行')
  assert.equal(nodes.speaker.textContent, '译名')

  player.showText({ op: 'messagetextunder', speaker: '', text: '原旁白' }, true)
  assert.equal(nodes.narration.textContent, '译旁白')
  enabled = false
  player.refreshTranslation()
  assert.equal(nodes.narration.textContent, '原旁白')
})

test('loader 通过同源 API 取词表，并缓存相同语言请求', async () => {
  const calls = []
  const loader = createAbyssTranslationLoader(async (url, options) => {
    calls.push({ url, options })
    return { ok: true, json: async () => ({ '原角色名': '译名' }) }
  })

  const [first, second] = await Promise.all([
    loader.load('names', { variant: 'hant' }),
    loader.load('names', { variant: 'hant' }),
  ])

  assert.equal(calls.length, 1)
  assert.deepEqual(first, second)
  const request = new URL(calls[0].url, 'https://liovault.example')
  assert.equal(request.origin, 'https://liovault.example')
  assert.equal(request.pathname, '/api/translations/fetch')
  assert.equal(request.searchParams.get('url'), `${CDN}/names/zh_Hant.json`)
  assert.equal(request.searchParams.get('variant'), 'hant')
  assert.equal(calls[0].options.credentials, 'same-origin')
  assert.equal(calls[0].options.headers.Accept, 'application/json')
})

test('loader 失败时重试一次，最终失败不缓存，并支持显式刷新', async () => {
  let attempts = 0
  const loader = createAbyssTranslationLoader(async () => {
    attempts += 1
    if (attempts === 1) return { ok: false }
    return { ok: true, json: async () => ({ '原角色名': '译名' }) }
  })
  assert.deepEqual(await loader.load('names'), { '原角色名': '译名' })
  assert.equal(attempts, 2)

  const refreshLoader = createAbyssTranslationLoader(async (url) => {
    const request = new URL(url, 'https://liovault.example')
    return { ok: true, json: async () => ({ refresh: request.searchParams.get('refresh') }) }
  })
  assert.deepEqual(await refreshLoader.load('static'), { refresh: null })
  assert.deepEqual(await refreshLoader.load('static', { refresh: true }), { refresh: '1' })

  let failedAttempts = 0
  const failingLoader = createAbyssTranslationLoader(async () => {
    failedAttempts += 1
    return { ok: false }
  })
  await assert.rejects(() => failingLoader.load('names'), /Translation request failed/u)
  await assert.rejects(() => failingLoader.load('names'), /Translation request failed/u)
  assert.equal(failedAttempts, 4)
})

test('loader 拒绝非法语言与非对象词表', async () => {
  const loader = createAbyssTranslationLoader(async () => ({ ok: true, json: async () => [] }))
  assert.throws(() => loader.load('names', { variant: 'zh-hans' }), TypeError)
  await assert.rejects(() => loader.load('names'), /Translation document is invalid/u)
})
