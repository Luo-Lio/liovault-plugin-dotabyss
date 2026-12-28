/**
 * 把 DOTABYSS 派生目录整理成页面可直接渲染的视图。
 *
 * 这一层只做分组与计数，不读取 DOM、不请求数据、不生成标题：
 * - 主线与支线按剧情键的数字段前六位归组，组名取该组第一条剧情的标题；
 * - 角色剧情由 `character_id` 归属，覆盖角色、日常与 R18 三类；
 * - 新代际的角色目录取 `roster`（主数据全部角色），旧代际退回 `characters`；
 * - 酒馆段落已经包含在角色个人剧情里，不再单独成视图；
 * - 无法归入任何视图的剧情单独返回，页面必须显式提示，不能静默丢弃。
 *
 * @module viewer/app/core/dotabyss-archive
 */

const STORY_KEY = /^(?:mas|men|hmn|hmr|evs)_(\d+)$/u
const MAIN_SERIES = 'main'
const SIDE_SERIES = 'side'
const CHARACTER_SERIES = Object.freeze(['chara', 'home', 'tavern'])

/**
 * 取剧情键中用于归组的六位数字段。
 * @param {string} key - 已校验的剧情键，如 `mas_1001000101`。
 * @returns {string|null} 六位分组键；不符合剧情键形状时返回 null。
 */
export function storyGroupKey(key) {
  const match = STORY_KEY.exec(key)
  return match === null ? null : match[1].slice(0, 6)
}

/**
 * 按剧情键数字段分组；组内与组间都按剧情键排序，保证渲染顺序稳定。
 * @param {object[]} stories - 目录中同一系列的剧情。
 * @returns {{key: string, title: string, stories: object[], playable: number}[]} 分组列表。
 */
function groupStories(stories) {
  const groups = new Map()
  for (const story of [...stories].sort((left, right) => left.key.localeCompare(right.key))) {
    const group = storyGroupKey(story.key)
    if (group === null) continue
    if (!groups.has(group)) groups.set(group, [])
    groups.get(group).push(story)
  }
  return [...groups.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, items]) => ({
      key,
      title: items[0].title,
      stories: items,
      playable: items.filter((story) => story.playable).length,
    }))
}

/**
 * 统计一组剧情中可播放的数量。
 * @param {object[]} stories - 剧情列表。
 * @returns {number} 可播放条数。
 */
function playableCount(stories) {
  return stories.filter((story) => story.playable).length
}

/** @param {string} left - 左侧字符串。 @param {string} right - 右侧字符串。 @returns {number} 稳定的字符序比较结果。 */
function compareText(left, right) {
  return left < right ? -1 : left > right ? 1 : 0
}

/** @param {unknown} value - 候选名字。 @returns {boolean} 是否为角色编号占位名。 */
function isPlaceholderName(value) {
  return typeof value !== 'string' || !value.trim() || /^角色 \d+$/u.test(value.trim())
}

/** @param {unknown} voice - 语音文档索引。 @returns {boolean} 是否为非空语音索引。 */
function hasVoice(voice) {
  return Boolean(voice && typeof voice === 'object' && Number(voice.count) > 0)
}

/** @param {string} id - 角色目录 id。 @param {Map<string, object>} rosterById - roster 行索引。 @returns {string} 家族基 id 或原 id。 */
function rosterOwnerId(id, rosterById) {
  if (!/^[0-9]{9}$/u.test(id) || id.endsWith('000')) return id
  const base = id.slice(0, -3) + '000'
  return rosterById.has(base) ? base : id
}

/** @param {object[]} members - 同一 roster 家族的成员行。 @param {object} base - 基角色行。 @returns {object} 合并后的 roster。 */
function mergeRosterFamily(members, base) {
  const orderedMembers = [...members].sort((left, right) => compareText(left.id, right.id))
  const rows = [base, ...orderedMembers.filter((item) => item.id !== base.id)]
  const skins = []
  const skinsByArtId = new Map()
  for (const row of rows) {
    for (const skin of Array.isArray(row.skins) ? row.skins : []) {
      const appended = row.id === base.id
        ? skin
        : { ...skin, label: '皮肤 ' + Number(row.id.slice(-3)) }
      const artId = typeof skin?.art_id === 'string' ? skin.art_id : ''
      if (artId && skinsByArtId.has(artId)) {
        const existing = skinsByArtId.get(artId)
        const mergedVariants = { ...(appended.variants || {}) }
        for (const [variantName, existingVariant] of Object.entries(existing.variants || {})) {
          const appendedVariant = mergedVariants[variantName]
          mergedVariants[variantName] = appendedVariant
            ? {
                ...appendedVariant,
                ...Object.fromEntries(
                  Object.entries(existingVariant).filter(([, value]) => value !== null && value !== undefined),
                ),
              }
            : existingVariant
        }
        const merged = {
          ...appended,
          ...existing,
          variants: mergedVariants,
        }
        skins[skins.indexOf(existing)] = merged
        skinsByArtId.set(artId, merged)
        continue
      }
      if (artId) skinsByArtId.set(artId, appended)
      skins.push(appended)
    }
  }

  const live2dById = new Map()
  for (const row of rows) {
    for (const model of Array.isArray(row.live2d) ? row.live2d : []) {
      if (model && typeof model.id === 'string' && !live2dById.has(model.id)) {
        live2dById.set(model.id, model)
      }
    }
  }
  const live2d = [...live2dById.values()].sort((left, right) => compareText(left.id, right.id))
  const live2dGroups = [...new Set(rows.flatMap((row) => Array.isArray(row.live2dGroups) ? row.live2dGroups : []))]
    .sort(compareText)
  const voiceGroups = [...new Set(rows.flatMap((row) => Array.isArray(row.voiceGroups) ? row.voiceGroups : []))]
    .sort(compareText)
  const voice = hasVoice(base.voice)
    ? base.voice
    : rows.slice(1).map((row) => row.voice).find(hasVoice) ?? base.voice ?? null

  return { ...base, skins, live2d, live2dGroups, voiceGroups, voice }
}

/**
 * 把已校验的 DOTABYSS 目录整理成视图模型。
 *
 * 复杂度：时间 O(stories log stories + characters × stories)（角色归属用 Map 索引后为线性），
 * 空间 O(stories + characters)。
 *
 * @param {{characters: object[], stories: object[], roster?: object[]}} catalog - `parseCatalog` 的结果。
 * @returns {{
 *   main: object[], side: object[],
 *   characters: object[], unassigned: object[],
 *   stats: {mainChapters: number, mainEpisodes: number, sideChapters: number, sideEpisodes: number, characters: number, stories: number, playable: number}
 * }} 视图模型。
 */
export function buildArchive(catalog) {
  if (!catalog || typeof catalog !== 'object' || Array.isArray(catalog)) throw new Error('目录必须是对象')
  if (!Array.isArray(catalog.stories) || !Array.isArray(catalog.characters)) throw new Error('目录缺少 stories 或 characters')

  const bySeries = new Map()
  for (const story of catalog.stories) {
    if (!bySeries.has(story.series)) bySeries.set(story.series, [])
    bySeries.get(story.series).push(story)
  }

  const main = groupStories(bySeries.get(MAIN_SERIES) ?? [])
  const side = groupStories(bySeries.get(SIDE_SERIES) ?? [])

  const roster = Array.isArray(catalog.roster) ? catalog.roster : []
  const rosterById = new Map(roster.map((item) => [item.id, item]))
  // 同一人物可能有两套 id:主数据 character_id(七位)与官方 art id(九位)。
  // 主数据行的 skins 已带九位 art_id,官方基行存在时按其家族归并,避免同名重复卡。
  const artIdsOfRow = (row) => {
    const skins = Array.isArray(row.skins) ? row.skins : []
    return [
      typeof row.art_id === 'string' ? row.art_id : '',
      ...skins.map((skin) => skin?.art_id),
    ].filter((artId) => typeof artId === 'string' && /^[0-9]{9}$/u.test(artId))
  }
  const personKeyOfRow = (row) => {
    const id = row?.id
    if (typeof id !== 'string' || !id) return id
    if (/^[0-9]{9}$/u.test(id)) return rosterOwnerId(id, rosterById)
    const artIds = artIdsOfRow(row)
    const baseArt = artIds.find((artId) => artId.endsWith('000'))
      || (artIds[0] ? artIds[0].slice(0, -3) + '000' : null)
    return baseArt && rosterById.has(baseArt) ? baseArt : id
  }
  const personByRowId = new Map(roster.map((item) => [item.id, personKeyOfRow(item)]))
  // 官方行可能整行缺失(只导入了主数据),剧情却按九位 art id 归属；
  // 用 roster 行自己的 art_id/skins 建反查,别让剧情掉进「未归入」。
  const personByArt = new Map()
  for (const item of roster) {
    const owner = personByRowId.get(item.id)
    for (const artId of artIdsOfRow(item)) {
      if (!personByArt.has(artId)) personByArt.set(artId, owner)
    }
  }
  const rosterFamilies = new Map()
  for (const item of roster) {
    const ownerId = personKeyOfRow(item)
    if (!rosterFamilies.has(ownerId)) rosterFamilies.set(ownerId, [])
    rosterFamilies.get(ownerId).push(item)
  }
  const legacyById = new Map(catalog.characters.map((character) => [character.id, character]))
  const ownerForId = (id) => {
    if (typeof id !== 'string') return id
    if (personByRowId.has(id)) return personByRowId.get(id)
    // 七位主数据角色 id 的立绘键里带九位 art id;按 art 家族并到 roster 行。
    const legacyArt = String(legacyById.get(id)?.portrait_key || '').match(/([0-9]{9})/u)
    if (legacyArt && personByArt.has(legacyArt[1])) return personByArt.get(legacyArt[1])
    // 剧情里的 character_id 是九位 art id,roster 可能只有七位主数据行。
    const artBase = /^[0-9]{9}$/u.test(id) ? rosterOwnerId(id, rosterById) : id
    if (personByArt.has(artBase)) return personByArt.get(artBase)
    return rosterOwnerId(id, rosterById)
  }

  const characterStories = new Map()
  for (const series of CHARACTER_SERIES) {
    for (const story of bySeries.get(series) ?? []) {
      if (!story.character_id) continue
      const ownerId = ownerForId(story.character_id)
      if (!characterStories.has(ownerId)) characterStories.set(ownerId, [])
      characterStories.get(ownerId).push(story)
    }
  }

  // 角色目录：新代际带 `roster`（主数据全部角色），旧代际退回 `characters`。
  // roster 里的角色可能有皮肤、语音而没有个人剧情；剧情角色若不在 roster 里
  // （旧目录或数据缺口）追加在后面，不能让它的章节从角色视图消失。
  const rosterIds = new Set(roster.map((item) => item.id))
  const characterBase = roster.length > 0
    ? roster.filter((item) => ownerForId(item.id) === item.id).map((item) => {
      const members = rosterFamilies.get(item.id) ?? [item]
      const orderedMembers = [...members].sort((left, right) => compareText(left.id, right.id))
      const legacyMembers = catalog.characters.filter((character) => ownerForId(character.id) === item.id)
      const candidates = [legacyById.get(item.id), ...orderedMembers, ...legacyMembers]
      const name = isPlaceholderName(item.name)
        ? candidates.find((candidate) => !isPlaceholderName(candidate?.name))?.name ?? item.name
        : item.name
      const portraitKey = legacyById.get(item.id)?.portrait_key
        || legacyMembers.find((character) => character.portrait_key)?.portrait_key
        || ''
      // 身份优先用七位角色 id：九位只是立绘/单位 art id，资源仍由 roster 家族持有。
      const displayId = [item, ...orderedMembers, ...legacyMembers]
        .map((member) => String(member.id))
        .find((id) => /^[0-9]{7}$/u.test(id)) ?? item.id
      return {
        id: displayId,
        ownerKey: item.id,
        name,
        portrait_key: portraitKey,
        roster: mergeRosterFamily(members, { ...item, name }),
      }
    })
    : catalog.characters.map((character) => ({ ...character, roster: null }))
  if (roster.length > 0) {
    for (const character of catalog.characters) {
      if (!rosterIds.has(character.id) && ownerForId(character.id) === character.id) {
        characterBase.push({ ...character, roster: null })
      }
    }
  }

  const characters = characterBase.map((character) => {
    const stories = [...(characterStories.get(character.ownerKey ?? character.id) ?? [])].sort((left, right) => left.key.localeCompare(right.key))
    return {
      ...character,
      stories,
      playable: playableCount(stories),
    }
  })

  // 角色剧情已经收进角色视图；这里不再单独产出酒馆分组。
  const assigned = new Set()
  for (const group of [...main, ...side]) for (const story of group.stories) assigned.add(story.key)
  for (const character of characters) for (const story of character.stories) assigned.add(story.key)
  const unassigned = catalog.stories.filter((story) => !assigned.has(story.key))

  return {
    main,
    side,
    characters,
    unassigned,
    stats: {
      mainChapters: main.length,
      mainEpisodes: main.reduce((total, chapter) => total + chapter.stories.length, 0),
      sideChapters: side.length,
      sideEpisodes: side.reduce((total, chapter) => total + chapter.stories.length, 0),
      characters: characters.length,
      stories: catalog.stories.length,
      playable: playableCount(catalog.stories),
    },
  }
}
