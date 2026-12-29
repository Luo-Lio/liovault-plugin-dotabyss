const TRANSLATION_CDN = 'https://cdn.jsdelivr.net/gh/liuyuns2/Dot-abyess-Lienchu-version@main/dotabyss-translation-client-version-s88037zz'
const CATEGORIES = new Set(['names', 'static', 'novels', 'novelPackages'])
const NOVEL_PREFIXES = new Set(['evs', 'hmn', 'hmr', 'men', 'mas'])
const TITLE_FIELDS = Object.freeze([
  ['m_novel_mains', 'title'],
  ['m_novel_events', 'title'],
  ['m_novel_homes', 'title'],
  ['m_novel_prologues', 'title'],
  ['m_novel_side_stories', 'title'],
  ['m_novel_others', 'title'],
  ['m_novel_characters', 'title'],
  ['m_novel_character_skins', 'title'],
  ['m_novel_main_chapters', 'title'],
])
const normalizedNovelIndexes = new WeakMap()
const storyTitleOverrideCaches = new WeakMap()
const defaultStoryTitleOverrideFetch = (url, options) => globalThis.fetch(url, options)

/** @param {string} category - 翻译文档类别。 @param {string} [id] - 剧本 ID。 @returns {string} CDN 源地址。 */
export function sourceUrl(category, id) {
  if (!CATEGORIES.has(category)) throw new TypeError('Unknown translation category')
  if (category === 'novels') {
    if (typeof id !== 'string' || !/^(?:evs|hmn|hmr|men|mas)_[A-Za-z0-9_-]+$/iu.test(id)) {
      throw new TypeError('A valid novel id is required')
    }
    return `${TRANSLATION_CDN}/novels/${encodeURIComponent(id)}/zh_Hant.json`
  }
  if (category === 'novelPackages') {
    if (typeof id !== 'string' || !NOVEL_PREFIXES.has(id)) {
      throw new TypeError('A valid novel prefix is required')
    }
    return `${TRANSLATION_CDN}/novels_${id}_all/zh_Hant.json`
  }
  return `${TRANSLATION_CDN}/${category}/zh_Hant.json`
}

function storyTitleOverrideCache(fetchImpl) {
  let cache = storyTitleOverrideCaches.get(fetchImpl)
  if (!cache) {
    cache = { values: new Map(), pending: new Map() }
    storyTitleOverrideCaches.set(fetchImpl, cache)
  }
  return cache
}

function parseStoryTitleOverrides(document) {
  if (!document || typeof document !== 'object' || Array.isArray(document)) return null
  const prototype = Object.getPrototypeOf(document)
  if (prototype !== Object.prototype && prototype !== null) return null
  const entries = Object.entries(document)
  if (entries.some(([key, title]) => (
    !/^(?:evs|hmn|hmr|men|mas)_[A-Za-z0-9_-]+$/u.test(key)
    || typeof title !== 'string'
    || title.trim() === ''
  ))) return null
  return Object.fromEntries(entries)
}

/**
 * 从库目录读取人工剧情标题覆盖；不存在时视为空表，失败响应不缓存。
 * @param {(url: string, options: object) => Promise<Response>} [fetchImpl] - 可替换的请求函数。
 * @param {string} [root='/lib'] - 资源库 URL 根路径。
 * @returns {Promise<Record<string, string>>} 按剧情 key 索引的标题。
 */
export async function loadStoryTitleOverrides(fetchImpl, root = '/lib') {
  const request = typeof fetchImpl === 'function' ? fetchImpl : defaultStoryTitleOverrideFetch
  const cache = storyTitleOverrideCache(request)
  const base = typeof root === 'string' && root.replace(/\/+$/u, '')
    ? root.replace(/\/+$/u, '')
    : '/lib'
  const path = `${base}/dotabyss/overrides/story-titles.json`
  if (cache.values.has(path)) return cache.values.get(path)
  if (cache.pending.has(path)) return cache.pending.get(path)

  const pending = (async () => {
    try {
      const response = await request(path, {
        headers: { Accept: 'application/json' },
        credentials: 'same-origin',
        cache: 'no-store',
      })
      if (!response?.ok) return {}
      const document = await response.json()
      const overrides = parseStoryTitleOverrides(document)
      if (overrides === null) return {}
      cache.values.set(path, overrides)
      return overrides
    } catch {
      return {}
    }
  })()
  cache.pending.set(path, pending)
  try {
    return await pending
  } finally {
    if (cache.pending.get(path) === pending) cache.pending.delete(path)
  }
}

function isFallbackStoryTitle(title, key) {
  const value = title.trim()
  if (!value || value === '未命名章节' || value === 'タイトル' || /^.+的剧情$/u.test(value)) return true
  if (key && value === `剧情 ${key}`) return true
  return /^剧情 (?:evs|hmn|hmr|men|mas)_[A-Za-z0-9_-]+$/u.test(value)
}

/**
 * 按人工覆盖、标题词典、角色名译名的顺序解析剧情标题。
 * @param {unknown} title - 目录中的原始标题。
 * @param {unknown} key - 剧情 key。
 * @param {{titles?: object|null, names?: object|null, overrides?: object|null}} [dictionaries] - 标题、角色名与人工覆盖表。
 * @returns {{text: string, fallback: boolean}} 显示文本及标题是否仍为回退标题。
 */
export function resolveStoryTitle(title, key, {
  titles = null,
  names = null,
  overrides = null,
} = {}) {
  const original = String(title ?? '')
  const storyKey = typeof key === 'string' ? key : ''
  if (storyKey && hasTranslation(storyKey, overrides)) {
    return { text: overrides[storyKey], fallback: false }
  }

  const fallback = isFallbackStoryTitle(original, storyKey)
  const fallbackText = (!original.trim() || original.trim() === 'タイトル' || original.trim() === '未命名章节') && storyKey
    ? `剧情 ${storyKey}`
    : original
  if (hasTranslation(original, titles)) return { text: titles[original], fallback }

  const match = /^(.+)的剧情$/u.exec(fallbackText.trim())
  if (match && hasTranslation(match[1], names)) {
    return { text: `${names[match[1]]}的剧情`, fallback: true }
  }
  return { text: fallbackText, fallback }
}

/**
 * 酒馆合并章以中段 key 为目录 key；仅把形状匹配且段号个位为 2 的中段展开。
 * @param {string|{key?: string, series?: string}} story - 剧情 key 或目录记录。
 * @returns {string[]} 要载入的剧本 key，顺序为首段、中段、末段。
 */
export function novelIdsForStory(story) {
  const key = typeof story === 'string' ? story : story?.key
  if (typeof key !== 'string' || key.length === 0) return []
  const isTavern = story?.series === 'tavern' || key.startsWith('hmr_')
  const match = /^hmr_(\d{9})(\d)2$/u.exec(key)
  if (!isTavern || !match) return [key]
  const groupPrefix = `hmr_${match[1]}${match[2]}`
  return [`${groupPrefix}1`, key, `${groupPrefix}3`]
}

/**
 * 从静态主数据提取剧情标题与角色名；可选的平表先合并，静态主数据冲突时覆盖。
 * @param {object} staticDoc - 嵌套静态主数据。
 * @param {object} [namesDoc] - names/zh_Hant.json 平表。
 * @returns {{titles: object, names: object}} 两份显示词典。
 */
export function mergeMasterDictionaries(staticDoc, namesDoc = {}) {
  const titles = Object.create(null)
  const names = Object.create(null)
  mergeFlatDictionary(names, namesDoc)

  for (const [tableName, fieldName] of TITLE_FIELDS) {
    const entries = staticDoc?.[tableName]?.[fieldName]
    mergeFlatDictionary(titles, entries)
  }
  mergeFlatDictionary(names, staticDoc?.m_characters?.name)
  return { titles, names }
}

function mergeFlatDictionary(target, source) {
  if (!source || typeof source !== 'object' || Array.isArray(source)) return
  for (const [key, value] of Object.entries(source)) {
    if (typeof value === 'string' && value.length > 0) target[key] = value
  }
}

/**
 * 创建按文档与语言缓存的 loader。主词表失败重试一次，逐剧本词表单次请求；最终失败不缓存。
 * @param {(url: string, options: object) => Promise<object>} [fetchImpl] - 测试或宿主提供的 fetch。
 * @returns {{load: Function, loadMasterDictionaries: Function, clear: Function}}
 */
export function createAbyssTranslationLoader(fetchImpl) {
  const request = typeof fetchImpl === 'function'
    ? fetchImpl
    : (url, options) => globalThis.fetch(url, options)
  const cache = new Map()

  function load(category, { id, variant = 'hans', refresh = false } = {}) {
    if (variant !== 'hans' && variant !== 'hant') throw new TypeError('Unknown translation variant')
    const source = sourceUrl(category, id)
    const cacheKey = `${category}|${id || ''}|${variant}`
    if (refresh) cache.delete(cacheKey)
    else if (cache.has(cacheKey)) return cache.get(cacheKey)

    const query = new URLSearchParams({ url: source, variant })
    if (refresh) query.set('refresh', '1')
    const endpoint = `/api/translations/fetch?${query.toString()}`
    const promise = (async () => {
      let lastError
      const maxAttempts = category === 'novels' || category === 'novelPackages' ? 1 : 2
      for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        try {
          const response = await request(endpoint, {
            headers: { Accept: 'application/json' },
            credentials: 'same-origin',
          })
          if (!response?.ok) throw new Error('Translation request failed')
          const document = await response.json()
          if (!document || typeof document !== 'object' || Array.isArray(document)) {
            throw new Error('Translation document is invalid')
          }
          return document
        } catch (error) {
          lastError = error
        }
      }
      throw lastError instanceof Error ? lastError : new Error('Translation request failed')
    })()
    cache.set(cacheKey, promise)
    return promise.catch((error) => {
      if (cache.get(cacheKey) === promise) cache.delete(cacheKey)
      throw error
    })
  }

  async function loadMasterDictionaries(variant = 'hans', { refresh = false } = {}) {
    const [namesDoc, staticDoc] = await Promise.all([
      load('names', { variant, refresh }),
      load('static', { variant, refresh }),
    ])
    return mergeMasterDictionaries(staticDoc, namesDoc)
  }

  return { load, loadMasterDictionaries, clear: () => cache.clear() }
}

/** @param {unknown} text - 原文。 @param {object} dictionary - 精确查表。 @returns {boolean} 是否有非空译文。 */
export function hasTranslation(text, dictionary) {
  if (typeof text !== 'string' || !text || !dictionary || typeof dictionary !== 'object') return false
  if (!Object.prototype.hasOwnProperty.call(dictionary, text)) return false
  const value = dictionary[text]
  return typeof value === 'string' && value.trim() !== ''
}

/** @param {unknown} text - 原文。 @param {object} dictionary - 精确查表。 @returns {unknown} 命中译文或原值。 */
export function translateText(text, dictionary) {
  return hasTranslation(text, dictionary) ? dictionary[text] : text
}

function normalizeNovelText(text) {
  return String(text)
    .replace(/<br\s*\/?\s*>/giu, '\n')
    .replace(/<[^<>]{1,64}>/gu, '')
    .replace(/\r\n?/gu, '\n')
    .replace(/[\p{White_Space}\uFEFF]+/gu, ' ')
    .trim()
}

function normalizedNovelIndex(dictionary) {
  let index = normalizedNovelIndexes.get(dictionary)
  if (index) return index

  const values = new Map()
  const ambiguous = new Set()
  for (const [key, value] of Object.entries(dictionary)) {
    if (typeof value !== 'string' || value.trim() === '') continue
    const normalized = normalizeNovelText(key)
    if (!normalized) continue
    if (values.has(normalized) && values.get(normalized) !== value) ambiguous.add(normalized)
    else values.set(normalized, value)
  }
  index = { values, ambiguous }
  normalizedNovelIndexes.set(dictionary, index)
  return index
}

function translateNovelText(text, dictionary) {
  if (hasTranslation(text, dictionary)) return dictionary[text]
  if (typeof text !== 'string' || !text || !dictionary || typeof dictionary !== 'object' || Array.isArray(dictionary)) return null
  const normalized = normalizeNovelText(text)
  if (!normalized) return null
  const index = normalizedNovelIndex(dictionary)
  if (index.ambiguous.has(normalized) || !index.values.has(normalized)) return null
  return index.values.get(normalized)
}

/** @param {unknown} name - 角色原名。 @param {object} dictionary - 角色名词典。 @returns {unknown} 命中译名或原值。 */
export function translatedName(name, dictionary) {
  return translateText(name, dictionary)
}

/**
 * 逐剧本词表缓存；只保存成功结果，按剧本 key 与语言隔离。
 * @param {{load: Function}} loader - 共享翻译 loader。
 * @returns {{load: Function, get: Function}}
 */
export function createNovelTranslationStore(loader) {
  const dictionaries = new Map()

  function keyOf(id, variant) {
    return JSON.stringify([id, variant])
  }

  async function load(story, variant = 'hans') {
    const storyKey = typeof story === 'string' ? story : story?.key
    const ids = novelIdsForStory(story)
    if (ids.length === 0) return null
    const key = keyOf(storyKey, variant)
    if (dictionaries.has(key)) return dictionaries.get(key)

    const prefixes = [...new Set(ids.map((id) => id.slice(0, 3)).filter((prefix) => NOVEL_PREFIXES.has(prefix)))]
    const packages = new Map()
    await Promise.all(prefixes.map(async (prefix) => {
      try {
        const document = await loader.load('novelPackages', { id: prefix, variant })
        if (document && typeof document === 'object' && !Array.isArray(document)) packages.set(prefix, document)
      } catch {
        // 分包取不到时下面逐条回退单文件，不影响已有单独词表。
      }
    }))
    const results = await Promise.all(ids.map(async (id) => {
      const packageDocument = packages.get(id.slice(0, 3))
      const packaged = packageDocument && Object.prototype.hasOwnProperty.call(packageDocument, id)
        ? packageDocument[id]
        : null
      if (packaged && typeof packaged === 'object' && !Array.isArray(packaged)) {
        return { id, dictionary: packaged }
      }
      try {
        const dictionary = await loader.load('novels', { id, variant })
        return { id, dictionary }
      } catch {
        return { id, dictionary: null }
      }
    }))
    const successful = results.filter(({ dictionary }) => (
      dictionary && typeof dictionary === 'object' && !Array.isArray(dictionary)
    ))
    if (successful.length === 0) return null

    let dictionary
    if (ids.length === 1) {
      dictionary = successful[0].dictionary
    } else {
      const entries = new Map()
      for (const result of successful) {
        if (result.id === storyKey) continue
        mergeNovelEntries(entries, result.dictionary, false)
      }
      const primary = successful.find((result) => result.id === storyKey)
      if (primary) mergeNovelEntries(entries, primary.dictionary, true)
      dictionary = Object.fromEntries(entries)
    }

    dictionaries.set(key, dictionary)
    return dictionary
  }

  function get(id, variant = 'hans') {
    return dictionaries.get(keyOf(id, variant)) ?? null
  }

  return { load, get }
}

function mergeNovelEntries(target, source, overwrite) {
  for (const [original, translation] of Object.entries(source)) {
    if (overwrite || !target.has(original)) target.set(original, translation)
  }
}

/**
 * 显示剧情文本。逐集词表优先，缺项再查标题词表；关闭时原样返回。
 * @param {unknown} text - 原文。
 * @param {{enabled?: boolean, novelDictionary?: object|null, titleDictionary?: object|null}} [options] - 当前显示设置。
 * @returns {string} 译文或原文。
 */
export function translatedStoryText(text, {
  enabled = false,
  novelDictionary = null,
  titleDictionary = null,
} = {}) {
  const original = String(text ?? '')
  if (!enabled) return original
  const novelTranslation = translateNovelText(original, novelDictionary)
  if (novelTranslation !== null) return novelTranslation
  return String(translateText(original, titleDictionary) ?? original)
}
