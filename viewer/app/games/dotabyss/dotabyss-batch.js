/**
 * DOTABYSS 批量下载的角色分组：把角色目录翻译成可提交的素材组。
 *
 * 角色目录（`archive.characters`）来自派生目录，带 `roster`：
 * - 立绘组是每个衣装变体 `CharaStand<art_id>`（变体 art_id 已带 G/X）
 *   与每个 Live2D 模型 id；
 * - 语音组优先用角色目录里的 `voiceGroups`（派生阶段从官方 catalog 得到，
 *   本机还没下载也能显示）；再并上代际索引里 `kind === "voice"` 的条目，
 *   组名以 `hmn_` / `hmr_` / `outv_` 加该角色的九位立绘 id 开头
 *   （基础 art_id 与 skins 变体 art_id 的前九位都算）。
 * - 剧情组按角色目录的剧情键分开：`hmn_` 与 `men_` 进入 `story`，`hmr_` 进入
 *   `r18`（仅 R18）；页面把两者合并成一个任务，分类文案是「角色剧情」。
 *
 * 没有 roster 的旧角色返回空分组，不猜资源名。分组去重后排序，
 * 页面据此决定分类是否可勾选，并按分类聚合成一个任务。
 *
 * @module viewer/app/core/dotabyss-batch
 */

/**
 * 去重并按字符序排序；非字符串与空串丢弃。
 * @param {string[]} values - 原始组名。
 * @returns {string[]} 新数组。
 */
function uniqueSorted(values) {
  return [...new Set(values.filter((value) => typeof value === 'string' && value))]
    .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
}

/**
 * 收集一个角色的九位立绘前缀。
 * @param {object} roster - 已校验的 `roster` 记录。
 * @returns {Set<string>} 九位数字前缀。
 */
function artPrefixes(roster) {
  const prefixes = new Set()
  const add = (value) => {
    if (typeof value !== 'string') return
    const digits = value.slice(0, 9)
    if (/^[0-9]{9}$/u.test(digits)) prefixes.add(digits)
  }
  add(roster.art_id)
  for (const skin of Array.isArray(roster.skins) ? roster.skins : []) {
    if (!skin) continue
    add(skin.art_id)
    for (const key of ['G', 'X']) {
      add(skin.variants?.[key]?.art_id)
    }
  }
  return prefixes
}

/**
 * 建立角色 id 到可用素材组的映射。
 *
 * @param {unknown} characters - `archive.characters`；每项可带 `roster`。
 * @param {unknown} entries - 代际索引条目；只读 `kind` 与 `group`。
 * @returns {Record<string, {sprites: string[], voice: string[]}>} 每个角色 id
 *   一组分组；没有 roster 的角色两个数组都为空。
 */
export function characterBatchGroups(characters, entries) {
  const result = {}
  const voiceGroups = []
  const completedGroups = new Set()
  const entriesByGroup = new Map()
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (!entry || typeof entry.group !== 'string' || !entry.group) continue
    if (!entriesByGroup.has(entry.group)) entriesByGroup.set(entry.group, [])
    entriesByGroup.get(entry.group).push(entry)
    if (entry.kind === 'voice') voiceGroups.push(entry.group)
  }
  for (const [group, groupedEntries] of entriesByGroup) {
    if (groupedEntries.length > 0 && groupedEntries.every((entry) => (
      entry.complete === true && Array.isArray(entry.files) && entry.files.length > 0
    ))) {
      completedGroups.add(group)
    }
  }

  for (const character of Array.isArray(characters) ? characters : []) {
    if (!character || character.id === undefined || character.id === null) continue
    const id = String(character.id)
    if (!id) continue
    const sprites = []
    const voice = []
    const roster = character.roster
    // 目录里的 `voice.count` 只有在语音文档已生成时才大于 0。增量下载会把
    // 语音文件写进索引，却没有同步语音文档；这时若按“组已完成”过滤，页面
    // 会显示“未下载”却禁用了下载按钮。文档没入库时保留入口，让用户能补。
    const voiceReady = (Number(roster?.voice?.count) || 0) > 0
    if (roster && typeof roster === 'object') {
      for (const skin of Array.isArray(roster.skins) ? roster.skins : []) {
        if (!skin) continue
        for (const key of ['G', 'X']) {
          const variant = skin.variants?.[key]
          if (variant && typeof variant.art_id === 'string' && variant.art_id) {
            sprites.push('CharaStand' + variant.art_id)
          }
        }
      }
      for (const model of Array.isArray(roster.live2d) ? roster.live2d : []) {
        if (model && typeof model.id === 'string' && model.id) sprites.push(model.id)
      }
      // 官方目录里已有、本机尚未导出的 Live2D 模型同样登记为可下载分组；
      // 下载后会被增量目录替换成真实 live2d 条目。
      for (const model of Array.isArray(roster.live2dGroups) ? roster.live2dGroups : []) {
        if (typeof model === 'string' && model) sprites.push(model)
      }

      const prefixes = [...artPrefixes(roster)]
      const matchesArt = (group) => prefixes.some((artId) => (
        group.startsWith('hmn_' + artId)
        || group.startsWith('hmr_' + artId)
        || group.startsWith('outv_' + artId)
      ))
      if (prefixes.length) {
        for (const group of Array.isArray(roster.voiceGroups) ? roster.voiceGroups : []) {
          if (typeof group === 'string' && group && matchesArt(group)) voice.push(group)
        }
        for (const group of voiceGroups) {
          if (matchesArt(group)) voice.push(group)
        }
      }
    }
    result[id] = {
      sprites: uniqueSorted(sprites).filter((group) => !completedGroups.has(group)),
      // 语音文档只收录 `outv_` 图鉴语音。文档没生成时保留这些组的入口，
      // 让用户能重新触发导出；`hmn_`/`hmr_` 剧情语音不生成文档，文件齐了
      // 就是已下载，不能继续显示成待下载。
      voice: uniqueSorted(voice).filter((group) => (
        !completedGroups.has(group) || (!voiceReady && group.startsWith('outv_'))
      )),
    }
  }
  return result
}

/**
 * 按角色目录里的剧情键建立角色剧情与 R18 分组。
 *
 * `hmn_` 是角色剧情、`men_` 是日常，两者都算角色剧情；
 * `hmr_` 是仅 R18 的部分。
 *
 * @param {unknown} characters - `archive.characters`；每项可带 `stories`。
 * @returns {Record<string, {story: string[], r18: string[]}>} 每个角色的剧情键，
 *   `story` 为角色剧情，`r18` 为其中的 R18 部分。
 */
export function characterStoryGroups(characters) {
  const result = {}
  for (const character of Array.isArray(characters) ? characters : []) {
    if (!character || character.id === undefined || character.id === null) continue
    const id = String(character.id)
    if (!id) continue
    const story = []
    const r18 = []
    for (const item of Array.isArray(character.stories) ? character.stories : []) {
      const key = item?.key
      if (typeof key !== 'string' || !key) continue
      if (item.playable === true) continue
      if (key.startsWith('hmn_') || key.startsWith('men_')) story.push(key)
      else if (key.startsWith('hmr_')) r18.push(key)
    }
    result[id] = { story: uniqueSorted(story), r18: uniqueSorted(r18) }
  }
  return result
}

/**
 * 把 overlay 的精简条目并入代际索引；同 key 的 overlay 条目覆盖基础条目。
 * overlay 只记录已成功导出的文件，因此有文件的条目标记为完整资源组。
 * @param {unknown} baseEntries - 基础代际索引条目。
 * @param {unknown} overlayEntries - 已校验 overlay 条目。
 * @returns {object[]} 合并后的索引条目。
 */
export function mergeOverlayEntries(baseEntries, overlayEntries) {
  const entries = new Map()
  for (const entry of Array.isArray(baseEntries) ? baseEntries : []) {
    if (entry && typeof entry.key === 'string' && entry.key) entries.set(entry.key, entry)
  }
  for (const entry of Array.isArray(overlayEntries) ? overlayEntries : []) {
    if (!entry || typeof entry.key !== 'string' || !entry.key) continue
    const files = Array.isArray(entry.files) ? entry.files : []
    entries.set(entry.key, { ...entry, complete: files.length > 0 })
  }
  return [...entries.values()]
}
