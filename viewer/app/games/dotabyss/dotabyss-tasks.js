/**
 * DOTABYSS 下载任务的标题、目标解析与结束判定。
 *
 * 按需下载会发布新代际；页面启动时读到的目录与索引不会自动跟着换，
 * 任务结束后重载一次才能让新素材立即可播放。
 *
 * @module viewer/app/games/dotabyss/dotabyss-tasks
 */

/** @param {unknown} values - 任意范围值。 @returns {string[]} 有效的非空字符串。 */
function strings(values) {
  return Array.isArray(values)
    ? values.filter((value) => typeof value === 'string' && value.trim()).map((value) => value.trim())
    : []
}

/** @param {object} character - 页面角色。 @returns {Set<string>} 角色的 art id。 */
function characterArtIds(character) {
  const roster = character?.roster
  if (!roster || typeof roster !== 'object') return new Set()
  const values = [roster.art_id]
  for (const skin of Array.isArray(roster.skins) ? roster.skins : []) {
    if (!skin || typeof skin !== 'object') continue
    values.push(skin.art_id)
    for (const variant of Object.values(skin.variants || {})) {
      if (variant && typeof variant.art_id === 'string') values.push(variant.art_id)
    }
  }
  const ids = new Set()
  for (const value of values) {
    if (typeof value !== 'string') continue
    for (const match of value.matchAll(/[0-9]{9}/gu)) ids.add(match[0])
  }
  return ids
}

/** @param {string} group - 素材组。 @param {Set<string>} artIds - 角色立绘 id。 @returns {boolean} 组名是否精确属于角色。 */
function artGroupMatch(group, artIds) {
  for (const artId of artIds) {
    if (group === 'CharaStand' + artId + 'G' || group === 'CharaStand' + artId + 'X') return true
    if (new RegExp('^(?:hmn|hmr|outv)_' + artId + '[0-9]*$', 'u').test(group)) return true
    if (new RegExp('^l2d_' + artId + '[0-9]+$', 'u').test(group)) return true
  }
  return false
}

/** @param {object} task - 服务端任务。 @param {object} context - 页面目录。 @returns {object|null} 唯一目标角色或章节。 */
function taskTarget(task, context = {}) {
  const { archive } = context
  const scope = task?.scope && typeof task.scope === 'object' && !Array.isArray(task.scope)
    ? task.scope : {}
  const storyKeys = [...new Set(strings(scope.story_keys))]
  const characters = Array.isArray(archive?.characters) ? archive.characters : []
  if (storyKeys.length) {
    const chapterMatches = []
    for (const arc of ['main', 'side']) {
      const chapters = Array.isArray(archive?.[arc]) ? archive[arc] : []
      for (let chapterIndex = 0; chapterIndex < chapters.length; chapterIndex += 1) {
        const chapter = chapters[chapterIndex]
        const keys = new Set((Array.isArray(chapter?.stories) ? chapter.stories : [])
          .map((story) => story?.key).filter((key) => typeof key === 'string'))
        const matched = storyKeys.filter((key) => keys.has(key))
        if (matched.length) chapterMatches.push({ arc, chapterIndex, chapter, matched })
      }
    }
    const containing = chapterMatches.filter((item) => item.matched.length === storyKeys.length)
    if (containing.length === 1) {
      const match = containing[0]
      const episodeIndex = match.chapter.stories.findIndex((story) => story?.key === storyKeys[0])
      return {
        kind: 'story',
        name: typeof match.chapter.title === 'string' ? match.chapter.title : '',
        path: '/' + match.arc,
        arc: match.arc,
        chapterIndex: match.chapterIndex,
        episodeIndex: Math.max(episodeIndex, 0),
      }
    }
    const owners = characters.filter((character) => {
      const keys = new Set((Array.isArray(character?.stories) ? character.stories : [])
        .map((story) => story?.key).filter((key) => typeof key === 'string'))
      return storyKeys.every((key) => keys.has(key))
    })
    if (owners.length === 1) {
      const owner = owners[0]
      return {
        kind: 'story',
        name: typeof owner.name === 'string' ? owner.name : '',
        path: '/characters/' + encodeURIComponent(String(owner.id)),
        characterId: String(owner.id),
        storyIndex: owner.stories.findIndex((story) => story?.key === storyKeys[0]),
      }
    }
    return null
  }

  const groups = strings(scope.groups)
  if (!groups.length) return null
  const owners = characters.filter((character) => {
    const artIds = characterArtIds(character)
    const roster = character?.roster
    const models = new Set((Array.isArray(roster?.live2d) ? roster.live2d : [])
      .map((model) => model?.id).filter((id) => typeof id === 'string'))
    const knownGroups = new Set([
      ...strings(roster?.voiceGroups),
      ...(Array.isArray(context?.batchGroups?.[String(character.id)]?.voice)
        ? context.batchGroups[String(character.id)].voice : []),
      ...(Array.isArray(context?.batchGroups?.[String(character.id)]?.sprites)
        ? context.batchGroups[String(character.id)].sprites : []),
    ])
    return groups.every((group) => knownGroups.has(group)
      || models.has(group)
      || artGroupMatch(group, artIds))
  })
  if (owners.length !== 1) return null
  const owner = owners[0]
  return {
    kind: 'character',
    name: typeof owner.name === 'string' ? owner.name : '',
    path: '/characters/' + encodeURIComponent(String(owner.id)),
    characterId: String(owner.id),
  }
}

/**
 * 生成任务卡标题；只有所有目标都能归到同一个角色或章节时才附加名称。
 * @param {object} task - 服务端任务快照。
 * @param {{archive?: object, batchGroups?: object}} [context] - 页面目录与分组。
 * @returns {string} 资源类型与可唯一反查的目标名。
 */
export function taskTitle(task, context = {}) {
  const scope = task?.scope && typeof task.scope === 'object' && !Array.isArray(task.scope)
    ? task.scope : {}
  if (scope.action === 'update') {
    return scope.update_mode === 'light' ? '资源更新 · 基础资料'
      : scope.update_mode === 'full' ? '资源更新 · 完整资源' : '资源更新'
  }
  if (scope.action === 'install') return '下载并安装'
  if (scope.action === 'import') return '导入资源包'
  if (scope.action === 'refresh_index') return '更新下载清单'
  if (scope.action === 'repair') return '修复资源'
  if (scope.action === 'delete') {
    const characterIds = strings(scope.delete_characters)
    if (characterIds.length === 1) {
      const id = characterIds[0]
      const character = (Array.isArray(context?.archive?.characters) ? context.archive.characters : [])
        .find((item) => String(item?.id) === id)
      return '删除资源 · ' + (character?.name || '角色 ' + id)
    }
    const storyKeys = strings(scope.delete_stories)
    if (storyKeys.length === 1) {
      const key = storyKeys[0]
      const stories = ['main', 'side'].flatMap((arc) => (
        Array.isArray(context?.archive?.[arc])
          ? context.archive[arc].flatMap((chapter) => Array.isArray(chapter?.stories) ? chapter.stories : [])
          : []
      ))
      for (const character of Array.isArray(context?.archive?.characters) ? context.archive.characters : []) {
        if (Array.isArray(character?.stories)) stories.push(...character.stories)
      }
      const story = stories.find((item) => item?.key === key)
      return '删除资源 · ' + (story?.title || key)
    }
    return '删除资源'
  }

  const kinds = strings(scope.kinds)
  const type = Array.isArray(scope.story_keys) && scope.story_keys.some((key) => typeof key === 'string' && key)
    ? '剧情'
    : kinds.includes('voice') ? '语音'
      : kinds.some((kind) => ['chara', 'charastand', 'live2d'].includes(kind)) ? '立绘'
        : kinds.includes('story') ? '剧情'
          : kinds.map((kind) => ({ bg: '背景', se: '音效', ui: '界面', cutin: '演出', anim: '动画' })[kind] || kind).join('、') || '资源'
  const target = taskTarget(task, context)
  return target?.name ? type + ' · ' + target.name : type
}

/**
 * 更新/清单任务保留范围摘要，普通下载不展示内部组名。
 * @param {object} task - 服务端任务快照。
 * @returns {string} 面向用户的范围摘要。
 */
export function taskRangeText(task) {
  const scope = task?.scope && typeof task.scope === 'object' && !Array.isArray(task.scope)
    ? task.scope : {}
  if (scope.action === 'update') {
    if (scope.update_mode === 'light') return '范围 基础资料'
    if (scope.update_mode === 'full') return '范围 完整资源'
  }
  if (scope.action === 'refresh_index') return '范围 官方清单'
  const storyKeys = strings(scope.story_keys)
  if (storyKeys.length) return '范围 ' + storyKeys.length + ' 段剧情'
  const groups = strings(scope.groups)
  if (groups.length) return '范围 ' + new Intl.NumberFormat('zh-CN').format(groups.length) + ' 项'
  const prefixes = strings(scope.prefixes)
  if (prefixes.length) return '范围 ' + prefixes.length + ' 类资源'
  return ''
}

/** @param {object} task - 服务端任务。 @param {object} context - 页面目录。 @returns {object|null} 任务可跳转目标。 */
export function taskNavigation(task, context = {}) {
  return taskTarget(task, context)
}

/**
 * 检查待跟踪任务是否都已结束。
 *
 * 任务不在列表里按「还在等」处理，与 TSKX 的做法一致；只有至少一个任务
 * 成功完成且没有任务仍在排队或下载时，页面才需要重载。
 *
 * @param {Iterable<string|number>} pending - 本页提交的任务 id。
 * @param {unknown[]} tasks - `/api/tasks` 的 tasks 数组。
 * @returns {{waiting: boolean, done: boolean, finished: string[]}} 是否还有
 *   未结束任务、是否有任务成功完成，以及可以移出待跟踪集合的任务 id。
 */
export function pendingTaskProgress(pending, tasks) {
  const ids = []
  for (const value of pending || []) {
    if (value !== undefined && value !== null && value !== '') ids.push(String(value))
  }
  const byId = new Map()
  for (const task of Array.isArray(tasks) ? tasks : []) {
    if (task && task.id !== undefined && task.id !== null) {
      byId.set(String(task.id), task)
    }
  }

  let waiting = false
  let done = false
  const finished = []
  for (const id of ids) {
    const task = byId.get(id)
    if (!task) {
      waiting = true
      continue
    }
    const state = String(task.state || '')
    if (state === 'pending' || state === 'running') {
      waiting = true
      continue
    }
    finished.push(id)
    if (state === 'done') done = true
  }
  return { waiting, done, finished }
}
