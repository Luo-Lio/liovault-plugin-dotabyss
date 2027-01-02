/**
 * DOTABYSS 专属的派生目录与剧情程序读取层。
 *
 * 这一层只做纯数据：校验目录/程序的身份与形状、把相对路径解析成同源地址、
 * 从代际索引里挑出唯一图片文件。DOM、播放时序和安全边界之外的布局都不在这里。
 *
 * 失败关闭的边界：
 * - 目录与程序必须匹配代际索引的 `source`；`generation` 只校验是否为安全路径段；
 * - 只接受已声明的事件类型，未知类型在播放前直接抛错；
 * - 所有相对路径按 POSIX 段校验，拒绝点段、反斜杠、绝对地址与编码绕过。
 *
 * @module viewer/app/games/dotabyss/dotabyss-catalog
 */

import { fetchJson, normalizeLibraryRoot } from '../../core/config.js'
import { entryUrl } from '../../core/library-view.js'
import { userVisibleEntries } from '../../core/library.js'

/** 本模块只服务这一个游戏；派生目录与身份校验都写死，避免页面参数漂移。 */
export const GAME = 'dotabyss'

const SCHEMA = 1
/** 派生数据允许的来源模式：本机快照与官方 CDN。 */
const SOURCE_MODES = Object.freeze(['offline_snapshot', 'official_cdn'])
const CANVAS = Object.freeze({ width: 1920, height: 1080 })

/** 图片文件的角色优先级：先纹理，再通用图片/预览；同一角色出现多份视为歧义。 */
const IMAGE_ROLES = Object.freeze(['texture', 'image', 'preview', 'thumbnail'])

/** 资源浏览的固定类别顺序；未知 kind 追加在末尾，按首次出现顺序排列。 */
const KIND_ORDER = Object.freeze([
  'chara', 'charastand', 'spine', 'live2d', 'cutin', 'anim', 'emo', 'bg', 'picturebook',
  'icon', 'ui', 'story', 'voice', 'bgm', 'se', 'font', 'other',
])

/** kind 到界面标签的映射；未登记的 kind 原样显示，不猜测资源含义。 */
const KIND_LABELS = Object.freeze({
  chara: '角色立绘',
  charastand: '剧情立绘',
  spine: 'Spine 模型',
  live2d: 'Live2D 模型',
  cutin: '切入演出',
  anim: '动画',
  emo: '情绪符号',
  bg: '背景',
  picturebook: '插画',
  icon: '图标',
  ui: '界面',
  story: '剧情文本',
  voice: '语音',
  bgm: '音乐',
  se: '音效',
  font: '字体',
  other: '其他',
})

const BYTE_UNITS = Object.freeze([
  { size: 1024 ** 3, label: 'GiB' },
  { size: 1024 ** 2, label: 'MiB' },
  { size: 1024, label: 'KiB' },
])

/** @param {unknown} value - 待校验值。@param {string} label - 字段名。@returns {object} 非数组对象。 */
function record(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(label + ' 必须是对象')
  return value
}

/**
 * 校验一段文本；默认拒绝空串与控制字符。
 * @param {unknown} value - 待校验值。
 * @param {string} label - 字段名。
 * @param {{allowEmpty?: boolean, multiline?: boolean}} [options] - 是否允许空串/换行。
 * @returns {string} 原字符串。
 */
function text(value, label, { allowEmpty = false, multiline = false } = {}) {
  if (typeof value !== 'string') throw new Error(label + ' 必须是字符串')
  const control = multiline ? /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u : /[\u0000-\u001f\u007f]/u
  if (control.test(value)) throw new Error(label + ' 不能含控制字符')
  if (!allowEmpty && !value.trim()) throw new Error(label + ' 不能为空')
  return value
}

/** @param {unknown} value - 待校验列表。@param {string} label - 字段名。@returns {Array} 原列表。 */
function list(value, label) {
  if (!Array.isArray(value)) throw new Error(label + ' 必须是数组')
  return value
}

/** @param {unknown} value - 待校验值。@param {string} label - 字段名。@returns {boolean} 严格布尔值。 */
function flag(value, label) {
  if (typeof value !== 'boolean') throw new Error(label + ' 必须是布尔值')
  return value
}

/** @param {unknown} value - 待校验列表。@param {string} label - 字段名。@returns {string[]} 非空文本列表。 */
function texts(value, label) {
  return list(value, label).map((item, index) => text(item, `${label}[${index}]`))
}

/**
 * 校验可选的章节序号字段；缺省时为 1。
 * @param {unknown} value - 待校验值。
 * @param {string} label - 字段名。
 * @returns {number} 正整数。
 */
function optionalCount(value, label) {
  if (value === undefined) return 1
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(label + ' 必须是正整数')
  return value
}

/**
 * 校验并拆分 POSIX 相对路径；返回原始段，供后续按段编码。
 * @param {unknown} value - 目录里的 program_path 或类似相对路径。
 * @param {string} [label='path'] - 字段名。
 * @returns {string[]} 不含空段、点段或反斜杠的路径段。
 */
export function safeRelativePath(value, label = 'path') {
  text(value, label)
  if (value.includes('\\')) throw new Error(label + ' 必须是 POSIX 相对路径')
  if (/^[a-z][a-z0-9+.-]*:/iu.test(value) || value.startsWith('//')) throw new Error(label + ' 不允许绝对地址')
  if (/[?#]/u.test(value)) throw new Error(label + ' 不能含查询串或片段')
  const parts = value.split('/')
  if (parts.some((part) => !part || part === '.' || part === '..')) throw new Error(label + ' 含不安全路径段')
  for (const part of parts) {
    if (part.includes(':')) throw new Error(label + ' 含不允许的路径字符')
    let decoded
    try {
      decoded = decodeURIComponent(part)
    } catch {
      throw new Error(label + ' 含无效路径编码')
    }
    // 编码后的点段/斜杠/反斜杠会被服务器解码成另一条路径，必须在请求前拒绝。
    if (!decoded || decoded === '.' || decoded === '..' || /[/\\]/u.test(decoded) || /[\u0000-\u001f\u007f]/u.test(decoded)) {
      throw new Error(label + ' 含编码后的不安全路径段')
    }
  }
  return parts
}

/** @param {unknown} value - 代际 id。@param {string} [label='generation'] - 字段名。@returns {string} 可安全编码的路径段。 */
function segment(value, label = 'generation') {
  text(value, label)
  if (value === '.' || value === '..' || /[/\\?#]/u.test(value)) throw new Error(label + ' 必须是单个路径段')
  return value
}

/** @param {string} libraryRoot - 同源库根路径。@returns {string} 无尾斜杠的根；根目录时为 ''。 */
function rootBase(libraryRoot) {
  return normalizeLibraryRoot(libraryRoot).replace(/\/$/u, '')
}

/**
 * 当前派生目录根;代际身份在文档正文中校验,不进入 URL。
 * @param {string} libraryRoot - 同源库根路径。
 * @param {string} generation - 代际 id。
 * @returns {string} 稳定的目录绝对路径。
 */
export function derivedBase(libraryRoot, generation) {
  segment(generation)
  return `${rootBase(libraryRoot)}/derived/${GAME}`
}

/**
 * 目录文档地址。
 * @param {string} libraryRoot - 同源库根路径。
 * @param {string} generation - 代际 id。
 * @returns {string} `/lib/derived/dotabyss/catalog.json`。
 */
export function catalogUrl(libraryRoot, generation) {
  return derivedBase(libraryRoot, generation) + '/catalog.json'
}

/**
 * 派生目录内任意 JSON 的地址；语音索引与章节程序共用同一套相对路径规则。
 * @param {string} libraryRoot - 同源库根路径。
 * @param {string} generation - 代际 id。
 * @param {string} path - 派生目录里的相对路径。
 * @returns {string} 按段编码的同源绝对路径。
 */
export function derivedPathUrl(libraryRoot, generation, path) {
  const parts = safeRelativePath(path, 'derived_path')
  return derivedBase(libraryRoot, generation) + '/' + parts.map(encodeURIComponent).join('/')
}

/**
 * 程序文档地址；`program_path` 相对目录文档所在目录解析。
 * @param {string} libraryRoot - 同源库根路径。
 * @param {string} generation - 代际 id。
 * @param {string} programPath - 目录里的相对路径。
 * @returns {string} 按段编码的同源绝对路径。
 */
export function programUrl(libraryRoot, generation, programPath) {
  return derivedPathUrl(libraryRoot, generation, programPath)
}

/**
 * 按需下载的增量观看清单地址。
 * @param {string} libraryRoot - 同源库根路径。
 * @param {string} generation - 代际 id。
 * @returns {string} `/lib/derived/dotabyss/view/overlay.json`。
 */
export function viewOverlayUrl(libraryRoot, generation) {
  return derivedBase(libraryRoot, generation) + '/view/overlay.json'
}

/**
 * 读取并校验当前代际的增量观看清单；缺失或损坏时返回 null。
 * @param {{libraryRoot: string, generation: string, fetchImpl?: typeof fetch}} options - 地址与可注入 fetch。
 * @returns {Promise<object|null>} 身份匹配且含精简索引条目的 overlay。
 */
export async function loadDotabyssOverlay({ libraryRoot, generation, fetchImpl }) {
  try {
    const overlay = await fetchJson(viewOverlayUrl(libraryRoot, generation), { fetchImpl })
    if (!overlay || typeof overlay !== 'object' || Array.isArray(overlay)
      || overlay.schema !== SCHEMA || overlay.game !== GAME || overlay.generation !== generation
      || !Array.isArray(overlay.entries)) return null
    const keys = new Set()
    for (const entry of overlay.entries) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)
        || typeof entry.key !== 'string' || !entry.key
        || keys.has(entry.key)
        || typeof entry.kind !== 'string' || !entry.kind
        || typeof entry.group !== 'string'
        || !Array.isArray(entry.files)
        || entry.files.some((file) => !file || typeof file !== 'object' || Array.isArray(file)
          || typeof file.role !== 'string' || typeof file.path !== 'string')) return null
      keys.add(entry.key)
      for (const file of entry.files) {
        try {
          safeRelativePath(file.path, 'overlay.files[].path')
        } catch {
          return null
        }
      }
    }
    return overlay
  } catch {
    return null
  }
}

/**
 * 把增量目录补丁叠加到基础目录上。
 *
 * 身份不符、结构损坏或没有补丁时原样返回基础目录；章节按 `key`、角色按
 * `id` 覆盖，Live2D 按模型 id 合并。补丁本身不参与身份校验，最终仍由
 * `parseCatalog` 统一校验合并结果。
 * @param {unknown} doc - `catalog.json` 解析结果。
 * @param {unknown} overlay - `overlay.json` 解析结果。
 * @param {string} generation - 当前激活代际。
 * @returns {object} 合并后的目录；无有效补丁时返回原对象。
 */
export function applyCatalogOverlay(doc, overlay, generation) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return doc
  if (!overlay || typeof overlay !== 'object' || Array.isArray(overlay)) return doc
  if (overlay.schema !== 1 || overlay.game !== GAME || overlay.generation !== generation) return doc
  const patch = overlay.catalog
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return doc
  const next = { ...doc }
  next.stories = mergeCatalogRows(doc.stories, patch.stories, 'key')
  next.characters = mergeCatalogRows(doc.characters, patch.characters, 'id')
  next.roster = mergeCatalogRows(doc.roster, patch.roster, 'id')
  if (patch.live2d && typeof patch.live2d === 'object' && !Array.isArray(patch.live2d)) {
    const base = doc.live2d && typeof doc.live2d === 'object' && !Array.isArray(doc.live2d)
      ? doc.live2d
      : {}
    next.live2d = { ...base, ...patch.live2d }
  }
  if (typeof patch.ui === 'string') next.ui = patch.ui
  return next
}

/**
 * 按字段覆盖目录行；补丁行缺字段时跳过，交给最终解析报错。
 * @param {unknown} base - 基础行数组。
 * @param {unknown} patch - 补丁行数组。
 * @param {string} field - `key` 或 `id`。
 * @returns {object[]} 合并后的行数组。
 */
function mergeCatalogRows(base, patch, field) {
  const rows = Array.isArray(base) ? base.slice() : []
  if (!Array.isArray(patch)) return rows
  const positions = new Map()
  rows.forEach((row, position) => {
    if (!row || typeof row !== 'object' || Array.isArray(row)) return
    const value = row[field]
    if (typeof value === 'string' && value) positions.set(value, position)
  })
  for (const row of patch) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) continue
    const value = row[field]
    if (typeof value !== 'string' || !value) continue
    const position = positions.get(value)
    if (position === undefined) {
      positions.set(value, rows.length)
      rows.push(row)
    } else {
      rows[position] = row
    }
  }
  return rows
}

/**
 * 当前游戏的稳定素材根，供 `entryUrl` 拼接图片地址。
 * @param {string} libraryRoot - 同源库根路径。
 * @returns {string} 无尾斜杠的游戏素材根。
 */
export function gameAssetBase(libraryRoot) {
  return `${rootBase(libraryRoot)}/${GAME}`
}

/** @param {unknown} value - 目录 source。@param {string} [label='source'] - 字段名。@returns {{asset_version: string, catalog_hash: string}} 白名单来源。 */
function sourceOf(value, label = 'source') {
  const source = record(value, label)
  return {
    asset_version: text(source.asset_version, label + '.asset_version'),
    catalog_hash: text(source.catalog_hash, label + '.catalog_hash'),
  }
}

/** @param {object} left - 已校验来源。@param {object} right - 已校验来源。@returns {boolean} 两个摘要是否完全一致。 */
function sameSource(left, right) {
  return left.asset_version === right.asset_version && left.catalog_hash === right.catalog_hash
}

/**
 * 校验派生文档的身份字段。
 *
 * 资源库是扁平布局，稳定路径 `/lib/derived/dotabyss/...` 总指向当前活树；
 * 增量导入会复用上一代派生文件，文档里的 `generation` 因此可能落后于清单。
 * 内容身份以 `source`（asset_version + catalog_hash）为准，代际号只校验格式，
 * 不参与比较。
 * @param {object} input - 已解析文档。
 * @param {string} label - 文档名，用于错误消息。
 * @param {object} source - 期望来源。
 * @returns {void}
 */
function checkDerivedIdentity(input, label, source) {
  segment(input.generation, label + ' generation')
  if (!sameSource(sourceOf(input.source, label + ' source'), source)) {
    throw new Error(label + '来源与代际索引不一致')
  }
  if (!SOURCE_MODES.includes(input.source_mode)) {
    throw new Error(label + ' source_mode 不受支持: ' + input.source_mode)
  }
}

/**
 * 校验目录文档；任何身份不符都在返回前抛错，绝不把坏目录降级成空目录。
 *
 * ``roster`` 是角色鉴赏目录（旧代际没有这个字段，按空数组处理）：它覆盖主数据
 * 里的全部角色，带皮肤 G/X 立绘、Live2D 与语音索引；``characters`` 仍只含
 * 剧情登场角色，保持旧前端兼容。
 * @param {unknown} doc - `catalog.json` 解析结果。
 * @param {{generation: string, source: object}} expected - 来自激活代际索引的坐标。
 * @returns {{schema: number, game: string, generation: string, source: object, source_mode: string, characters: object[], stories: object[], roster: object[], ui: string|null, live2d: object}} 白名单目录。
 */
export function parseCatalog(doc, expected) {
  const input = record(doc, '剧情目录')
  const identity = record(expected, '目录期望身份')
  const generation = segment(identity.generation, 'expected.generation')
  const source = sourceOf(identity.source, 'expected.source')

  if (input.schema !== SCHEMA) throw new Error('剧情目录 schema 不兼容: ' + input.schema)
  if (input.game !== GAME) throw new Error('剧情目录游戏身份不匹配: ' + input.game)
  checkDerivedIdentity(input, '剧情目录', source)

  const characterIds = new Set()
  const characters = list(input.characters, 'characters').map((raw, index) => {
    const item = record(raw, `characters[${index}]`)
    const id = text(item.id, `characters[${index}].id`)
    if (characterIds.has(id)) throw new Error('重复角色: ' + id)
    characterIds.add(id)
    return { id, name: text(item.name, `characters[${index}].name`), portrait_key: text(item.portrait_key, `characters[${index}].portrait_key`) }
  })

  const storyKeys = new Set()
  const stories = list(input.stories, 'stories').map((raw, index) => {
    const story = storyOf(raw, index, characterIds)
    if (storyKeys.has(story.key)) throw new Error('重复章节: ' + story.key)
    storyKeys.add(story.key)
    return story
  })

  // 原生窗口文档路径；null 表示这一代没有导出窗口，播放层退回 CSS 文本框。
  const ui = input.ui === undefined || input.ui === null ? null : safeRelativePath(input.ui, 'ui').join('/')
  // Live2D 模型的派生文档表；键是剧情里 `l2dshow` 的参数（如 `l2d_10010100012`）。
  const live2d = {}
  if (input.live2d !== undefined && input.live2d !== null) {
    const models = record(input.live2d, 'live2d')
    for (const [id, value] of Object.entries(models)) {
      if (!/^l2d_[0-9]+$/u.test(id)) throw new Error('live2d 模型 id 不合法: ' + id)
      live2d[id] = safeRelativePath(value, `live2d.${id}`).join('/')
    }
  }
  const roster = parseRoster(input.roster)
  return {
    schema: SCHEMA, game: GAME, generation, source, source_mode: input.source_mode,
    characters, stories, roster, ui, live2d,
  }
}

/**
 * 解析角色鉴赏目录；旧代际没有该字段时返回空数组。
 * @param {unknown} value - 目录里的 `roster`。
 * @returns {object[]} 白名单角色记录。
 */
function parseRoster(value) {
  if (value === undefined || value === null) return []
  const seen = new Set()
  return list(value, 'roster').map((raw, index) => {
    const item = record(raw, `roster[${index}]`)
    const id = text(item.id, `roster[${index}].id`)
    if (seen.has(id)) throw new Error('重复角色目录: ' + id)
    seen.add(id)
    const artId = text(item.art_id, `roster[${index}].art_id`, { allowEmpty: true })
    if (artId && !/^[0-9]{9}$/u.test(artId)) throw new Error(`roster[${index}].art_id 必须是九位立绘 id`)
    const skins = item.skins === undefined
      ? []
      : list(item.skins, `roster[${index}].skins`).map((entry, skinIndex) =>
        parseRosterSkin(entry, `roster[${index}].skins[${skinIndex}]`))
    const live2d = item.live2d === undefined
      ? []
      : list(item.live2d, `roster[${index}].live2d`).map((entry, modelIndex) => {
        const model = record(entry, `roster[${index}].live2d[${modelIndex}]`)
        const modelId = text(model.id, `roster[${index}].live2d[${modelIndex}].id`)
        if (!/^l2d_[0-9]+$/u.test(modelId)) throw new Error('live2d 模型 id 不合法: ' + modelId)
        return {
          id: modelId,
          path: safeRelativePath(model.path, `roster[${index}].live2d[${modelIndex}].path`).join('/'),
        }
      })
    const voiceGroups = item.voiceGroups === undefined
      ? []
      : list(item.voiceGroups, `roster[${index}].voiceGroups`).map((entry, groupIndex) => {
        const group = text(entry, `roster[${index}].voiceGroups[${groupIndex}]`)
        if (!/^(?:hmn|hmr|outv)_[0-9]+$/u.test(group)) {
          throw new Error(`roster[${index}].voiceGroups[${groupIndex}] 不是官方语音组`)
        }
        return group
      })
    // 官方目录里已有、本机尚未导出的 Live2D 模型；下载入口按这些 id 分组。
    const live2dGroups = item.live2dGroups === undefined
      ? []
      : list(item.live2dGroups, `roster[${index}].live2dGroups`).map((entry, modelIndex) => {
        const modelId = text(entry, `roster[${index}].live2dGroups[${modelIndex}]`)
        if (!/^l2d_[0-9]+$/u.test(modelId)) throw new Error('live2dGroups 模型 id 不合法: ' + modelId)
        return modelId
      })
    return {
      id,
      name: text(item.name, `roster[${index}].name`),
      art_id: artId,
      skins,
      live2d,
      live2dGroups: [...new Set(live2dGroups)],
      voice: parseRosterVoice(item.voice, `roster[${index}].voice`),
      voiceGroups: [...new Set(voiceGroups)],
    }
  })
}

/**
 * 解析一套衣装；变体只允许 G（常态）与 X（酒馆）。
 * @param {unknown} raw - 目录里的衣装记录。
 * @param {string} label - 字段前缀。
 * @returns {object} 白名单衣装。
 */
function parseRosterSkin(raw, label) {
  const item = record(raw, label)
  if (item.skin_id !== undefined && item.skin_id !== null && !Number.isSafeInteger(item.skin_id)) {
    throw new Error(`${label}.skin_id 必须是整数或 null`)
  }
  const artId = text(item.art_id, `${label}.art_id`)
  if (!/^[0-9]{9}$/u.test(artId)) throw new Error(`${label}.art_id 必须是九位立绘 id`)
  const variants = {}
  if (item.variants !== undefined && item.variants !== null) {
    const source = record(item.variants, `${label}.variants`)
    for (const key of Object.keys(source)) {
      if (key !== 'G' && key !== 'X') throw new Error(`${label}.variants 只允许 G 与 X`)
    }
    for (const key of ['G', 'X']) {
      if (source[key] === undefined) continue
      variants[key] = parseRosterVariant(source[key], `${label}.variants.${key}`)
    }
  }
  return {
    skin_id: item.skin_id ?? null,
    art_id: artId,
    label: text(item.label, `${label}.label`, { allowEmpty: true }),
    order: item.order === undefined ? 1 : positiveInteger(item.order, `${label}.order`),
    variants,
  }
}

/**
 * 解析一个立绘变体；图片、场景与图标都可以缺，界面按可用项回退。
 * @param {unknown} raw - 变体记录。
 * @param {string} label - 字段前缀。
 * @returns {{art_id: string, key: string, image: string|null, scene: string|null, icon: string|null}} 白名单变体。
 */
function parseRosterVariant(raw, label) {
  const item = record(raw, label)
  return {
    art_id: text(item.art_id, `${label}.art_id`),
    key: text(item.key, `${label}.key`),
    image: optionalRelativePath(item.image, `${label}.image`),
    scene: optionalRelativePath(item.scene, `${label}.scene`),
    icon: optionalRelativePath(item.icon, `${label}.icon`),
  }
}

/**
 * 解析角色语音索引；没有语音时返回 null。
 * @param {unknown} value - `voice` 字段。
 * @param {string} label - 字段名。
 * @returns {{path: string, count: number}|null} 白名单语音索引。
 */
function parseRosterVoice(value, label) {
  if (value === undefined || value === null) return null
  const item = record(value, label)
  const count = item.count
  if (!Number.isSafeInteger(count) || count < 0) throw new Error(`${label}.count 必须是非负整数`)
  return { path: safeRelativePath(item.path, `${label}.path`).join('/'), count }
}

/**
 * 把可选路径字段解析成 POSIX 相对路径；null 与缺省都表示没有。
 * @param {unknown} value - 路径或 null。
 * @param {string} label - 字段名。
 * @returns {string|null} 规范化路径。
 */
function optionalRelativePath(value, label) {
  if (value === undefined || value === null) return null
  return safeRelativePath(value, label).join('/')
}

/**
 * 校验正安全整数。
 * @param {unknown} value - 待校验值。
 * @param {string} label - 字段名。
 * @returns {number} 原值。
 */
function positiveInteger(value, label) {
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${label} 必须是正整数`)
  return value
}

/** @param {unknown} value - 剧情目录里的章节记录。@returns {{key:string,title:string,series:string,character_id:string,part:number,parts:number,playable:boolean,blockers:string[],missing:string[],warnings:string[],ignored_count:number,program_path:string}} 白名单章节。 */
function storyOf(raw, index, characterIds) {
  const item = record(raw, `stories[${index}]`)
  const key = text(item.key, `stories[${index}].key`)
  const characterId = text(item.character_id, `stories[${index}].character_id`, { allowEmpty: true })
  // 空字符串表示这一章不挂角色；非空值必须能解析到已声明角色，避免界面静默丢头像。
  if (characterId !== '' && !characterIds.has(characterId)) throw new Error(`stories[${index}].character_id 未声明: ${characterId}`)
  const ignoredCount = item.ignored_count
  if (!Number.isSafeInteger(ignoredCount) || ignoredCount < 0) throw new Error(`stories[${index}].ignored_count 必须是非负整数`)
  const part = optionalCount(item.part, `stories[${index}].part`)
  const parts = optionalCount(item.parts, `stories[${index}].parts`)
  if (part > parts) throw new Error(`stories[${index}].part 不能大于 parts`)
  return {
    key,
    title: text(item.title, `stories[${index}].title`),
    series: text(item.series, `stories[${index}].series`),
    character_id: characterId,
    part,
    parts,
    playable: flag(item.playable, `stories[${index}].playable`),
    blockers: texts(item.blockers, `stories[${index}].blockers`),
    missing: texts(item.missing, `stories[${index}].missing`),
    warnings: texts(item.warnings, `stories[${index}].warnings`),
    ignored_count: ignoredCount,
    program_path: safeRelativePath(item.program_path, `stories[${index}].program_path`).join('/'),
  }
}

/**
 * 校验命令参数列表；命令流里的每个参数都是脚本原样文本。
 * @param {unknown} value - 原始参数。
 * @param {string} label - 字段名。
 * @returns {string[]} 字符串参数。
 */
function commandArgs(value, label) {
  return list(value, label).map((item, index) => {
    if (typeof item !== 'string') throw new Error(`${label}[${index}] 必须是字符串`)
    if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(item)) {
      throw new Error(`${label}[${index}] 不能含控制字符`)
    }
    return item
  })
}

/** @param {unknown} value - 非负整数。@param {string} label - 字段名。@returns {number} 原值。 */
function counter(value, label) {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(label + ' 必须是非负整数')
  return value
}

/** @param {unknown} value - 代际内相对路径。@param {string} label - 字段名。@returns {string} 规范化的 POSIX 路径。 */
function assetPath(value, label) {
  return safeRelativePath(value, label).join('/')
}

/**
 * 校验一条剧情命令。
 *
 * 命令流保留脚本原顺序与原始参数，播放层据此实现等待、异步演出、回看与
 * 未实现命令计数。校验只确认形状与路径安全，不在这里判断命令是否被播放层
 * 支持——那属于播放层运行时统计。
 *
 * @param {unknown} raw - 原始命令。
 * @param {number} index - 命令下标。
 * @returns {object} 白名单命令。
 */
function parseCommand(raw, index) {
  const label = `commands[${index}]`
  const item = record(raw, label)
  const command = {
    op: text(item.op, label + '.op'),
    args: commandArgs(item.args, label + '.args'),
    source: counter(item.source, label + '.source'),
  }
  if (item.async !== undefined) command.async = flag(item.async, label + '.async')
  if (item.skipMode !== undefined) {
    if (item.skipMode !== 'STOP' && item.skipMode !== 'CONT') throw new Error(label + '.skipMode 必须是 STOP 或 CONT')
    command.skipMode = item.skipMode
  }
  if (item.delay !== undefined) command.delay = finite(item.delay, label + '.delay')
  if (command.delay !== undefined && command.delay < 0) throw new Error(label + '.delay 不能为负')
  if (item.dialogue !== undefined) command.dialogue = counter(item.dialogue, label + '.dialogue')
  if (item.label !== undefined) command.label = flag(item.label, label + '.label')
  if (item.hidden !== undefined) command.hidden = flag(item.hidden, label + '.hidden')
  if (item.text !== undefined) command.text = text(item.text, label + '.text', { allowEmpty: true, multiline: true })
  if (item.speaker !== undefined) command.speaker = text(item.speaker, label + '.speaker', { allowEmpty: true })
  if (item.target !== undefined) command.target = text(item.target, label + '.target')
  for (const [field, name] of [['actor', 'actor'], ['voice', 'voice'], ['resource', 'resource'],
    ['resource_key', 'resource_key']]) {
    if (field === 'actor' || field === 'resource_key') {
      if (item[field] !== undefined) command[field] = text(item[field], `${label}.${name}`)
    } else if (item[field] !== undefined) {
      command[field] = assetPath(item[field], `${label}.${name}`)
    }
  }
  if (item.audio !== undefined) command.audio = assetPath(item.audio, label + '.audio')
  // 演出特效的派生文档路径；``prefabloadui``/``prefabshowall`` 靠它落盘地址。
  if (item.effect !== undefined) command.effect = assetPath(item.effect, label + '.effect')
  return command
}

/**
 * 校验角色槽位表；槽位是脚本里的 `chara_N`，文件路径必须落在代际内。
 * @param {unknown} value - 原始角色表。
 * @returns {object} 槽位到角色规格的映射。
 */
function parseActors(value) {
  const input = record(value, 'actors')
  const actors = {}
  for (const [slot, raw] of Object.entries(input)) {
    text(slot, 'actors 的槽位名')
    const label = `actors.${slot}`
    const item = record(raw, label)
    const actor = { id: text(item.id, label + '.id', { allowEmpty: true }), name: text(item.name, label + '.name', { allowEmpty: true }) }
    if (item.resource_key !== undefined) actor.resource_key = text(item.resource_key, label + '.resource_key')
    if (item.file !== undefined) actor.file = assetPath(item.file, label + '.file')
    if (item.scene !== undefined) actor.scene = assetPath(item.scene, label + '.scene')
    if (item.spine !== undefined) actor.spine = parseActorSpine(item.spine, label + '.spine')
    if (!actor.id && !actor.name && !actor.file && !actor.spine) throw new Error(label + ' 没有任何可用字段')
    actors[slot] = actor
  }
  return actors
}

/** @param {unknown} value - Spine 骨架资源描述。@param {string} label - 字段前缀。@returns {object} 白名单 Spine 资源。 */
function parseActorSpine(value, label) {
  const item = record(value, label)
  const images = list(item.images, label + '.images').map((path, index) => assetPath(path, `${label}.images[${index}]`))
  if (images.length === 0) throw new Error(label + '.images 至少需要一张贴图')
  const spine = {
    skel: assetPath(item.skel, label + '.skel'),
    atlas: assetPath(item.atlas, label + '.atlas'),
    images,
  }
  for (const field of ['animation', 'skin']) {
    if (item[field] !== undefined) spine[field] = text(item[field], `${label}.${field}`)
  }
  for (const field of ['width', 'height', 'scale']) {
    if (item[field] !== undefined) spine[field] = positive(item[field], `${label}.${field}`)
  }
  return spine
}

/** @param {unknown} value - 事件里的数值。@param {string} label - 字段名。@returns {number} 有限数值。 */
function finite(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(label + ' 必须是有限数值')
  return value
}

/** @param {unknown} value - 尺寸类数值。@param {string} label - 字段名。@returns {number} 大于 0 的有限数值。 */
function positive(value, label) {
  const number = finite(value, label)
  if (number <= 0) throw new Error(label + ' 必须大于 0')
  return number
}

/** @param {unknown} value - 事件里的槽位名。@param {string} label - 字段名。@returns {string} 非空槽位。 */
function slotName(value, label) {
  return text(value, label)
}

/**
 * 校验一条事件；数组下标即格式，长度、类型与范围都按事件类型检查。
 * @param {unknown} raw - 原始事件。
 * @param {number} index - 事件下标。
 * @returns {unknown[]} 规范化事件。
 */
function parseEvent(raw, index) {
  const label = `events[${index}]`
  const event = list(raw, label)
  const type = text(event[0], label + '[0]')
  const expect = (length) => {
    if (event.length !== length) throw new Error(`${label} 必须是 ${length} 项`)
  }
  if (type === 'b') {
    expect(3)
    return ['b', text(event[1], label + '[1]', { allowEmpty: true }), text(event[2], label + '[2]')]
  }
  if (type === '+') {
    expect(6)
    const hidden = event[5]
    if (hidden !== 0 && hidden !== 1) throw new Error(label + '[5] 必须是 0 或 1')
    return [
      '+',
      slotName(event[1], label + '[1]'),
      text(event[2], label + '[2]', { allowEmpty: true }),
      text(event[3], label + '[3]', { allowEmpty: true }),
      text(event[4], label + '[4]', { allowEmpty: true }),
      hidden,
    ]
  }
  if (type === 'sh' || type === 'h') {
    expect(2)
    return [type, slotName(event[1], label + '[1]')]
  }
  if (type === 'x' || type === 'y') {
    expect(3)
    return [type, slotName(event[1], label + '[1]'), finite(event[2], label + '[2]')]
  }
  if (type === 's') {
    expect(3)
    const scale = finite(event[2], label + '[2]')
    if (scale <= 0) throw new Error(label + '[2] 缩放必须大于 0')
    return [type, slotName(event[1], label + '[1]'), scale]
  }
  if (type === 'f') {
    expect(3)
    return [type, slotName(event[1], label + '[1]'), text(event[2], label + '[2]')]
  }
  if (type === 'e') {
    expect(4)
    const mode = event[3]
    if (mode !== 'CONT' && mode !== 'STOP') throw new Error(label + '[3] 必须是 CONT 或 STOP')
    return [type, slotName(event[1], label + '[1]'), text(event[2], label + '[2]', { allowEmpty: true }), mode]
  }
  if (type === 'm') {
    if (event.length !== 3 && event.length !== 4) throw new Error(label + ' 必须是 3 或 4 项')
    const speaker = text(event[1], label + '[1]', { allowEmpty: true })
    const body = text(event[2], label + '[2]', { allowEmpty: true, multiline: true })
    if (!speaker && !body.trim()) throw new Error(label + ' 的说话人与文本不能同时为空')
    const row = ['m', speaker, body]
    if (event.length === 4) row.push(slotName(event[3], label + '[3]'))
    return row
  }
  if (type === 'n') {
    if (event.length !== 2 && event.length !== 3) throw new Error(label + ' 必须是 2 或 3 项')
    const row = ['n', text(event[1], label + '[1]', { multiline: true })]
    if (event.length === 3) {
      if (event[2] !== 'c') throw new Error(label + '[2] 只能是 c')
      row.push('c')
    }
    return row
  }
  if (type === 'clr') {
    expect(1)
    return ['clr']
  }
  if (type === 'se') {
    // 音效事件只带代际内相对路径；路径段校验与背景/立绘同一套规则。
    expect(2)
    return ['se', safeRelativePath(event[1], label + '[1]').join('/')]
  }
  throw new Error(`${label}[0] 不受支持: ${type}`)
}

/**
 * 校验程序文档；身份、故事键、画布或任一事件/命令不合法都整章拒绝。
 *
 * 程序有两种形态：`version: 2` 的命令流（当前播放器使用）与缺省的事件流
 * （旧派生数据，保留读取以免旧代际直接崩掉）。命令流允许不带 `events`。
 *
 * @param {unknown} doc - 程序 JSON。
 * @param {{generation: string, source: object, storyKey: string}} expected - 目录坐标与章节键。
 * @returns {{version: number, schema: number, game: string, generation: string, source: object, story_key: string, canvas: {width: number, height: number}, dot_stage: boolean, commands: object[], actors: object, dialogue: number, events: unknown[][], ignored: object[], missing: string[], warnings: string[]}} 白名单程序。
 */
export function parseProgram(doc, expected) {
  const input = record(doc, '剧情程序')
  const identity = record(expected, '程序期望身份')
  const generation = segment(identity.generation, 'expected.generation')
  const source = sourceOf(identity.source, 'expected.source')
  const storyKey = text(identity.storyKey, 'expected.storyKey')

  if (input.schema !== SCHEMA) throw new Error('剧情程序 schema 不兼容: ' + input.schema)
  if (input.game !== GAME) throw new Error('剧情程序游戏身份不匹配: ' + input.game)
  checkDerivedIdentity(input, '剧情程序', source)
  if (input.story_key !== storyKey) throw new Error('剧情程序 story_key 与所选章节不一致')

  const canvas = record(input.canvas, 'canvas')
  if (canvas.width !== CANVAS.width || canvas.height !== CANVAS.height) {
    throw new Error(`剧情程序画布必须是 ${CANVAS.width}x${CANVAS.height}`)
  }
  const version = input.version === undefined ? 1 : input.version
  if (version !== 1 && version !== 2) throw new Error('剧情程序 version 不受支持: ' + version)
  const ignored = list(input.ignored, 'ignored').map((raw, index) => {
    const item = record(raw, `ignored[${index}]`)
    if (!Number.isSafeInteger(item.count) || item.count <= 0) throw new Error(`ignored[${index}].count 必须是正整数`)
    return { command: text(item.command, `ignored[${index}].command`), count: item.count }
  })
  const events = input.events === undefined ? [] : list(input.events, 'events').map(parseEvent)
  const commands = version === 2 ? list(input.commands, 'commands').map(parseCommand) : []
  const actors = version === 2 ? parseActors(input.actors ?? {}) : {}
  const dialogue = version === 2
    ? counter(input.dialogue, 'dialogue')
    : events.filter((event) => event[0] === 'm' || event[0] === 'n').length
  return {
    version,
    schema: SCHEMA,
    game: GAME,
    generation,
    source,
    story_key: storyKey,
    canvas: { width: CANVAS.width, height: CANVAS.height },
    dot_stage: flag(input.dot_stage, 'dot_stage'),
    commands,
    actors,
    dialogue,
    events,
    ignored,
    missing: texts(input.missing, 'missing'),
    warnings: texts(input.warnings, 'warnings'),
  }
}

/**
 * 校验分层立绘场景文档。
 *
 * 场景由派生阶段生成，只描述播放层需要的坐标：每层带代际相对图片路径、预制体
 * 根单位下的绘制矩形与初始显隐。身份字段与剧情程序同一套口径，代际或来源对不上
 * 就整份拒绝，不让错配的图混进舞台。
 *
 * @param {unknown} doc - 场景 JSON。
 * @param {{generation: string, source: object}} expected - 代际坐标与来源摘要。
 * @returns {{width: number, height: number, layers: object[]}} 白名单场景。
 */
export function parsePortraitScene(doc, expected) {
  const input = record(doc, '立绘场景')
  const identity = record(expected, '立绘场景期望身份')
  segment(identity.generation, 'expected.generation')
  const source = sourceOf(identity.source, 'expected.source')

  if (input.schema !== SCHEMA) throw new Error('立绘场景 schema 不兼容: ' + input.schema)
  if (input.game !== GAME) throw new Error('立绘场景游戏身份不匹配: ' + input.game)
  checkDerivedIdentity(input, '立绘场景', source)
  if (input.format !== 'dotabyss-portrait') throw new Error('立绘场景 format 不受支持: ' + input.format)
  if (input.version !== 1) throw new Error('立绘场景 version 不受支持: ' + input.version)

  const width = positive(input.width, '立绘场景 width')
  const height = positive(input.height, '立绘场景 height')
  const layers = list(input.layers, '立绘场景 layers').map((raw, index) => {
    const label = `立绘场景 layers[${index}]`
    const item = record(raw, label)
    if (!Number.isSafeInteger(item.order) || item.order < 0) throw new Error(label + '.order 必须是非负整数')
    return {
      order: item.order,
      name: text(item.name, label + '.name'),
      file: safeRelativePath(item.file, label + '.file').join('/'),
      x: finite(item.x, label + '.x'),
      y: finite(item.y, label + '.y'),
      width: positive(item.width, label + '.width'),
      height: positive(item.height, label + '.height'),
      active: flag(item.active, label + '.active'),
    }
  })
  if (layers.length === 0) throw new Error('立绘场景至少要有一层')
  if (!layers.some((layer) => layer.name === 'Body' || layer.name.endsWith('/Body'))) {
    throw new Error('立绘场景缺少 Body 图层')
  }
  return { width, height, layers }
}

/**
 * 校验 Live2D 模型文档。
 *
 * 文档由派生阶段生成：moc3、贴图与演出数据在代际内的真实路径。路径相对代际根
 * 解析（贴图与 moc3 落在 `assets/`，演出文档也在 `assets/`），所以播放层只需
 * 一条代际地址根。
 *
 * @param {unknown} doc - 模型 JSON。
 * @param {{generation: string, source: object}} expected - 代际坐标与来源摘要。
 * @returns {{model: string, moc: string, textures: string[], performance: string, materials: string|null, grabMask: string|null}} 白名单文档。
 */
export function parseLive2d(doc, expected) {
  const input = record(doc, '动态 CG')
  const identity = record(expected, '动态 CG 期望身份')
  segment(identity.generation, 'expected.generation')
  const source = sourceOf(identity.source, 'expected.source')

  if (input.schema !== SCHEMA) throw new Error('动态 CG schema 不兼容: ' + input.schema)
  if (input.game !== GAME) throw new Error('动态 CG 游戏身份不匹配: ' + input.game)
  checkDerivedIdentity(input, '动态 CG', source)
  if (input.format !== 'dotabyss-live2d') throw new Error('动态 CG format 不受支持: ' + input.format)
  if (input.version !== 1) throw new Error('动态 CG version 不受支持: ' + input.version)

  const model = text(input.model, '动态 CG model')
  if (!/^l2d_[0-9]+$/u.test(model)) throw new Error('动态 CG model 不合法: ' + model)
  const textures = list(input.textures, '动态 CG textures').map((value, index) =>
    safeRelativePath(value, `动态 CG textures[${index}]`).join('/'),
  )
  if (textures.length === 0) throw new Error('动态 CG 缺少贴图')
  return {
    model,
    moc: safeRelativePath(input.moc, '动态 CG moc').join('/'),
    textures,
    performance: safeRelativePath(input.performance, '动态 CG performance').join('/'),
    materials: input.materials ? safeRelativePath(input.materials, '动态 CG materials').join('/') : null,
    grabMask: input.grabMask ? safeRelativePath(input.grabMask, '动态 CG grabMask').join('/') : null,
  }
}

/**
 * 校验一个角色的语音文档。
 *
 * 文档由派生阶段生成：分组定序，每条 cue 带中文标签与代际内音频路径。界面只按
 * 文档顺序渲染，不再猜 cue 名含义。
 *
 * @param {unknown} doc - 语音 JSON。
 * @param {{generation: string, source: object}} expected - 代际坐标与来源摘要。
 * @returns {{character_id: string, name: string, art_id: string, groups: object[], cues: object[]}} 白名单语音文档。
 */
export function parseCharacterVoice(doc, expected) {
  const input = record(doc, '角色语音')
  const identity = record(expected, '角色语音期望身份')
  segment(identity.generation, 'expected.generation')
  const source = sourceOf(identity.source, 'expected.source')

  if (input.schema !== SCHEMA) throw new Error('角色语音 schema 不兼容: ' + input.schema)
  if (input.game !== GAME) throw new Error('角色语音游戏身份不匹配: ' + input.game)
  checkDerivedIdentity(input, '角色语音', source)
  if (input.format !== 'dotabyss-character-voice') throw new Error('角色语音 format 不受支持: ' + input.format)
  if (input.version !== 1) throw new Error('角色语音 version 不受支持: ' + input.version)

  const artId = text(input.art_id, '角色语音 art_id', { allowEmpty: true })
  if (artId && !/^[0-9]{9}$/u.test(artId)) throw new Error('角色语音 art_id 必须是九位立绘 id')
  const groupIds = new Set()
  const groups = list(input.groups, '角色语音 groups').map((raw, index) => {
    const label = `角色语音 groups[${index}]`
    const item = record(raw, label)
    const id = text(item.id, label + '.id')
    if (groupIds.has(id)) throw new Error('角色语音分组重复: ' + id)
    groupIds.add(id)
    return { id, label: text(item.label, label + '.label') }
  })
  if (groups.length === 0) throw new Error('角色语音缺少分组')
  const cues = list(input.cues, '角色语音 cues').map((raw, index) => {
    const label = `角色语音 cues[${index}]`
    const item = record(raw, label)
    const group = text(item.group, label + '.group')
    if (!groupIds.has(group)) throw new Error(`${label}.group 未在 groups 里声明: ${group}`)
    return {
      code: text(item.code, label + '.code'),
      label: text(item.label, label + '.label'),
      group,
      group_label: text(item.group_label, label + '.group_label'),
      path: safeRelativePath(item.path, label + '.path').join('/'),
    }
  })
  return {
    character_id: text(input.character_id, '角色语音 character_id'),
    name: text(input.name, '角色语音 name'),
    art_id: artId,
    groups,
    cues,
  }
}

/**
 * 校验 Live2D 演出数据。
 *
 * 通道只有三种编码：常量、密采样与三次曲线。数值在采样时直接写进 Cubism 参数，
 * 这里逐项检查有限值，避免 NaN 把模型画成一团。
 *
 * @param {unknown} doc - `performance.json`。
 * @returns {{defaults: object, animations: object}} 白名单演出数据。
 */
export function parsePerformance(doc) {
  const input = record(doc, 'Live2D 演出')
  if (input.schema !== 1) throw new Error('Live2D 演出 schema 不兼容: ' + input.schema)
  if (input.format !== 'dotabyss-live2d-performance') throw new Error('Live2D 演出 format 不受支持: ' + input.format)
  if (input.version !== 1) throw new Error('Live2D 演出 version 不受支持: ' + input.version)

  const defaults = {}
  for (const [id, raw] of Object.entries(record(input.defaults, 'Live2D 演出 defaults'))) {
    const label = `Live2D 演出 defaults.${id}`
    const item = record(raw, label)
    defaults[text(id, label + '.id')] = {
      target: targetOf(item.target, label + '.target'),
      value: finite(item.value, label + '.value'),
    }
  }
  const animations = {}
  for (const [name, raw] of Object.entries(record(input.animations, 'Live2D 演出 animations'))) {
    const label = `Live2D 演出 animations.${name}`
    const item = record(raw, label)
    animations[text(name, label + '.name')] = {
      duration: positive(item.duration, label + '.duration'),
      loop: flag(item.loop, label + '.loop'),
      channels: list(item.channels, label + '.channels').map((channel, index) =>
        parseChannel(channel, `${label}.channels[${index}]`),
      ),
    }
  }
  if (Object.keys(animations).length === 0) throw new Error('Live2D 演出没有任何动画')
  return { defaults, animations, controller: input.controller === undefined ? null : parseController(input.controller) }
}

/**
 * 校验控制器状态机描述。
 *
 * 状态机决定片段怎么播、什么时候切段；缺这段数据时播放层退回「按名字直接播
 * 片段」的旧行为，所以它是可选的，但一旦出现就必须完整。
 *
 * @param {unknown} raw - `performance.json` 的 `controller`。
 * @returns {{states: object, actions: object, initial: string[], transitions: object, anyTransitions: object}} 白名单控制器。
 */
function parseController(raw) {
  const input = record(raw, 'Live2D 演出 controller')
  const states = {}
  const rawStates = record(input.states, 'Live2D 演出 controller.states')
  for (const [key, value] of Object.entries(rawStates)) {
    const label = `Live2D 演出 controller.states.${key}`
    const item = record(value, label)
    const state = {
      name: text(item.name, label + '.name'),
      layer: text(item.layer, label + '.layer'),
      order: nonNegativeInteger(item.order, label + '.order'),
      clip: item.clip === null ? null : text(item.clip, label + '.clip'),
      weight: finite(item.weight, label + '.weight'),
      additive: flag(item.additive, label + '.additive'),
      speed: finite(item.speed, label + '.speed'),
      loop: flag(item.loop, label + '.loop'),
    }
    if (item.next !== undefined) {
      const next = record(item.next, label + '.next')
      state.next = {
        state: text(next.state, label + '.next.state'),
        exit: nonNegativeFinite(next.exit, label + '.next.exit'),
        ...parseFade(next, label + '.next'),
      }
    }
    states[text(key, label + '.key')] = state
  }
  if (Object.keys(states).length === 0) throw new Error('Live2D 演出 controller 没有任何状态')

  const actions = {}
  const rawActions = record(input.actions, 'Live2D 演出 controller.actions')
  for (const [trigger, key] of Object.entries(rawActions)) {
    const label = `Live2D 演出 controller.actions.${trigger}`
    const target = text(key, label)
    if (!states[target]) throw new Error(`${label} 指向不存在的状态: ${target}`)
    actions[text(trigger, label + '.name')] = target
  }

  const initial = list(input.initial, 'Live2D 演出 controller.initial').map((key, index) => {
    const target = text(key, `Live2D 演出 controller.initial[${index}]`)
    if (!states[target]) throw new Error(`Live2D 演出 controller.initial[${index}] 指向不存在的状态: ${target}`)
    return target
  })

  const transitions = {}
  const rawTransitions = record(input.transitions, 'Live2D 演出 controller.transitions')
  for (const [pair, value] of Object.entries(rawTransitions)) {
    transitions[text(pair, 'Live2D 演出 controller.transitions 键')] = parseFade(
      value,
      `Live2D 演出 controller.transitions.${pair}`,
    )
  }

  const anyTransitions = {}
  const rawAny = record(input.anyTransitions, 'Live2D 演出 controller.anyTransitions')
  for (const [key, value] of Object.entries(rawAny)) {
    const target = text(key, 'Live2D 演出 controller.anyTransitions 键')
    if (!states[target]) throw new Error(`Live2D 演出 controller.anyTransitions 指向不存在的状态: ${target}`)
    anyTransitions[target] = parseFade(value, `Live2D 演出 controller.anyTransitions.${key}`)
  }
  return { states, actions, initial, transitions, anyTransitions }
}

/**
 * 校验过渡时长与是否固定时长。
 * @param {unknown} raw - 过渡描述。
 * @param {string} label - 字段名。
 * @returns {{duration: number, fixed: boolean}} 过渡时长。
 */
function parseFade(raw, label) {
  const item = record(raw, label)
  return {
    duration: nonNegativeFinite(item.duration, label + '.duration'),
    fixed: flag(item.fixed, label + '.fixed'),
  }
}

/** @param {unknown} value - 待校验值。@param {string} label - 字段名。@returns {number} 非负有限数值。 */
function nonNegativeFinite(value, label) {
  const number = finite(value, label)
  if (number < 0) throw new Error(label + ' 不能为负')
  return number
}

/** @param {unknown} value - 目标类型。 @param {string} label - 字段名。 @returns {string} 通道目标。 */
function targetOf(value, label) {
  const target = text(value, label)
  if (!['Parameter', 'PartOpacity', 'ModelOpacity'].includes(target)) throw new Error(label + ' 不受支持: ' + target)
  return target
}

/** @param {unknown} raw - 一条通道。 @param {string} label - 字段名。 @returns {object} 白名单通道。 */
function parseChannel(raw, label) {
  const item = record(raw, label)
  const channel = { target: targetOf(item.target, label + '.target'), id: text(item.id, label + '.id') }
  const kind = text(item.kind, label + '.kind')
  if (kind === 'constant') return { ...channel, kind, value: finite(item.value, label + '.value') }
  if (kind === 'dense') {
    const values = list(item.values, label + '.values').map((value, index) => finite(value, `${label}.values[${index}]`))
    return {
      ...channel,
      kind,
      rate: positive(item.rate, label + '.rate'),
      begin: item.begin === undefined ? 0 : finite(item.begin, label + '.begin'),
      values,
    }
  }
  if (kind === 'cubic') {
    const keys = list(item.keys, label + '.keys').map((key, index) => {
      const point = list(key, `${label}.keys[${index}]`)
      if (point.length !== 2) throw new Error(`${label}.keys[${index}] 必须是 [时间, 系数]`)
      const time = finite(point[0], `${label}.keys[${index}][0]`)
      const coefficients = list(point[1], `${label}.keys[${index}][1]`)
      if (coefficients.length !== 4) throw new Error(`${label}.keys[${index}] 需要四个系数`)
      return [time, coefficients.map((value, at) => finite(value, `${label}.keys[${index}][1][${at}]`))]
    })
    return { ...channel, kind, keys }
  }
  throw new Error(label + '.kind 不受支持: ' + kind)
}

/**
 * 校验演出特效文档。
 *
 * 文档由派生阶段从 ``Effects/Novel`` 的预制体生成：每层是一棵粒子层的模块参数，
 * 贴图字段是代际内的真实路径。身份字段与剧情程序同一套口径；单层参数读不全时
 * 只丢这一层，整份文档的层全坏才报错。导出器判定「当前没有可发射粒子」时会写
 * ``playable: false`` 与空 ``layers``，这种文档照样接受，舞台按静止特效处理。
 *
 * @param {unknown} doc - 特效 JSON。
 * @param {{generation: string, source: object}} expected - 代际坐标与来源摘要。
 * @returns {{pixelsPerUnit: number, layers: object[]}} 白名单文档。
 */
export function parseEffect(doc, expected) {
  const input = record(doc, '演出特效')
  const identity = record(expected, '演出特效期望身份')
  segment(identity.generation, 'expected.generation')
  const source = sourceOf(identity.source, 'expected.source')

  if (input.schema !== SCHEMA) throw new Error('演出特效 schema 不兼容: ' + input.schema)
  if (input.game !== GAME) throw new Error('演出特效游戏身份不匹配: ' + input.game)
  checkDerivedIdentity(input, '演出特效', source)
  if (input.format !== 'dotabyss-effect') throw new Error('演出特效 format 不受支持: ' + input.format)
  if (input.version !== 1) throw new Error('演出特效 version 不受支持: ' + input.version)

  const pixelsPerUnit = positive(input.pixelsPerUnit, '演出特效 pixelsPerUnit')
  const layers = []
  for (const [index, raw] of list(input.layers, '演出特效 layers').entries()) {
    const label = `演出特效 layers[${index}]`
    try {
      const layer = record(raw, label)
      const tintRecord = layer.tint === undefined ? undefined : record(layer.tint, label + '.tint')
      const tint = tintRecord === undefined ? undefined : {
        main: finiteList(tintRecord.main ?? [1, 1, 1, 1], 4, label + '.tint.main'),
        emission: finiteList(tintRecord.emission ?? [0, 0, 0, 1], 4, label + '.tint.emission'),
      }
      layers.push({
        name: layer.name === undefined
          ? ''
          : text(layer.name, label + '.name', { allowEmpty: true }),
        file: safeRelativePath(layer.file, label + '.file').join('/'),
        position: finiteList(layer.position, 3, label + '.position'),
        scale: finiteList(layer.scale, 3, label + '.scale'),
        // 自身局部缩放与 Unity 的 scalingMode；两者都缺时按累积缩放画（旧文档）。
        localScale: layer.localScale === undefined
          ? finiteList(layer.scale, 3, label + '.scale')
          : finiteList(layer.localScale, 3, label + '.localScale'),
        scalingMode: integer(layer.scalingMode ?? 0, label + '.scalingMode'),
        lengthInSec: positive(layer.lengthInSec, label + '.lengthInSec'),
        looping: flag(layer.looping, label + '.looping'),
        startDelay: record(layer.startDelay ?? {}, label + '.startDelay'),
        blend: layer.blend === 'additive' ? 'additive' : 'alpha',
        renderMode: integer(layer.renderMode ?? 0, label + '.renderMode'),
        initial: record(layer.initial ?? {}, label + '.initial'),
        emission: record(layer.emission ?? {}, label + '.emission'),
        shape: record(layer.shape ?? {}, label + '.shape'),
        velocity: record(layer.velocity ?? {}, label + '.velocity'),
        size: record(layer.size ?? {}, label + '.size'),
        color: record(layer.color ?? {}, label + '.color'),
        rotation: record(layer.rotation ?? {}, label + '.rotation'),
        ...(tint ? { tint } : {}),
      })
    } catch {
      // 单层参数不全就跳过这一层；剩多少层就画多少层。
    }
  }
  // 导出器把「没有粒子组件 / 粒子全部默认不发射」的预制体写成 playable:false
  // 的空文档；这类引用在舞台上本来就不出画面，载入时不该算错误。没有 playable
  // 标记却一层都没有的文档仍拒绝，避免把损坏的导出当成空特效。
  if (!layers.length) {
    if (input.playable === false) return { pixelsPerUnit, layers }
    throw new Error('演出特效没有可用的粒子层')
  }
  return { pixelsPerUnit, layers }
}

/**
 * 校验原生窗口文档。
 *
 * 文档由派生阶段生成：节点树描述对话框各层的矩形与显隐，字体是 TMP 的 SDF
 * 图集（填充与描边两张遮罩）加字形表。身份字段与剧情程序同一套口径，代际或
 * 来源对不上就整份拒绝，不让错配的窗口混进舞台。
 *
 * @param {unknown} doc - 窗口 JSON。
 * @param {{generation: string, source: object}} expected - 代际坐标与来源摘要。
 * @returns {{frame: {width: number, height: number}, messageHeight: number, rows: object[], fonts: object}} 白名单文档。
 */
export function parseWindow(doc, expected) {
  const input = record(doc, '原生窗口')
  const identity = record(expected, '原生窗口期望身份')
  segment(identity.generation, 'expected.generation')
  const source = sourceOf(identity.source, 'expected.source')

  if (input.schema !== SCHEMA) throw new Error('原生窗口 schema 不兼容: ' + input.schema)
  if (input.game !== GAME) throw new Error('原生窗口游戏身份不匹配: ' + input.game)
  checkDerivedIdentity(input, '原生窗口', source)
  if (input.format !== 'dotabyss-window') throw new Error('原生窗口 format 不受支持: ' + input.format)
  if (input.version !== 1) throw new Error('原生窗口 version 不受支持: ' + input.version)

  const frame = record(input.frame, '原生窗口 frame')
  const width = positive(frame.width, '原生窗口 frame.width')
  const height = positive(frame.height, '原生窗口 frame.height')
  const messageHeight = positive(input.messageHeight, '原生窗口 messageHeight')
  const rawViews = record(input.views, '原生窗口 views')
  const viewRows = {}
  for (const name of WINDOW_VIEW_NAMES) {
    if (rawViews[name] === undefined) continue
    const rows = list(rawViews[name], `原生窗口 views.${name}`).map(parseWindowRow)
    if (rows.length) viewRows[name] = rows
  }
  const rows = viewRows.message
  if (!rows?.length) throw new Error('原生窗口缺少对话框节点')

  const fontDocs = record(input.fonts, '原生窗口 fonts')
  const fonts = {}
  for (const [name, raw] of Object.entries(fontDocs)) {
    const label = `原生窗口 fonts[${name}]`
    const font = record(raw, label)
    fonts[text(name, label + '.name')] = {
      size: positive(font.size, label + '.size'),
      ascent: finite(font.ascent, label + '.ascent'),
      descent: finite(font.descent, label + '.descent'),
      lineHeight: finite(font.lineHeight, label + '.lineHeight'),
      padding: nonNegativeInteger(font.padding, label + '.padding'),
      width: positive(font.width, label + '.width'),
      height: positive(font.height, label + '.height'),
      fill: safeRelativePath(font.fill, label + '.fill').join('/'),
      outline: safeRelativePath(font.outline, label + '.outline').join('/'),
      glyphs: parseGlyphs(font.glyphs, label + '.glyphs'),
    }
  }
  if (Object.keys(fonts).length === 0) throw new Error('原生窗口没有字体')
  return {
    frame: { width, height },
    messageHeight,
    rows,
    views: viewRows,
    fonts,
    title: parseWindowTitle(input.title),
    background: parseWindowBackground(input.background),
    click: parseWindowClick(input.click),
    missing: input.missing === undefined
      ? []
      : list(input.missing, '原生窗口 missing').map((value, index) => text(value, `原生窗口 missing[${index}]`)),
  }
}

/** 播放层会建的界面视图；其余名字不进白名单。 */
export const WINDOW_VIEW_NAMES = [
  'menu',
  'message',
  'Popup_NovelLog',
  'Popup_NovelOption',
  'Popup_NovelSkip',
  'CharaBalloon',
  'UserBalloon',
  'NarrationBalloon',
  'options',
]

/**
 * 解析章节标题框；缺字段时返回 null，播放层退回系统字体。
 * @param {unknown} value - 标题字段。
 * @returns {{size: number[], text: object}|null} 白名单标题。
 */
function parseWindowTitle(value) {
  if (value === undefined || value === null) return null
  const title = record(value, '原生窗口 title')
  const size = finiteList(title.size, 2, '原生窗口 title.size')
  if (size.some((item) => item <= 0)) throw new Error('原生窗口 title.size 必须大于 0')
  return { size, text: parseWindowText(title.text, '原生窗口 title.text') }
}

/**
 * 解析背景画布尺寸；缺字段时用参考实现的实测值。
 * @param {unknown} value - 背景字段。
 * @returns {{size: number[]}} 白名单背景。
 */
function parseWindowBackground(value) {
  if (value === undefined || value === null) return { size: [2744, 2744] }
  const background = record(value, '原生窗口 background')
  const size = finiteList(background.size, 2, '原生窗口 background.size')
  if (size.some((item) => item <= 0)) throw new Error('原生窗口 background.size 必须大于 0')
  return { size }
}

/**
 * 解析点击特效；字段缺失或整段不成立时返回 null。
 *
 * 特效是装饰，坏一层就丢一层：只保留参数齐全的粒子层，全丢光就当这一代
 * 没有点击特效，绝不让窗口整份作废。
 *
 * @param {unknown} value - ``click`` 字段。
 * @returns {{duration: number, pixelsPerUnit: number, layers: object[]}|null} 白名单特效。
 */
function parseWindowClick(value) {
  if (value === undefined || value === null) return null
  try {
    const click = record(value, '原生窗口 click')
    const duration = positive(click.duration, '原生窗口 click.duration')
    const pixelsPerUnit = positive(click.pixelsPerUnit, '原生窗口 click.pixelsPerUnit')
    const layers = []
    for (const [index, raw] of list(click.layers, '原生窗口 click.layers').entries()) {
      const label = `原生窗口 click.layers[${index}]`
      try {
        const layer = record(raw, label)
        layers.push({
          name: layer.name === undefined
            ? ''
            : text(layer.name, label + '.name', { allowEmpty: true }),
          file: safeRelativePath(layer.file, label + '.file').join('/'),
          delay: nonNegative(layer.delay, label + '.delay'),
          lifetime: positive(layer.lifetime, label + '.lifetime'),
          size: positive(layer.size, label + '.size'),
          scale: finite(layer.scale, label + '.scale'),
          rotation: finite(layer.rotation, label + '.rotation'),
          count: Math.min(50, Math.max(1, integer(layer.count, label + '.count'))),
          sizeCurve: record(layer.sizeCurve ?? {}, label + '.sizeCurve'),
          color: record(layer.color, label + '.color'),
          fade: record(layer.fade, label + '.fade'),
          shape: layer.shape === undefined
            ? { m_Scale: { x: 0, y: 0, z: 0 } }
            : record(layer.shape, label + '.shape'),
        })
      } catch {
        // 单层参数不全就跳过这一层。
      }
    }
    if (!layers.length) return null
    return { duration, pixelsPerUnit, layers }
  } catch {
    return null
  }
}

/**
 * 解析一段 TMP 文字样式；节点与标题共用同一套字段。
 * @param {unknown} value - 文字样式。
 * @param {string} label - 字段名。
 * @returns {object} 白名单文字样式。
 */
function parseWindowText(value, label) {
  const style = record(value, label)
  const result = {
    value: style.value === undefined ? '' : text(style.value, label + '.value', { allowEmpty: true, multiline: true }),
    font: style.font === null ? null : text(style.font, label + '.font'),
    size: positive(style.size, label + '.size'),
    color: parseColor(style.color, label + '.color'),
    outline: nonNegative(style.outline, label + '.outline'),
    horizontal: integer(style.horizontal, label + '.horizontal'),
    vertical: integer(style.vertical, label + '.vertical'),
    spacing: finite(style.spacing, label + '.spacing'),
  }
  if (style.outlineColor !== undefined) result.outlineColor = parseColor(style.outlineColor, label + '.outlineColor')
  return result
}

/** @param {unknown} raw - 一行节点。@returns {object} 白名单节点。 */
function parseWindowRow(raw) {
  const item = record(raw, '原生窗口节点')
  const label = `原生窗口节点 ${typeof item.path === 'string' ? item.path : '?'}`
  const row = {
    path: text(item.path, label + '.path', { allowEmpty: true }),
    name: text(item.name, label + '.name', { allowEmpty: true }),
    active: flag(item.active, label + '.active'),
    anchor: finiteList(item.anchor, 4, label + '.anchor'),
    pivot: finiteList(item.pivot, 2, label + '.pivot'),
    position: finiteList(item.position, 2, label + '.position'),
    size: finiteList(item.size, 2, label + '.size'),
    scale: finiteList(item.scale, 2, label + '.scale'),
    rotation: finite(item.rotation, label + '.rotation'),
  }
  if (item.image !== undefined) {
    const image = record(item.image, label + '.image')
    const border = finiteList(image.border, 4, label + '.image.border')
    if (border.some((value) => value < 0)) throw new Error(label + '.image.border 不能为负')
    row.image = {
      file: safeRelativePath(image.file, label + '.image.file').join('/'),
      name: text(image.name, label + '.image.name', { allowEmpty: true }),
      sliced: flag(image.sliced, label + '.image.sliced'),
      border,
      preserveAspect: flag(image.preserveAspect, label + '.image.preserveAspect'),
      opacity: unit(image.opacity, label + '.image.opacity'),
    }
  }
  if (item.text !== undefined) row.text = parseWindowText(item.text, label + '.text')
  return row
}

/** @param {unknown} value - 字形表。@param {string} label - 字段名。@returns {object} 码位到七元组的表。 */
function parseGlyphs(value, label) {
  const input = record(value, label)
  const result = {}
  for (const [code, raw] of Object.entries(input)) {
    if (!/^\d+$/u.test(code)) throw new Error(`${label} 的键必须是十进制码位: ${code}`)
    const glyph = finiteList(raw, 7, `${label}[${code}]`)
    if (glyph[2] < 0 || glyph[3] < 0) throw new Error(`${label}[${code}] 的宽高不能为负`)
    result[code] = glyph
  }
  return result
}

/** @param {unknown} value - 数组。@param {number} count - 期望长度。@param {string} label - 字段名。@returns {number[]} 有限数值数组。 */
function finiteList(value, count, label) {
  const items = list(value, label)
  if (items.length !== count) throw new Error(`${label} 必须是 ${count} 个数值`)
  return items.map((item, index) => finite(item, `${label}[${index}]`))
}

/**
 * 解析归一化颜色；文档与参考实现同口径，用 `{r,g,b,a}` 对象而不是数组。
 * @param {unknown} value - 颜色对象。
 * @param {string} label - 字段名。
 * @returns {{r: number, g: number, b: number, a: number}} 四通道颜色。
 */
function parseColor(value, label) {
  const color = record(value, label)
  return {
    r: unit(color.r, label + '.r'),
    g: unit(color.g, label + '.g'),
    b: unit(color.b, label + '.b'),
    a: unit(color.a, label + '.a'),
  }
}

/** @param {unknown} value - 0–1 的标量。@param {string} label - 字段名。@returns {number} 原值。 */
function unit(value, label) {
  const number = finite(value, label)
  if (number < 0 || number > 1) throw new Error(label + ' 必须在 0 与 1 之间')
  return number
}

/** @param {unknown} value - 非负数值。@param {string} label - 字段名。@returns {number} 原值。 */
function nonNegative(value, label) {
  const number = finite(value, label)
  if (number < 0) throw new Error(label + ' 不能为负')
  return number
}

/** @param {unknown} value - 非负整数。@param {string} label - 字段名。@returns {number} 原值。 */
function nonNegativeInteger(value, label) {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(label + ' 必须是非负整数')
  return value
}

/** @param {unknown} value - 整数。@param {string} label - 字段名。@returns {number} 原值。 */
function integer(value, label) {
  if (!Number.isSafeInteger(value)) throw new Error(label + ' 必须是整数')
  return value
}

/**
 * 在播放前解析程序引用的背景、独立立绘与 Spine 贴图。
 *
 * 命令流里的资源在编译期已落成代际相对路径，直接拼地址；事件流仍按资源键
 * 查索引，保留旧程序的兼容。分层角色由 scene 加载，file 仅作损坏回退，不预载。
 *
 * @param {object} index - 当前代际索引。
 * @param {string} assetBase - 当前代际资源根。
 * @param {object} program - 已通过 `parseProgram` 的剧情程序。
 * @returns {string[]} 程序所需图片的唯一同源 URL，按首次出现顺序排列。
 */
export function programAssetUrls(index, assetBase, program) {
  const input = record(program, 'program')
  const urls = new Set()
  const commands = Array.isArray(input.commands) ? input.commands : []
  for (const action of commands) {
    if (typeof action?.resource === 'string' && action.resource) {
      urls.add(assetFilePathUrl(assetBase, action.resource))
    }
  }
  const actors = input.actors && typeof input.actors === 'object' ? Object.values(input.actors) : []
  for (const actor of actors) {
    const hasScene = typeof actor?.scene === 'string' && actor.scene.length > 0
    if (!hasScene && typeof actor?.file === 'string' && actor.file) {
      urls.add(assetFilePathUrl(assetBase, actor.file))
    }
    if (Array.isArray(actor?.spine?.images)) {
      for (const image of actor.spine.images) urls.add(assetFilePathUrl(assetBase, image))
    }
  }
  const events = input.version === 2 ? [] : list(input.events, 'program.events')
  for (const [position, event] of events.entries()) {
    if (!Array.isArray(event)) throw new Error(`program.events[${position}] 必须是数组`)
    if (event[0] === 'b' && event[1]) urls.add(assetImageUrl(index, assetBase, event[1], '背景'))
    else if (event[0] === '+' && event[2]) urls.add(assetImageUrl(index, assetBase, event[2], '角色立绘'))
  }
  return [...urls]
}

/** @param {object} story - 目录章节。@returns {string} 阻断原因；可播放时返回空串。 */
export function storyBlockReason(story) {
  const item = record(story, 'story')
  const blockers = texts(item.blockers, 'story.blockers')
  if (blockers.length > 0) return '存在阻断项：' + blockers.join('、')
  return item.playable === true ? '' : '章节未标记为可播放'
}

/**
 * 从索引里按键精确找条目。
 * @param {object} index - 代际索引。
 * @param {string} key - 资源键。
 * @returns {object|null} 条目；没有时返回 null。
 */
function findEntry(index, key) {
  const input = record(index, 'index')
  const entries = list(input.entries, 'index.entries')
  return entries.find((entry) => entry?.key === key) ?? null
}

/**
 * 为条目挑一张图；同一角色多份文件视为歧义，不取第一条猜测。
 * @param {string} assetBase - 代际资源根。
 * @param {object} entry - 索引条目。
 * @param {string[]} [roles] - 依次尝试的文件角色。
 * @returns {string|null} 图片地址；没有图片时返回 null。
 */
export function entryImageUrl(assetBase, entry, roles = IMAGE_ROLES) {
  const item = record(entry, 'entry')
  const files = list(item.files, 'entry.files')
  for (const role of roles) {
    const matches = files.filter((file) => file?.role === role)
    if (matches.length === 1) return entryUrl(assetBase, item, role)
    if (matches.length > 1) throw new Error(`歧义: ${item.key} role=${role}`)
  }
  return null
}

/**
 * 把代际内相对路径拼成同源绝对地址；音频事件直接用这个。
 * @param {string} assetBase - 代际资源根。
 * @param {string} path - 代际内 POSIX 相对路径，如 `assets/se/abcd1234/se4800018.wav`。
 * @returns {string} 按段编码的同源地址。
 */
export function assetFilePathUrl(assetBase, path) {
  const parts = safeRelativePath(path, 'asset_path')
  return String(assetBase).replace(/\/$/u, '') + '/' + parts.map(encodeURIComponent).join('/')
}

/**
 * 按资源键解析舞台图片；缺失键或缺图都会阻断播放。
 * @param {object} index - 代际索引。
 * @param {string} assetBase - 代际资源根。
 * @param {string} key - 资源键。
 * @param {string} [label='资源'] - 错误信息里的类别。
 * @returns {string} 同源图片地址。
 */
export function assetImageUrl(index, assetBase, key, label = '资源') {
  const entry = findEntry(index, key)
  if (entry === null) throw new Error(`${label}不在本代际索引中: ${key}`)
  const url = entryImageUrl(assetBase, entry)
  if (url === null) throw new Error(`${label}缺少图片文件: ${key}`)
  return url
}

/**
 * 角色头像地址；目录里的头像缺失只影响展示，不阻断章节列表。
 * @param {object} index - 代际索引。
 * @param {string} assetBase - 代际资源根。
 * @param {string} portraitKey - 角色目录里的 portrait_key。
 * @returns {string|null} 图片地址；缺失或歧义时返回 null。
 */
export function characterPortraitUrl(index, assetBase, portraitKey) {
  if (typeof portraitKey !== 'string' || !portraitKey) return null
  const entry = findEntry(index, portraitKey)
  if (entry === null) return null
  try {
    return entryImageUrl(assetBase, entry)
  } catch {
    return null
  }
}

/** 索引到「图标文件名 → 地址」表的缓存；索引或资源根变化时重建。 */
const iconNameUrlCache = new WeakMap()

/**
 * 目录里的图标路径已经失效时，按文件名在索引里找唯一的同名图标地址。
 *
 * 内容寻址目录会因重新导出换路径，目录里保留的上一代图标地址随之 404。
 * 索引里有同名图标且只有一份时直接用它的地址；找不到或同名有多份时不猜。
 *
 * @param {object} index - 代际索引。
 * @param {string} assetBase - 代际资源根。
 * @param {string} path - 目录里记录的旧图标路径。
 * @returns {string|null} 同名图标的同源地址；缺失或有歧义时返回 null。
 */
export function indexedIconUrl(index, assetBase, path) {
  if (!index || typeof index !== 'object') return null
  if (typeof path !== 'string' || !path) return null
  const name = path.replace(/\\/gu, '/').split('/').pop()
  if (!name) return null
  let cached = iconNameUrlCache.get(index)
  if (!cached || cached.assetBase !== assetBase) {
    const byName = new Map()
    const entries = Array.isArray(index.entries) ? index.entries : []
    for (const entry of entries) {
      if (entry?.kind !== 'icon') continue
      let url = null
      try {
        url = entryImageUrl(assetBase, entry)
      } catch {
        url = null
      }
      if (!url) continue
      for (const file of Array.isArray(entry.files) ? entry.files : []) {
        if (typeof file?.path !== 'string' || !file.path) continue
        const key = file.path.replace(/\\/gu, '/').split('/').pop()
        if (!key) continue
        const urls = byName.get(key)
        if (urls) urls.add(url)
        else byName.set(key, new Set([url]))
      }
    }
    cached = { assetBase, byName }
    iconNameUrlCache.set(index, cached)
  }
  const urls = cached.byName.get(name)
  if (!urls || urls.size !== 1) return null
  return [...urls][0]
}

/** @param {string} kind - 资源类别。@returns {string} 界面标签；未登记时原样返回。 */
export function kindLabel(kind) {
  if (typeof kind !== 'string') return ''
  return KIND_LABELS[kind] ?? kind
}

/**
 * 按固定类别顺序给可见资源分区；派生条目排除，未知 kind 追加在末尾。
 * @param {object[]} entries - 代际索引条目。
 * @returns {{id: string, label: string, entries: object[]}[]} 非空分区；时间 O(n)，空间 O(n)。
 */
export function assetSections(entries) {
  const visible = userVisibleEntries(entries)
  const groups = new Map()
  for (const entry of visible) {
    const kind = text(entry.kind, 'entry.kind')
    if (!groups.has(kind)) groups.set(kind, { id: kind, label: kindLabel(kind), entries: [], order: groups.size })
    groups.get(kind).entries.push(entry)
  }
  return [...groups.values()]
    .sort((left, right) => {
      const leftRank = KIND_ORDER.indexOf(left.id)
      const rightRank = KIND_ORDER.indexOf(right.id)
      const leftOrder = leftRank === -1 ? KIND_ORDER.length : leftRank
      const rightOrder = rightRank === -1 ? KIND_ORDER.length : rightRank
      return leftOrder - rightOrder || left.order - right.order
    })
    .map(({ id, label, entries: items }) => ({ id, label, entries: items }))
}

/**
 * 把字节数格式化为便于扫读的单位；坏值显式抛错，不显示假的 0。
 * @param {unknown} value - 非负安全整数。
 * @returns {string} 如 `1.5 KiB`。
 */
export function formatBytes(value) {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error('bytes 必须是非负安全整数')
  for (const unit of BYTE_UNITS) {
    if (value >= unit.size) return (value / unit.size).toFixed(1) + ' ' + unit.label
  }
  return value + ' B'
}

/**
 * 从已解析的 manifest 里定位 DOTABYSS 的激活代际。
 * @param {object} manifest - `parseManifest` 的结果。
 * @returns {object|null} 激活记录；没有时返回 null。
 */
export function findDotabyssGeneration(manifest) {
  const input = record(manifest, 'manifest')
  const games = list(input.games, 'manifest.games')
  return games.find((game) => game?.id === GAME) ?? null
}

/**
 * 读取并校验 DOM 派生目录，并在启动时叠加按需下载写入的目录补丁。
 * @param {{libraryRoot: string, generation: string, source: object, fetchImpl?: typeof fetch}} options - 坐标与可注入 fetch。
 * @returns {Promise<object>} 已校验目录。
 */
export async function loadDotabyssCatalog(options) {
  const { libraryRoot, generation, source, fetchImpl } = options
  const doc = await fetchJson(catalogUrl(libraryRoot, generation), { fetchImpl })
  const expected = { generation, source }
  const overlay = Object.hasOwn(options, 'overlay')
    ? options.overlay
    : await loadDotabyssOverlay({ libraryRoot, generation, fetchImpl })
  const merged = applyCatalogOverlay(doc, overlay, generation)
  if (merged === doc) return parseCatalog(doc, expected)
  try {
    return parseCatalog(merged, expected)
  } catch (error) {
    // 补丁损坏时不把基础目录一起弄坏；下次下载会重写清单。
    return parseCatalog(doc, expected)
  }
}

/**
 * 读取并校验一章剧情程序。
 * @param {{libraryRoot: string, generation: string, source: object, storyKey: string, programPath: string, fetchImpl?: typeof fetch}} options - 坐标、章节键、相对路径与可注入 fetch。
 * @returns {Promise<object>} 已校验程序。
 */
export async function loadDotabyssProgram({ libraryRoot, generation, source, storyKey, programPath, fetchImpl }) {
  const doc = await fetchJson(programUrl(libraryRoot, generation, programPath), { fetchImpl })
  return parseProgram(doc, { generation, source, storyKey })
}
