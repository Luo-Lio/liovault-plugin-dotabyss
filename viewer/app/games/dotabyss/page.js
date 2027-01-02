/**
 * 像素深渊本机档案：剧情、角色与个人剧情。
 *
 * 数据只来自 `/lib/manifest.json`、激活代际索引与 `derived/dotabyss/<代际>/`：
 * 页面不访问远端，不猜测缺失素材，不把受阻章节当成可播放章节。
 * 剧情只分主线与支线；角色个人剧情已包含全部 R18 段落，页面不再单列旧分类。
 *
 * @module viewer/app/games/dotabyss/page
 */

import { createBatchDownload } from '../../core/batch-download.js'
import { fetchJson, loadConfig } from '../../core/config.js'
import { mountGameSwitch } from '../../core/game-switch.js'
import { mountGameUpdateDock } from '../../core/game-update-dock.js'
import { loadGeneration, parseManifest } from '../../core/library.js'
import { loadViewIndex } from '../../core/view-index.js'
import { buildArchive } from './dotabyss-archive.js'
import {
  characterBatchGroups,
  characterStoryGroups,
  mergeOverlayEntries,
} from './dotabyss-batch.js'
import {
  pendingTaskProgress,
  taskNavigation,
  taskRangeText,
  taskTitle,
} from './dotabyss-tasks.js'
import {
  groupStoriesBySeries,
  isR18Story,
  storyCoverModel,
} from './dotabyss-story-series.js'
import {
  PAGE_GAP,
  STORY_CHAPTER_PAGE_SIZE,
  STORY_EPISODE_PAGE_SIZE,
  clampPage,
  pageSlice,
  paginationSlots,
} from './story-pages.js'
import { createResourceImport, readSessionLocal } from '../../core/resource-import.js'
import { applyR18Mask, readR18Masked, writeR18Masked } from '../../core/content-mask.js'
import { cancelTask, listTasks, startTask } from '../../core/downloads.js'
import { showLaunchNoticeOnce } from '../../core/notice.js'
import { currentDebugIndex, debugSummary, seekTargetFor } from './dotabyss-debug.js'
import {
  MOSAIC_LEVELS,
  readMosaicScale,
  readSmoothMode,
  writeMosaicScale,
  writeSmoothMode,
} from '../../core/playback-settings.js'
import { DotabyssPlayer, prefersNativeWindow } from './player.js'
import { createPlayerFullscreen } from './player-fullscreen.js'
import { HoldForward } from './hold-forward.js'
import { CharacterGallery, portraitEntries, sortedSkins } from './character-gallery.js'
import { StoryCoverRenderer } from './story-cover.js'
import {
  assetFilePathUrl,
  characterPortraitUrl,
  derivedBase,
  findDotabyssGeneration,
  gameAssetBase,
  indexedIconUrl,
  loadDotabyssCatalog,
  loadDotabyssOverlay,
  loadDotabyssProgram,
  parseCharacterVoice,
  parsePortraitScene,
  programAssetUrls,
  programUrl,
  storyBlockReason,
} from './dotabyss-catalog.js'
import {
  createAbyssTranslationLoader,
  createNovelTranslationStore,
  loadStoryTitleOverrides,
  resolveStoryTitle,
  translatedName,
  translatedStoryText,
  translateText,
} from './translation.js'

const GAME = 'dotabyss'
const THEME_KEY = 'pa-theme'
const FAV_KEY = 'pa-favorites'
const TRANSLATION_ENABLED_KEY = 'dab-translation'
const TRANSLATION_VARIANT_KEY = 'dab-translation-variant'
const TRANSLATION_UPDATED_KEY = 'dab-translation-updated-at'
const TONES = Object.freeze(['violet', 'magenta', 'cyan'])
const translationLoader = createAbyssTranslationLoader()
const novelTranslations = createNovelTranslationStore(translationLoader)

function readTranslationSetting(key, fallback = '') {
  try {
    return window.localStorage.getItem(key) ?? fallback
  } catch {
    return fallback
  }
}

function readTranslationUpdatedAt() {
  const raw = readTranslationSetting(TRANSLATION_UPDATED_KEY)
  if (!raw) return 0
  const numeric = Number(raw)
  const timestamp = Number.isFinite(numeric) ? numeric : Date.parse(raw)
  return Number.isFinite(timestamp) && timestamp > 0 && timestamp <= 8.64e15 ? timestamp : 0
}

const translationState = {
  enabled: ['true', '1'].includes(readTranslationSetting(TRANSLATION_ENABLED_KEY)),
  variant: readTranslationSetting(TRANSLATION_VARIANT_KEY) === 'hant' ? 'hant' : 'hans',
  dictionaries: { titles: Object.create(null), names: Object.create(null) },
  storyTitleOverrides: Object.create(null),
  dictionaryVariant: '',
  updatedAt: readTranslationUpdatedAt(),
  storageWarning: false,
  status: '',
  tone: '',
  busy: false,
  requestId: 0,
}

const STORY_TITLE_FALLBACK_HELP = '官方剧情脚本没有提供标题，汉化无法补出；可在 dotabyss/overrides/story-titles.json 补录'
const storyTitleAttributeDefaults = new WeakMap()

/** @param {unknown} title - 目录原始标题。 @param {string} [key] - 剧情 key。 @returns {{text:string,fallback:boolean}} 当前标题与回退标记。 */
function storyTitleResult(title, key = '') {
  const dictionariesReady = translationState.enabled
    && translationState.dictionaryVariant === translationState.variant
  return resolveStoryTitle(title, key, {
    titles: dictionariesReady ? translationState.dictionaries.titles : null,
    names: dictionariesReady ? translationState.dictionaries.names : null,
    overrides: translationState.storyTitleOverrides,
  })
}

/** @param {object|null} chapter - 章节分组。 @returns {{text:string,fallback:boolean}} 章节标题解析结果。 */
function chapterTitleResult(chapter) {
  return storyTitleResult(chapter?.title || '', chapter?.stories?.[0]?.key || '')
}

/** @param {unknown} title - 目录原始标题。 @param {string} [key] - 剧情 key。 @returns {string} 当前显示标题。 */
function displayStoryTitle(title, key = '') {
  return storyTitleResult(title, key).text
}

/** @param {HTMLElement} element - 标题元素。 @param {{text:string,fallback:boolean}} result - 解析后的标题。 @param {string|false} [ariaLabel] - 回退时的完整无障碍名称，false 表示保留父级名称。 @returns {void} */
function setStoryTitleMetadata(element, result, ariaLabel) {
  if (!storyTitleAttributeDefaults.has(element)) {
    storyTitleAttributeDefaults.set(element, {
      title: element.getAttribute('title'),
      ariaLabel: element.getAttribute('aria-label'),
    })
  }
  const defaults = storyTitleAttributeDefaults.get(element)
  if (result.fallback) {
    const title = [defaults.title, STORY_TITLE_FALLBACK_HELP].filter(Boolean).join('；')
    element.setAttribute('title', title)
    if (ariaLabel !== false) {
      const label = typeof ariaLabel === 'string' && ariaLabel ? ariaLabel : result.text
      element.setAttribute('aria-label', `${label}。${STORY_TITLE_FALLBACK_HELP}`)
    }
    return
  }
  if (defaults.title === null) element.removeAttribute('title')
  else element.setAttribute('title', defaults.title)
  if (defaults.ariaLabel === null) element.removeAttribute('aria-label')
  else element.setAttribute('aria-label', defaults.ariaLabel)
}

/** @param {unknown} name - 目录原始角色名。 @returns {string} 当前显示名称。 */
function displayCharacterName(name) {
  if (typeof name !== 'string' || !translationState.enabled
    || translationState.dictionaryVariant !== translationState.variant) return String(name ?? '')
  return translatedName(name, translationState.dictionaries.names)
}

/** @param {unknown} text - 当前剧情原文。 @param {string} storyKey - 当前剧情 key。 @returns {string} 当前显示文本。 */
function displayNovelText(text, storyKey) {
  const variant = translationState.variant
  return translatedStoryText(text, {
    enabled: translationState.enabled,
    novelDictionary: novelTranslations.get(storyKey, variant),
  })
}

/** @param {unknown} title - 标题指令原文。 @param {string} storyKey - 当前剧情 key。 @returns {string} 当前显示标题。 */
function displayNovelTitle(title, storyKey) {
  const variant = translationState.variant
  return translatedStoryText(title, {
    enabled: translationState.enabled,
    novelDictionary: novelTranslations.get(storyKey, variant),
    titleDictionary: translationState.dictionaryVariant === variant ? translationState.dictionaries.titles : null,
  })
}

/** 只有地址带 `?debug=1` 时才显示指令检查器入口；默认隐藏。 */
const DEBUG_ENABLED = new URLSearchParams(window.location.search).get('debug') === '1'
/** 流畅模式在页面内只保留一份运行时值；持久化失败也不影响本次浏览。 */
let smoothMode = readSmoothMode()
/** 马赛克强度档位，同上；只影响 Live2D 马赛克块大小。 */
let mosaicScale = readMosaicScale()
/** 动态 CG 取景缩放；0.5 拉远看全，2 推近。存本地，下次打开沿用。 */
const LIVE2D_SCALE_KEY = 'dotabyss-cg-scale'
let live2dScale = readLive2dScale()

/** @returns {number} 已保存的取景缩放；坏值回落到 1。 */
function readLive2dScale() {
  try {
    const value = Number(localStorage.getItem(LIVE2D_SCALE_KEY))
    return Number.isFinite(value) && value >= 0.5 && value <= 2 ? value : 1
  } catch {
    return 1
  }
}

/** @param {number} value - 取景缩放。 @returns {void} */
function writeLive2dScale(value) {
  try {
    localStorage.setItem(LIVE2D_SCALE_KEY, String(value))
  } catch {
    // 隐私模式下写不进去，只在本次浏览生效。
  }
}

/** @type {{root: string, generation: string, source: object|null, index: object|null, baseEntries: object[], overlay: object|null, assetBase: string, ui: string|null, live2d: object}} */
const library = { root: '/lib', generation: '', source: null, index: null, baseEntries: [], overlay: null, assetBase: '', ui: null, live2d: {} }

/** @type {{root: HTMLElement, setQueue: Function, select: Function, step: Function, play: Function, stop: Function, seek: Function, engine: Function, program: Function, isPlaying: Function, isBusy: Function}|null} */
let storyPlayer = null
let charPlayer = null
/** 角色鉴赏页（立绘 / 语音 / 剧情）；旧代际角色保持简版布局，该值为 null。 */
let charGallery = null

const storyState = {
  arc: 'main',
  chapter: 0,
  episode: 0,
  search: '',
  chapterPage: 1,
  episodePage: 1,
}
const rosterState = { q: '', sort: 'id-asc', favOnly: false, filters: new Set() }
let favorites = readFavorites()
/** 当前打开的角色 id；重复进入同一角色时只恢复鉴赏页，不重建。 */
let detailId = ''
const deleteConfirmState = { target: null, busy: false }

let archive = null
let manifestGame = null
let ready = false
let isLocal = false
let currentView = null
let toastTimer = null
/** 资源更新坞与批量下载弹窗；坞在启动时挂载，弹窗等目录就绪后创建。 */
let updateDock = null
let batchDialog = null
let taskPollTimer = null
let taskRefreshPromise = null
let taskSnapshot = []
/** 本页发起的下载任务；每个成功任务完成后刷新增量观看目录。 */
const pendingViewTasks = new Set()
const pendingDeleteTasks = new Set()
const pendingRepairTasks = new Set()
let viewTaskPollTimer = null
let viewReloadTimer = null
let catalogRefreshCheckTimer = null
let catalogRefreshPromise = null
let catalogRefreshAgain = false
let pendingCatalogRefresh = false
let pendingDeleteGenerationCheck = false
let pendingRepairReload = false
let taskSettingsRequest = 0
let taskSettingsBusy = false
let taskRetentionSavedValue = '7'
let taskSheetSession = 0
let taskListScrollTop = 0
let taskCancelConfirm = { id: '', until: 0 }
/** 资源包导入弹窗；按需创建，和批量下载共用页面的主题变量。 */
let importDialog = null
/** 角色 id 到可用素材组；批量下载据此判断分类能否勾选。 */
let batchGroups = {}
/** 角色 id 到剧情键的映射；`story` 含日常，`r18` 只含 hmr_。 */
let storyGroups = {}
/**
 * 播放时遇到 HTTP 404 的剧情键。目录说可播放、索引也标已下载，但实际文件
 * 可能已被外部清理或迁移时漏拷；「补全资源」把它们一并重新提交，本代派生
 * 文档会随任务重建。播放成功后再移除。
 */
const brokenStoryKeys = new Set()
/** R18 封面渲染器；整页只建一个，缓存的封面跨角色复用。 */
let coverRenderer = null

/** @param {string} id - 元素 id。 @returns {HTMLElement} 必存在的元素；缺失时立即报错。 */
function byId(id) {
  const node = document.getElementById(id)
  if (!node) throw new Error('页面缺少元素 #' + id)
  return node
}

/** @param {string} tag - 元素名。 @param {string} [className] - class。 @param {string} [text] - 文本。 @returns {HTMLElement} 新元素。 */
function el(tag, className, text) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

/** @param {number} value - 数字。 @returns {string} 至少两位。 */
function pad2(value) {
  return value < 10 ? '0' + value : String(value)
}

/** @param {number} value - 数字。 @returns {string} 至少三位。 */
function pad3(value) {
  return value < 10 ? '00' + value : (value < 100 ? '0' + value : String(value))
}

/** @param {unknown} error - 捕获到的异常。 @returns {string} 可直接展示的文本。 */
function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

/** 资源库尚未建立时使用的内部错误标记；其他读取错误不能降级为空态。 */
class EmptyLibraryError extends Error {
  constructor() {
    super('empty library')
    this.name = 'EmptyLibraryError'
  }
}

/** @param {unknown} error - 读取 manifest 时捕获的异常。 @returns {boolean} 是否为 manifest 缺失。 */
function isMissingManifest(error) {
  return error instanceof Error && error.message === 'HTTP 404'
}

/** @param {HTMLElement} node - 进度条内层。 @param {number} percent - 0–100。 @returns {void} */
function setBar(node, percent) {
  if (node) node.style.width = Math.max(0, Math.min(100, percent)) + '%'
}

/**
 * 按进度条横坐标换算对白序号；拖动时只返回预览目标，不触发播放引擎。
 * @param {HTMLElement} node - 进度条命中区。
 * @param {number} clientX - 指针横坐标。
 * @param {number} total - 对白总数。
 * @returns {number|null} 0 到 total - 1 的对白序号。
 */
function progressDialogueAt(node, clientX, total) {
  const count = Number(total)
  const x = Number(clientX)
  const rect = node?.getBoundingClientRect?.()
  if (!rect || !(rect.width > 0) || !(count > 0) || !Number.isFinite(x)) return null
  const ratio = Math.max(0, Math.min(1, (x - rect.left) / rect.width))
  return Math.round(ratio * (count - 1))
}

const AUDIO_MISSING_PREFIXES = Object.freeze(['语音:', 'BGM:', '背景语音:', '音效:'])

/** @param {string} item - 缺失素材说明。 @returns {boolean} 是否为音频素材。 */
function isAudioMissing(item) {
  return AUDIO_MISSING_PREFIXES.some((prefix) => item.startsWith(prefix))
}

/** @param {object} story - 剧情行。 @returns {object} 单集下载入口状态。 */
function episodeDownloadState(story, displayTitle = story?.title || '本集剧情') {
  const key = typeof story?.key === 'string' ? story.key : ''
  const missing = Array.isArray(story?.missing) ? story.missing : []
  const blockers = Array.isArray(story?.blockers) ? story.blockers : []
  const playable = Boolean(story?.playable)
  const complete = playable && missing.length === 0
  const audioOnly = playable && blockers.length === 0 && missing.length > 0 && missing.every(isAudioMissing)
  const title = complete
    ? '本集已下载'
    : (audioOnly
      ? '补全本集音频'
      : (blockers.length ? '下载本集剧情素材：' + blockers.join('；') : '下载本集剧情素材'))
  const action = complete ? '本集已下载：' : (audioOnly ? '补全' : '下载')
  return {
    hidden: !key,
    disabled: complete,
    title,
    ariaLabel: action + '「' + displayTitle + '」' + (audioOnly ? '的音频' : '的剧情素材'),
  }
}

/** @param {Document} doc - 页面文档。 @param {number} value - 取景缩放。 @returns {void} 同步所有播放器控件。 */
function syncLive2dScaleControls(doc, value) {
  const scale = Math.min(2, Math.max(0.5, Number(value) || 1))
  for (const slider of doc.querySelectorAll('[data-role="cgscale"]')) slider.value = String(scale)
  const atDefault = Math.abs(scale - 1) < 1e-9
  for (const button of doc.querySelectorAll('[data-role="cgreset"]')) button.disabled = atDefault
}

/** @param {Document} doc - 页面文档。 @returns {void} 触发既有缩放监听。 */
function resetLive2dScaleControls(doc) {
  for (const slider of doc.querySelectorAll('[data-role="cgscale"]')) {
    slider.value = '1'
    slider.dispatchEvent(new Event('input', { bubbles: true }))
  }
}

/** @param {object[]} stories - 当前章节或角色剧情行。 @returns {string[]} 需补全的唯一剧情键。 */
function storyCompletionKeys(stories) {
  const keys = new Set()
  for (const story of Array.isArray(stories) ? stories : []) {
    const key = typeof story?.key === 'string' ? story.key : ''
    const missing = Array.isArray(story?.missing) ? story.missing : []
    const blockers = Array.isArray(story?.blockers) ? story.blockers : []
    if (key && (!story.playable || missing.length > 0 || blockers.length > 0)) keys.add(key)
  }
  return [...keys].sort()
}

/** @param {object|null} overlay - 最新增量观看清单。 @param {string|null} activeGeneration - 最新活动代际。 @param {string} generation - 页面代际。 @returns {boolean} 是否必须整页重载。 */
function deleteGenerationChanged(overlay, activeGeneration, generation) {
  return Boolean(
    (overlay?.generation && overlay.generation !== generation)
    || (activeGeneration && activeGeneration !== generation),
  )
}

/** @param {HTMLElement} node - 容器。 @param {string} message - 空态文本。 @returns {void} */
function renderEmpty(node, message) {
  node.replaceChildren(el('li', 'pa-empty', message))
}

/** @param {HTMLElement} node - 容器。 @param {string} message - 空态文本。 @returns {void} */
function renderEmptyBlock(node, message) {
  node.replaceChildren(el('p', 'pa-empty', message))
}

/** @param {HTMLElement} list - 滚动容器。 @param {HTMLElement|null} item - 目标行。 @returns {void} */
function centerInList(list, item) {
  if (!list || !item) return
  const target = item.offsetTop - (list.clientHeight - item.offsetHeight) / 2
  list.scrollTop = Math.max(0, target)
}

/** @param {string} text - 任意文本。 @returns {string} 去空白、转小写。 */
function normalize(text) {
  return String(text ?? '').trim().toLowerCase()
}

/* ---------------- DOM ---------------- */
const dom = {
  navNote: byId('paNavNote'),
  topbar: document.querySelector('.pa-topbar'),
  toolsToggle: byId('paToolsToggle'),
  toolsToggleText: byId('paToolsToggleText'),
  updateHost: byId('paUpdateDock'),
  taskBtn: byId('paTasksBtn'),
  taskCount: byId('paTaskCount'),
  taskSheet: byId('paTaskSheet'),
  taskScrim: byId('paTaskScrim'),
  taskClose: byId('paTaskClose'),
  taskWorkers: byId('paTaskWorkers'),
  taskWorkersSave: byId('paTaskWorkersSave'),
  taskSettingsForm: byId('paTaskSettingsForm'),
  taskRetention: byId('paTaskRetention'),
  taskSettingsHint: byId('paTaskSettingsHint'),
  taskListStatus: byId('paTaskListStatus'),
  taskSheetBody: byId('paTaskSheetBody'),
  alert: byId('paAlert'),
  story: byId('paStory'),
  characters: byId('paCharacters'),
  storyStats: byId('paStoryStats'),
  chapterSearch: byId('paChapterSearch'),
  chapterList: byId('paChapterList'),
  chapterPagination: byId('paChapterPagination'),
  chapterFoot: byId('paChapterFoot'),
  chapterPicker: byId('paChapterPicker'),
  pickerKicker: byId('paPickerKicker'),
  pickerValue: byId('paPickerValue'),
  storyPlayerHost: byId('paStoryPlayer'),
  storyEpHead: byId('paStoryEpHead'),
  storyEpSub: byId('paStoryEpSub'),
  storyEpCount: byId('paStoryEpCount'),
  chapterDownload: byId('paChapterDownload'),
  storyEpList: byId('paStoryEpList'),
  storyEpPagination: byId('paStoryEpPagination'),
  chapterSheet: byId('paChapterSheet'),
  chapterSheetBody: byId('paChapterSheetBody'),
  chapterSheetNote: byId('paChapterSheetNote'),
  chapterClose: byId('paChapterClose'),
  sheetScrim: byId('paSheetScrim'),
  roster: byId('paRoster'),
  rosterStats: byId('paRosterStats'),
  search: byId('paSearch'),
  sortBtn: byId('paSortDir'),
  sortKey: byId('paSortKey'),
  sortDirLabel: byId('paSortDirLabel'),
  favOnly: byId('paFavOnly'),
  favOnlyCount: byId('paFavOnlyCount'),
  filterBtn: byId('paFilterBtn'),
  filterCount: byId('paFilterCount'),
  inlineFilters: byId('paInlineFilters'),
  results: byId('paResults'),
  rosterGrid: byId('paRosterGrid'),
  rosterEmpty: byId('paRosterEmpty'),
  resetFilters: byId('paResetFilters'),
  character: byId('paChar'),
  charBody: byId('paCharBody'),
  detailName: byId('paDetailName'),
  detailSub: byId('paDetailSub'),
  detailFav: byId('paDetailFav'),
  dlSprites: byId('paDlSprites'),
  dlVoice: byId('paDlVoice'),
  dlStory: byId('paDlStory'),
  dlStoryMenu: byId('paDlStoryMenu'),
  dlStoryAll: byId('paDlStoryAll'),
  dlStoryR18: byId('paDlStoryR18'),
  switchBtn: byId('paSwitchBtn'),
  switchAvatar: byId('paSwitchAvatar'),
  switchMeta: byId('paSwitchMeta'),
  switchPop: byId('paSwitchPop'),
  switchSearch: byId('paSwitchSearch'),
  switchCount: byId('paSwitchCount'),
  switchList: byId('paSwitchList'),
  switchEmpty: byId('paSwitchEmpty'),
  switchNow: byId('paSwitchNow'),
  prevChar: byId('paPrevChar'),
  nextChar: byId('paNextChar'),
  filterSheet: byId('paFilterSheet'),
  filterBody: byId('paFilterBody'),
  filterClose: byId('paFilterClose'),
  filterScrim: byId('paFilterScrim'),
  filterReset: byId('paFilterReset'),
  filterApply: byId('paFilterApply'),
  toast: byId('paToast'),
  template: byId('paPlayerTemplate'),
  themeBtn: byId('themeBtn'),
  batchBtn: byId('paBatchBtn'),
  gameSwitchBtn: byId('gameSwitchBtn'),
  gameSwitchMenu: byId('gameSwitchMenu'),
  debugPanel: byId('paDebug'),
  debugList: byId('paDebugList'),
  debugMeta: byId('paDebugMeta'),
  debugFoot: byId('paDebugFoot'),
  debugClose: document.querySelector('#paDebug [data-pa-debug-close]'),
  pluginSettingsBtn: byId('paPluginSettingsBtn'),
  pluginSettingsSheet: byId('paPluginSettingsSheet'),
  pluginSettingsScrim: byId('paPluginSettingsScrim'),
  pluginSettingsClose: byId('paPluginSettingsClose'),
  settingsPort: byId('paSettingsPort'),
  settingsLan: byId('paSettingsLan'),
  settingsAddress: byId('paSettingsAddress'),
  settingsR18Mask: byId('paSettingsR18Mask'),
  settingsHint: byId('paSettingsHint'),
  settingsLanUrl: byId('paSettingsLanUrl'),
  settingsSave: byId('paSettingsSave'),
  translationEnabled: byId('paTranslationEnabled'),
  translationVariant: byId('paTranslationVariant'),
  translationUpdated: byId('paTranslationUpdated'),
  translationStatus: byId('paTranslationStatus'),
  translationRefresh: byId('paTranslationRefresh'),
}

let pluginSettingsRequest = 0
let pluginSettingsBusy = false
let savedPluginSettingsSnapshot = null

function pluginSettingsSnapshot() {
  return JSON.stringify({
    port: dom.settingsPort.value,
    lanEnabled: dom.settingsLan.checked,
    lanAddress: dom.settingsAddress.value.trim() || '0.0.0.0',
  })
}

function setPluginSettingsControlsDisabled(disabled) {
  dom.settingsPort.disabled = disabled
  dom.settingsLan.disabled = disabled
  dom.settingsAddress.disabled = disabled
  dom.settingsSave.disabled = disabled
}

function storeTranslationSetting(key, value) {
  try {
    window.localStorage.setItem(key, value)
    return true
  } catch {
    return false
  }
}

function syncTranslationControls() {
  dom.translationEnabled.checked = translationState.enabled
  dom.translationVariant.value = translationState.variant
  dom.translationUpdated.textContent = translationState.updatedAt
    ? '上次更新：' + new Intl.DateTimeFormat('zh-CN', {
      year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }).format(translationState.updatedAt)
    : '上次更新：尚未载入'
  const status = translationState.status || (translationState.enabled ? '尚未载入' : '关闭')
  dom.translationStatus.textContent = status + (translationState.storageWarning ? '；偏好未能保存' : '')
  if (translationState.tone) dom.translationStatus.dataset.tone = translationState.tone
  else dom.translationStatus.removeAttribute('data-tone')
  dom.translationRefresh.disabled = !translationState.enabled || translationState.busy
}

/**
 * 远程(局域网)只保留内容偏好:主机设置、保存按钮与局域网地址摘要只在
 * 运行服务的电脑上显示。汉化与 R18 遮罩是浏览器本地偏好,远程也能改。
 * @param {boolean} local 是否本机会话。
 */
function syncHostSettingsAvailability(local) {
  const hostSection = byId('paHostSettingsTitle')?.closest('section')
  if (hostSection) hostSection.hidden = !local
  if (dom.settingsSave) dom.settingsSave.hidden = !local
  if (dom.settingsLanUrl) dom.settingsLanUrl.hidden = !local
  const help = byId('paPluginSettingsHelp')
  if (help && !local) help.textContent = '内容偏好保存在浏览器;主机设置只能在运行服务的电脑上修改。'
}

function setPluginSettingsHint(message, tone = '') {
  dom.settingsHint.textContent = message
  dom.settingsHint.dataset.tone = tone
}

function renderLanUrl(doc) {
  if (!doc?.lanEnabled) {
    dom.settingsLanUrl.textContent = '局域网访问：未开启'
    return
  }
  const address = doc.lanAddress === '0.0.0.0' ? '本机 IP' : (doc.lanAddress || '本机 IP')
  dom.settingsLanUrl.textContent = `局域网访问：http://${address}:${doc.port || ''}/`
}

async function loadPluginSettings() {
  const request = ++pluginSettingsRequest
  savedPluginSettingsSnapshot = null
  setPluginSettingsControlsDisabled(true)
  setPluginSettingsHint('正在读取主机设置…')
  try {
    const response = await fetch('/api/settings', { cache: 'no-store', credentials: 'same-origin' })
    if (!response.ok) throw new Error('HTTP ' + response.status)
    const doc = await response.json()
    if (request !== pluginSettingsRequest || dom.pluginSettingsSheet.hidden) return
    dom.settingsPort.value = String(doc.port || '')
    dom.settingsLan.checked = Boolean(doc.lanEnabled)
    dom.settingsAddress.value = doc.lanAddress || '0.0.0.0'
    savedPluginSettingsSnapshot = pluginSettingsSnapshot()
    renderLanUrl(doc)
    if (dom.settingsHint.textContent === '正在读取主机设置…') setPluginSettingsHint('')
  } catch (error) {
    if (request === pluginSettingsRequest && !dom.pluginSettingsSheet.hidden) {
      setPluginSettingsHint('读取主机设置失败：' + errorMessage(error) + '。请检查本机服务状态后重试。', 'error')
    }
  } finally {
    if (request === pluginSettingsRequest) {
      if (savedPluginSettingsSnapshot === null) savedPluginSettingsSnapshot = pluginSettingsSnapshot()
      setPluginSettingsControlsDisabled(false)
    }
  }
}

function renderCurrentLanUrl() {
  renderLanUrl({
    port: Number(dom.settingsPort.value) || 0,
    lanEnabled: dom.settingsLan.checked,
    lanAddress: dom.settingsAddress.value.trim() || '0.0.0.0',
  })
}

async function savePluginSettings() {
  if (!isLocal || pluginSettingsBusy) return
  const port = Number(dom.settingsPort.value)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    dom.settingsPort.setAttribute('aria-invalid', 'true')
    setPluginSettingsHint('端口必须是 1-65535 的整数。', 'error')
    dom.settingsPort.focus()
    return
  }
  dom.settingsPort.removeAttribute('aria-invalid')
  const lanAddress = dom.settingsAddress.value.trim() || '0.0.0.0'
  pluginSettingsBusy = true
  setPluginSettingsControlsDisabled(true)
  dom.settingsSave.textContent = '保存中…'
  setPluginSettingsHint('正在保存…')
  try {
    const saved = await postTaskSettings({
      port,
      lanEnabled: dom.settingsLan.checked,
      lanAddress,
    })
    dom.settingsPort.value = String(saved?.port ?? port)
    dom.settingsLan.checked = Boolean(saved?.lanEnabled ?? dom.settingsLan.checked)
    dom.settingsAddress.value = saved?.lanAddress || lanAddress
    renderLanUrl(saved || { port, lanEnabled: dom.settingsLan.checked, lanAddress })
    savedPluginSettingsSnapshot = pluginSettingsSnapshot()
    setPluginSettingsHint('已保存。', 'success')
  } catch (error) {
    setPluginSettingsHint('保存失败：' + errorMessage(error) + '。请检查设置或本机服务状态后重试。', 'error')
  } finally {
    pluginSettingsBusy = false
    setPluginSettingsControlsDisabled(false)
    dom.settingsSave.textContent = '保存主机设置'
  }
}

/** @returns {void} 按当前词典更新页面显示，不触碰目录对象与任务 key。 */
function renderTranslationDisplays() {
  if (!archive) return
  renderChapterList()
  const chapters = currentChapters()
  const chapter = chapters[storyState.chapter]
  if (chapter) {
    const label = (storyState.arc === 'side' ? 'SIDE ' : 'CH ') + pad2(storyState.chapter + 1)
    const title = chapterTitleResult(chapter)
    const heading = label + ' · ' + title.text
    dom.storyEpHead.textContent = heading
    setStoryTitleMetadata(dom.storyEpHead, title, heading)
    updatePicker(chapter)
  } else {
    setStoryTitleMetadata(dom.storyEpHead, { fallback: false })
  }
  if (!dom.chapterSheet.hidden) renderChapterSheet()

  const byKey = new Map()
  for (const story of [
    ...(archive.main || []).flatMap((item) => item.stories),
    ...(archive.side || []).flatMap((item) => item.stories),
    ...archive.characters.flatMap((item) => item.stories),
    ...(archive.unassigned || []),
  ]) {
    if (story?.key) byKey.set(story.key, story)
  }
  for (const row of document.querySelectorAll('.pa-ep-row')) {
    const key = row.querySelector('[data-story-key]')?.dataset.storyKey
    const story = byKey.get(key)
    if (!story) continue
    const titleResult = storyTitleResult(story.title || '', story.key)
    const title = row.querySelector('.pa-ep-title')
    if (title) {
      const badge = title.querySelector('.pa-ep-r18')
      title.replaceChildren(document.createTextNode(titleResult.text))
      if (badge) title.append(badge)
      setStoryTitleMetadata(title, titleResult)
    }
    const episodeButton = row.querySelector('.pa-ep')
    if (episodeButton) setStoryTitleMetadata(episodeButton, titleResult, false)
    for (const button of row.querySelectorAll('[data-story-key]')) {
      button.dataset.storyTitle = titleResult.text || '本集剧情'
      button.dataset.storyTitleFallback = String(titleResult.fallback)
      if (button.matches('[data-pa-delete-story]')) {
        const ariaLabel = '删除「' + (titleResult.text || '本集剧情') + '」的剧情资源'
        setStoryTitleMetadata(button, titleResult, ariaLabel)
        button.setAttribute('aria-label', titleResult.fallback
          ? ariaLabel + '。' + STORY_TITLE_FALLBACK_HELP
          : ariaLabel)
      } else if (button.matches('[data-pa-download-story]')) {
        const downloadState = episodeDownloadState(story, titleResult.text || '本集剧情')
        button.title = downloadState.title
        setStoryTitleMetadata(button, titleResult, downloadState.ariaLabel)
        button.setAttribute('aria-label', titleResult.fallback
          ? downloadState.ariaLabel + '。' + STORY_TITLE_FALLBACK_HELP
          : downloadState.ariaLabel)
      }
    }
  }
  renderRoster()
  if (detailId) {
    const index = archive.characters.findIndex((item) => String(item.id) === detailId)
    const character = index >= 0 ? archive.characters[index] : null
    if (character) {
      setDetailHeader(character, index)
      updateDetailDownloads(character)
      charGallery?.setName(displayCharacterName(character.name))
    }
  }
  if (!dom.switchPop.hidden) renderSwitchList()
  storyPlayer?.refreshTranslations()
  charPlayer?.refreshTranslations()
}

async function loadStoryTitleOverrideTable() {
  const root = library.root
  const overrides = await loadStoryTitleOverrides(undefined, root)
  if (library.root !== root) return
  translationState.storyTitleOverrides = overrides
  renderTranslationDisplays()
}

async function loadMasterTranslation({ refresh = false } = {}) {
  if (!translationState.enabled) return false
  const requestId = ++translationState.requestId
  const variant = translationState.variant
  translationState.busy = true
  translationState.status = '正在读取词表…'
  translationState.tone = ''
  syncTranslationControls()
  try {
    const dictionaries = await translationLoader.loadMasterDictionaries(variant, { refresh })
    if (requestId !== translationState.requestId || !translationState.enabled || variant !== translationState.variant) return false
    translationState.dictionaries = dictionaries
    translationState.dictionaryVariant = variant
    translationState.updatedAt = Date.now()
    translationState.storageWarning = !storeTranslationSetting(TRANSLATION_UPDATED_KEY, String(translationState.updatedAt))
    translationState.status = `已载入 ${Object.keys(dictionaries.names).length} 个角色名、${Object.keys(dictionaries.titles).length} 个标题译名`
    translationState.tone = 'success'
    renderTranslationDisplays()
    return true
  } catch {
    if (requestId === translationState.requestId) {
      translationState.dictionaries = { titles: Object.create(null), names: Object.create(null) }
      translationState.dictionaryVariant = ''
      translationState.status = '读取失败，当前显示原文；可重试。'
      translationState.tone = 'error'
      renderTranslationDisplays()
    }
    return false
  } finally {
    if (requestId === translationState.requestId) {
      translationState.busy = false
      syncTranslationControls()
    }
  }
}

function loadCurrentNovelTranslations() {
  if (!translationState.enabled) return
  const variant = translationState.variant
  for (const currentPlayer of [storyPlayer, charPlayer]) {
    const key = currentPlayer?.currentStoryKey?.()
    if (!key) continue
    const story = { key, series: currentPlayer.currentStorySeries?.() ?? '' }
    void novelTranslations.load(story, variant).then(() => {
      if (translationState.enabled && translationState.variant === variant
        && currentPlayer.currentStoryKey?.() === key) currentPlayer.refreshTranslations()
    })
  }
}

function changeTranslationEnabled(enabled) {
  translationState.enabled = Boolean(enabled)
  translationState.storageWarning = !storeTranslationSetting(TRANSLATION_ENABLED_KEY, String(translationState.enabled))
  translationState.requestId += 1
  translationState.busy = false
  translationState.status = translationState.enabled ? '尚未载入' : '关闭'
  translationState.tone = ''
  syncTranslationControls()
  renderTranslationDisplays()
  if (translationState.enabled) {
    void loadMasterTranslation()
    loadCurrentNovelTranslations()
  }
}

function changeTranslationVariant(variant) {
  if (variant !== 'hans' && variant !== 'hant') return
  translationState.variant = variant
  translationState.storageWarning = !storeTranslationSetting(TRANSLATION_VARIANT_KEY, variant)
  translationState.status = translationState.enabled ? '正在读取词表…' : '关闭'
  translationState.tone = ''
  syncTranslationControls()
  renderTranslationDisplays()
  if (translationState.enabled) {
    void loadMasterTranslation()
    loadCurrentNovelTranslations()
  }
}

dom.deleteCharacter = el('button', 'pa-delete-character', '删除该角色资源')
dom.deleteCharacter.type = 'button'
dom.deleteCharacter.id = 'paDeleteCharacter'
dom.deleteCharacter.hidden = true
dom.deleteCharacter.setAttribute('aria-haspopup', 'dialog')
dom.deleteCharacter.setAttribute('aria-controls', 'paDeleteSheet')
dom.deleteCharacter.setAttribute('aria-expanded', 'false')
dom.detailFav.before(dom.deleteCharacter)

function storyMaintenanceButton(label, title, ariaLabel) {
  const button = el('button', 'pa-story-maintenance-button', label)
  button.type = 'button'
  button.title = title
  button.setAttribute('aria-label', ariaLabel)
  button.hidden = true
  return button
}

dom.chapterComplete = storyMaintenanceButton(
  '补全资源', '补全缺失素材并重新导出本页剧情', '补全当前章节缺失的剧情资源',
)
dom.chapterRepair = storyMaintenanceButton(
  '修复资源', '修复代际身份后重新下载本页剧情资源', '修复并补全当前章节的剧情资源',
)
dom.chapterDownload.after(dom.chapterComplete, dom.chapterRepair)
dom.detailStoryMaintenance = el('div', 'pa-story-maintenance')
dom.detailStoryMaintenance.hidden = true
dom.detailStoryMaintenance.setAttribute('role', 'group')
dom.detailStoryMaintenance.setAttribute('aria-label', '角色剧情资源操作')
dom.detailComplete = storyMaintenanceButton(
  '补全资源', '补全缺失素材并重新导出本页剧情', '补全当前角色缺失的剧情资源',
)
dom.detailRepair = storyMaintenanceButton(
  '修复资源', '修复代际身份后重新下载本页剧情资源', '修复并补全当前角色的剧情资源',
)
dom.detailStoryMaintenance.append(dom.detailComplete, dom.detailRepair)
dom.dlStoryMenu.after(dom.detailStoryMaintenance)

dom.deleteScrim = el('div', 'pa-sheet-scrim')
dom.deleteScrim.id = 'paDeleteScrim'
dom.deleteScrim.hidden = true
dom.deleteSheet = el('section', 'pa-sheet pa-delete-sheet')
dom.deleteSheet.id = 'paDeleteSheet'
dom.deleteSheet.hidden = true
dom.deleteSheet.setAttribute('role', 'dialog')
dom.deleteSheet.setAttribute('aria-modal', 'true')
dom.deleteTitle = el('h2', '', '删除资源')
dom.deleteTitle.id = 'paDeleteTitle'
const deleteHead = el('header', 'pa-sheet-head')
deleteHead.append(dom.deleteTitle)
dom.deleteSheet.setAttribute('aria-labelledby', dom.deleteTitle.id)
dom.deleteCopy = el('p', 'pa-delete-copy')
dom.deleteCopy.id = 'paDeleteCopy'
const deleteBody = el('div', 'pa-delete-body')
deleteBody.append(dom.deleteCopy)
dom.deleteSheet.setAttribute('aria-describedby', dom.deleteCopy.id)
const deleteFoot = el('footer', 'pa-sheet-foot')
dom.deleteCancel = el('button', 'pa-btn pa-btn-ghost', '取消')
dom.deleteCancel.type = 'button'
dom.deleteSubmit = el('button', 'pa-btn pa-btn-danger', '确认删除')
dom.deleteSubmit.type = 'button'
deleteFoot.append(dom.deleteCancel, dom.deleteSubmit)
dom.deleteSheet.append(deleteHead, deleteBody, deleteFoot)
document.body.append(dom.deleteScrim, dom.deleteSheet)

/* ---------------- theme ---------------- */
const root = document.documentElement

/** @param {'dark'|'light'} theme - 主题。 @returns {void} */
function setTheme(theme) {
  root.setAttribute('data-theme', theme)
  const meta = document.querySelector('meta[name="theme-color"]')
  if (meta) meta.setAttribute('content', theme === 'dark' ? '#0b0818' : '#f4f0f7')
  if (dom.themeBtn) {
    const dark = theme === 'dark'
    dom.themeBtn.setAttribute('aria-pressed', dark ? 'true' : 'false')
    dom.themeBtn.setAttribute('aria-label', dark ? '切换到浅色' : '切换到深色')
  }
}

/** @returns {'dark'|'light'} 已保存的主题；默认浅色纸面。 */
function readTheme() {
  try {
    return window.localStorage.getItem(THEME_KEY) === 'dark' ? 'dark' : 'light'
  } catch {
    return 'light'
  }
}

setTheme(readTheme())

dom.themeBtn?.addEventListener('click', () => {
  const next = root.getAttribute('data-theme') === 'dark' ? 'light' : 'dark'
  if (!window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
    root.classList.add('is-theming')
    window.setTimeout(() => root.classList.remove('is-theming'), 460)
  }
  setTheme(next)
  try { window.localStorage.setItem(THEME_KEY, next) } catch { /* 本地存储被禁用时只影响记忆 */ }
})

/* ---------------- toast ---------------- */
/** @param {string} message - 提示文本。 @returns {void} */
function showToast(message) {
  dom.toast.textContent = message
  dom.toast.classList.add('is-on')
  if (toastTimer) window.clearTimeout(toastTimer)
  toastTimer = window.setTimeout(() => dom.toast.classList.remove('is-on'), 2400)
}

/* ---------------- game switch ---------------- */
/** @param {boolean} open - 是否展开。 @returns {void} */
function setGameMenu(open) {
  const container = dom.gameSwitchMenu.closest('.pa-switch-game')
  if (open && container?.hidden) open = false
  dom.gameSwitchMenu.hidden = !open
  dom.gameSwitchBtn.setAttribute('aria-expanded', open ? 'true' : 'false')
}

mountGameSwitch(dom.gameSwitchMenu, GAME, {
  item: 'pa-game-item',
  icon: 'pa-game-icon',
  copy: 'pa-game-copy',
})

dom.gameSwitchBtn.addEventListener('click', () => {
  setGameMenu(dom.gameSwitchMenu.hidden)
})

document.addEventListener('click', (event) => {
  if (dom.gameSwitchMenu.hidden) return
  if (event.target.closest('.pa-switch-game')) return
  setGameMenu(false)
})

/* ---------------- smooth mode + debug inspector ---------------- */
/** 侧栏的运行时状态；同一时间只绑定一个播放器。 */
const debugState = {
  open: false,
  /** @type {object|null} 打开侧栏的播放器 API。 */
  player: null,
  /** @type {object|null} 当前已建行的程序对象。 */
  program: null,
  /** @type {HTMLElement|null} 打开侧栏的按钮，关闭时把焦点还回去。 */
  trigger: null,
  /** 上次高亮的命令下标。 */
  index: -1,
}

/** @param {number} value - 非负整数。 @returns {string} 四位补零。 */
function pad4(value) {
  return String(value).padStart(4, '0')
}

/** @param {boolean} value - 是否开启。 @returns {void} 同步所有播放器的流畅模式开关。 */
function syncSmoothToggles(value) {
  for (const button of document.querySelectorAll('[data-role="smooth"]')) {
    button.setAttribute('aria-pressed', value ? 'true' : 'false')
  }
}

/** @param {number} value - 当前档位。 @returns {void} 同步所有播放器的马赛克开关。 */
function syncMosaicToggles(value) {
  const label = value === 1 ? '标准码 1.0 倍'
    : value === 0.5 ? '弱码 0.5 倍'
      : value === 0.25 ? '更弱 0.25 倍' : '去码'
  for (const button of document.querySelectorAll('[data-role="mosaic"]')) {
    button.setAttribute('aria-pressed', value < 1 ? 'true' : 'false')
    button.dataset.level = String(value)
    button.setAttribute('aria-label', '马赛克强度：' + label + '，点击切换')
    button.title = '马赛克强度：' + label + '（点击切换）'
    const level = button.querySelector('[data-role="mosaic-level"]')
    if (level) level.textContent = value === 1 ? '1' : value === 0.5 ? '½' : value === 0.25 ? '¼' : '0'
  }
}

/** @returns {void} 把所有检查器开关同步到当前开合状态。 */
function syncDebugToggles() {
  for (const button of document.querySelectorAll('[data-role="debug"]')) {
    const active = debugState.open && button === debugState.trigger
    button.setAttribute('aria-expanded', active ? 'true' : 'false')
  }
}

/** 桌面侧栏正好盖住单集列；把这一列移出 Tab 顺序与读屏树。 */
const debugDesktop = window.matchMedia('(min-width: 1024px)')

/** @returns {void} 按面板开合与视口宽度同步单集列的 inert。 */
function syncDebugInert() {
  const covered = debugState.open && debugDesktop.matches
  for (const node of document.querySelectorAll('.pa-episodes')) node.inert = covered
}
debugDesktop.addEventListener?.('change', syncDebugInert)

/**
 * 重建侧栏行；同一程序对象只建一次。
 * @param {object|null} program - 命令流程序。
 * @returns {void}
 */
function renderDebugRows(program) {
  debugState.program = program ?? null
  debugState.index = -1
  const summary = debugSummary(program?.commands)
  if (summary.rows.length === 0) {
    dom.debugList.replaceChildren(el('li', 'pa-debug-empty',
      program ? '这个章节没有可列出的指令。' : '尚未载入剧情程序。'))
  } else {
    dom.debugList.replaceChildren(...summary.rows.map((row) => {
      const item = el('li')
      const button = el('button', 'pa-debug-row')
      button.type = 'button'
      button.dataset.index = String(row.index)
      const detail = row.speaker ? `${row.speaker}：${row.preview}` : row.preview
      button.setAttribute('aria-label', `跳到指令 ${row.index + 1}，第 ${row.line} 行，${row.op}${detail ? '，' + detail : ''}`)
      const head = el('span', 'pa-debug-line')
      const op = el('span', 'pa-debug-op', row.op || '—')
      op.setAttribute('translate', 'no')
      const src = el('span', 'pa-debug-src', 'L' + row.line)
      src.setAttribute('translate', 'no')
      head.append(op, src)
      if (row.speaker) head.append(el('span', 'pa-debug-speaker', row.speaker))
      const body = el('span', 'pa-debug-body')
      body.append(head, el('span', 'pa-debug-text', row.preview || '（无正文）'))
      button.append(el('span', 'pa-debug-idx', pad4(row.index)), body)
      item.append(button)
      return item
    }))
  }
  dom.debugFoot.hidden = !summary.truncated
  dom.debugFoot.textContent = summary.truncated
    ? `只列出前 ${summary.rows.length} 条指令，共 ${summary.total} 条；更靠后的位置请在剧情中继续播放。`
    : ''
}

/**
 * 更新侧栏头部的指令与对白计数。
 * @param {object[]} commands - 命令流。
 * @param {number} index - 当前命令下标。
 * @param {number} line - 当前对白序号。
 * @returns {void}
 */
function updateDebugMeta(commands, index, line) {
  let text
  if (!debugState.program) {
    text = '尚未载入剧情程序。'
  } else {
    const total = commands.length
    text = index >= 0
      ? `指令 ${pad4(index)} / ${pad4(total)} · 第 ${line + 1} 句`
      : `未开始 · 共 ${pad4(total)} 条指令`
  }
  if (dom.debugMeta.textContent !== text) dom.debugMeta.textContent = text
}

/** @returns {void} 按播放进度高亮当前指令并滚入视野。 */
function syncDebug() {
  if (!debugState.open || !debugState.player) return
  const api = debugState.player
  const program = api.program()
  if (program !== debugState.program) renderDebugRows(program)
  const commands = program?.commands ?? []
  const line = api.engine()?.line ?? -1
  const index = currentDebugIndex(commands, line)
  let rows = null
  let scroll = null
  if (index !== debugState.index) {
    rows = [...dom.debugList.children]
    if (index >= 0 && index < rows.length) {
      const list = dom.debugList
      const listRect = list.getBoundingClientRect()
      const rowRect = rows[index].getBoundingClientRect()
      if (rowRect.top < listRect.top || rowRect.bottom > listRect.bottom) {
        scroll = list.scrollTop + rowRect.top - listRect.top
          - (list.clientHeight - rowRect.height) / 2
      }
    }
  }
  updateDebugMeta(commands, index, line)
  if (!rows) return
  debugState.index = index
  for (let at = 0; at < rows.length; at += 1) {
    const button = rows[at].querySelector('.pa-debug-row')
    if (!button) continue
    const current = at === index
    button.classList.toggle('is-current', current)
    if (current) button.setAttribute('aria-current', 'true')
    else button.removeAttribute('aria-current')
  }
  if (scroll !== null) dom.debugList.scrollTop = Math.max(0, scroll)
}

/**
 * 打开指令检查器并绑定到一个播放器。
 * @param {object} api - `createPlayer` 返回的播放器 API。
 * @param {HTMLElement} trigger - 打开它的工具栏按钮。
 * @returns {void}
 */
function openDebug(api, trigger) {
  if (!DEBUG_ENABLED || !api) return
  debugState.open = true
  debugState.player = api
  debugState.trigger = trigger
  debugState.program = api.program() ?? null
  debugState.index = -1
  renderDebugRows(debugState.program)
  dom.debugPanel.hidden = false
  syncDebugToggles()
  syncDebugInert()
  syncDebug()
  const current = dom.debugList.querySelector('.pa-debug-row.is-current')
    || dom.debugList.querySelector('.pa-debug-row')
  current?.focus({ preventScroll: true })
}

/**
 * 关闭指令检查器。
 * @param {boolean} returnFocus - 是否把焦点还给打开它的按钮。
 * @returns {void}
 */
function closeDebug(returnFocus) {
  if (!debugState.open) return
  debugState.open = false
  dom.debugPanel.hidden = true
  const trigger = debugState.trigger
  debugState.player = null
  debugState.trigger = null
  syncDebugToggles()
  syncDebugInert()
  if (returnFocus && trigger?.isConnected) trigger.focus({ preventScroll: true })
}

/**
 * 切换某个播放器的检查器。
 * @param {object} api - 播放器 API。
 * @param {HTMLElement} trigger - 工具栏按钮。
 * @returns {void}
 */
function toggleDebug(api, trigger) {
  if (debugState.open && debugState.trigger === trigger) closeDebug(true)
  else openDebug(api, trigger)
}

dom.debugClose?.addEventListener('click', () => closeDebug(true))
dom.debugPanel.addEventListener('keydown', (event) => {
  if (event.key !== 'Tab' || !event.shiftKey) return
  const first = dom.debugPanel.querySelector('button:not([disabled])')
  if (!first || document.activeElement !== first) return
  const trigger = debugState.trigger
  if (!trigger?.isConnected) return
  event.preventDefault()
  trigger.focus({ preventScroll: true })
})
dom.debugList.addEventListener('click', (event) => {
  const button = event.target.closest('[data-index]')
  if (!button || !debugState.player) return
  const index = Number(button.dataset.index)
  const target = seekTargetFor(debugState.player.program()?.commands, index)
  if (target === null) {
    showToast('这条指令之后没有对白，无法定位。')
    return
  }
  if (!debugState.player.seek(target)) showToast('当前剧情还不能跳转。')
})
document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape' || !debugState.open) return
  if (layerOpen()) return
  event.preventDefault()
  closeDebug(true)
})

/* ---------------- player ---------------- */
let playerSeq = 0

/** 自动播放时每句读完后额外停留的毫秒数。 */
const AUTO_WAIT = 1400

/**
 * 在宿主里克隆播放器模板并接上事件。
 *
 * 播放内核是 `games/dotabyss/player.js` 里的命令流播放器：它按脚本顺序执行
 * 背景、立绘、相机、转场、音效与对白，并负责等待、异步演出、回看与结束。
 * 这一层只管页面外壳——页眉、控件、进度、缺件提示与章节切换。
 *
 * @param {HTMLElement} host - 播放器宿主。
 * @param {{cover?: boolean, onIndexChange?: (index: number) => void}} [options] - 封面与选中回调。
 * @returns {object} 播放器 API。
 */
function createPlayer(host, { cover: coverEnabled = false, onIndexChange } = {}) {
  const fragment = dom.template.content.cloneNode(true)
  const rootNode = fragment.querySelector('[data-player]')
  const titleId = 'paPlayerTitle-' + (++playerSeq)
  const titleNode = rootNode.querySelector('[data-role="title"]')
  titleNode.id = titleId
  rootNode.setAttribute('aria-labelledby', titleId)
  host.replaceChildren(fragment)

  const q = (role) => rootNode.querySelector(`[data-role="${role}"]`)
  const nodes = {
    stage: q('stage'),
    bg: q('bg'),
    cast: q('cast'),
    cover: q('cover'),
    coverStrata: q('cover-strata'),
    coverLabel: q('cover-label'),
    coverNo: q('cover-no'),
    idle: q('idle'),
    text: q('text'),
    dialogue: q('dialogue'),
    speaker: q('speaker'),
    line: q('line'),
    narration: q('narration'),
    status: q('status'),
    notice: q('notice'),
    tag: q('tag'),
    title: titleNode,
    time: q('time'),
    depth: q('depth'),
    progress: q('progress'),
    track: q('track'),
    clock: q('clock'),
    prev: q('prev'),
    play: q('play'),
    next: q('next'),
    stop: q('stop'),
    smooth: q('smooth'),
    mosaic: q('mosaic'),
    cgscale: q('cgscale'),
    cgreset: q('cgreset'),
    debug: q('debug'),
    fullscreen: q('fullscreen'),
  }
  // 旧事件流的背景与立绘容器不再使用；命令流播放器在同一个舞台里自建图层。
  nodes.bg.hidden = true
  nodes.cast.hidden = true
  nodes.debug.hidden = !DEBUG_ENABLED
  nodes.smooth.setAttribute('aria-pressed', smoothMode ? 'true' : 'false')
  syncMosaicToggles(mosaicScale)
  syncLive2dScaleControls(document, live2dScale)
  const fullscreen = createPlayerFullscreen({
    root: rootNode,
    document,
    body: document.body,
    button: nodes.fullscreen,
  })

  let queue = []
  let index = -1
  let story = null
  let program = null
  let context = null
  let status = 'empty'
  let token = 0
  let failure = ''
  let player = null
  let shown = 0
  let failedAssets = new Set()
  /** 当前播放器建好时的流畅模式档位；与页面值不同就在重播前重挂。 */
  let mountedSmooth = null
  /** 原生对话框不可用的原因；为空表示已启用或尚未读取。 */
  let windowNote = ''
  let live2dNote = ''
  let spineNote = ''
  /** 首次按播放时还没有程序，读取完成后要自动接上。 */
  let startAuto = false
  /** 流畅模式重挂期间忽略重复点击，避免两次销毁/挂载互相踩。 */
  let smoothBusy = false
  /** 进度条拖动中的对白预览；提交前不触碰引擎。 */
  let progressPreview = null
  let progressPointerId = null
  let progressDragging = false

  /** @param {string} message - 状态文本。 @param {string} [tone] - warning/error。 @returns {void} */
  function setStatus(message, tone = '') {
    nodes.status.textContent = message
    nodes.status.hidden = !message
    if (tone) nodes.status.dataset.tone = tone
    else nodes.status.removeAttribute('data-tone')
  }

  /** @returns {boolean} 当前是否满足 `seek()` 的原有就绪条件。 */
  function seekReady() {
    return Boolean(program) && Boolean(player) && !['loading', 'blocked', 'error', 'empty'].includes(status)
  }

  /** @returns {void} 按当前状态更新舞台无障碍名称。 */
  function updateStageLabel() {
    let label = '剧情舞台，尚未选择章节'
    let title = null
    if (story) {
      title = storyTitleResult(story.title || '未命名章节', story.key)
      if (status === 'blocked') label = '无法播放：' + title.text
      else if (status === 'error') label = '播放失败：' + title.text
      else if (status === 'playing') label = '自动播放：' + title.text
      else if (status === 'ended') label = '本章结束：' + title.text
      else label = '推进：' + title.text
    }
    setStoryTitleMetadata(nodes.stage, title || { fallback: false }, label)
    nodes.stage.setAttribute('aria-label', title?.fallback ? `${label}。${STORY_TITLE_FALLBACK_HELP}` : label)
  }

  /** @returns {void} 同步按钮可用状态与标签。 */
  function updateControls() {
    const blocked = status === 'blocked' || status === 'error'
    const ready = Boolean(program) && Boolean(player) && !blocked && status !== 'loading'
    const line = player?.engine.line ?? -1
    nodes.play.disabled = !story || blocked || status === 'loading' || status === 'empty'
    nodes.play.setAttribute('aria-pressed', status === 'playing' ? 'true' : 'false')
    nodes.play.setAttribute('aria-label', status === 'playing'
      ? '暂停自动播放'
      : (status === 'ended' || status === 'stopped' ? '重播' : '自动播放'))
    nodes.stop.disabled = !ready || status === 'stopped'
    nodes.prev.disabled = !ready || line <= 0
    nodes.next.disabled = !ready
    nodes.progress.setAttribute('aria-disabled', seekReady() ? 'false' : 'true')
    nodes.idle.hidden = Boolean(story)
  }

  /** @returns {void} 同步进度条与计数。 */
  function updateProgress() {
    const total = program?.dialogue ?? 0
    const max = Math.max(0, total - 1)
    const previewing = progressPreview !== null && total > 0
    const dialogue = previewing
      ? Math.max(0, Math.min(max, progressPreview))
      : Math.max(0, Math.min(max, shown > 0 ? shown - 1 : 0))
    const count = previewing ? dialogue + 1 : Math.max(0, Math.min(total, shown))
    setBar(nodes.track, total > 0 ? (count / total) * 100 : 0)
    nodes.progress.setAttribute('aria-valuemax', String(max))
    nodes.progress.setAttribute('aria-valuenow', String(dialogue))
    nodes.progress.setAttribute('aria-valuetext', total > 0
      ? (count > 0 ? `第 ${count} 句，共 ${total} 句` : `尚未开始，共 ${total} 句`)
      : '尚未载入剧情')
    nodes.progress.setAttribute('aria-disabled', seekReady() ? 'false' : 'true')
    nodes.clock.textContent = total > 0 ? `${pad3(count)} / ${pad3(total)}` : '— / —'
    if (story) {
      if (!story.playable) nodes.time.textContent = story.blockers.length + ' 项阻断'
      else if (status === 'loading') nodes.time.textContent = '读取中'
      else nodes.time.textContent = total > 0 ? total + ' 段' : '无文本'
    } else {
      nodes.time.textContent = '—'
    }
  }

  /**
   * 把素材缺失、无效跳转、被忽略命令与播放层未实现命令写进舞台提示。
   * 这些提示不阻断播放，但必须让用户看见，不能静默跳过。
   * @returns {void}
   */
  function updateNotice() {
    const parts = []
    if (!program) {
      nodes.notice.hidden = true
      nodes.notice.textContent = ''
      return
    }
    const missingVisual = program.missing.filter((item) => !isAudioMissing(item))
    const missingSound = program.missing.filter(isAudioMissing)
    if (missingVisual.length > 0) {
      const list = missingVisual.slice(0, 4).join('、')
      parts.push('素材未缓存：' + list + (missingVisual.length > 4 ? ' 等' : '') + '（对应画面已跳过）')
    }
    if (missingSound.length > 0) {
      const list = missingSound.slice(0, 4).join('、')
      parts.push('音频未缓存：' + list + (missingSound.length > 4 ? ' 等' : '') + '（对应段落静音）')
    }
    if (failedAssets.size > 0) parts.push('素材加载失败：' + [...failedAssets].slice(0, 4).join('、'))
    if (windowNote) parts.push('原生对话框未启用：' + windowNote + '（已退回简化文本框）')
    if (live2dNote) parts.push('动态 CG 提示：' + live2dNote)
    if (spineNote) parts.push('Spine 角色提示：' + spineNote)
    if (program.warnings.length > 0) parts.push(program.warnings.join('、'))
    if (program.ignored.length > 0) {
      const count = program.ignored.reduce((total, item) => total + item.count, 0)
      const names = program.ignored.slice(0, 3).map((item) => item.command).join('/')
      parts.push('已忽略 ' + count + ' 条表现类命令（' + names + '）')
    }
    const unhandled = player?.unhandledCommands ?? new Map()
    if (unhandled.size > 0) {
      const count = [...unhandled.values()].reduce((total, value) => total + value, 0)
      const names = [...unhandled.keys()].slice(0, 4).join('/')
      parts.push('播放层尚未实现 ' + count + ' 条命令（' + names + '）')
    }
    const missingAudio = player?.missingAudio ?? new Map()
    if (missingAudio.size > 0) {
      const count = [...missingAudio.values()].reduce((total, value) => total + value, 0)
      const names = [...missingAudio.keys()].slice(0, 4).join('/')
      parts.push('音频尚未导出 ' + count + ' 条（' + names + '）')
    }
    if (program.dot_stage) parts.push('像素舞台背景是运行时 3D 场景，离线只还原角色与文本')
    nodes.notice.textContent = parts.join(' · ')
    nodes.notice.hidden = parts.length === 0
  }

  /** @returns {void} 退出影院态并销毁播放内核。 */
  function destroyEngine() {
    fullscreen.exit()
    player?.destroy()
    player = null
  }

  /** @returns {void} 销毁播放内核并清空舞台画面与文本。 */
  function resetVisuals() {
    destroyEngine()
    shown = 0
    progressPreview = null
    progressPointerId = null
    progressDragging = false
    nodes.progress.classList.remove('is-dragging')
    windowNote = ''
    live2dNote = ''
    spineNote = ''
    nodes.text.hidden = true
    nodes.dialogue.hidden = true
    nodes.narration.hidden = true
    nodes.speaker.textContent = ''
    nodes.line.textContent = ''
    nodes.narration.textContent = ''
    nodes.status.hidden = true
    nodes.status.textContent = ''
    nodes.notice.hidden = true
    nodes.notice.textContent = ''
    nodes.depth.hidden = false
    nodes.cover.hidden = !coverEnabled
  }

  /** @returns {void} 把当前章节与单集写进舞台页眉。 */
  function applyContext() {
    if (!context) return
    nodes.tag.textContent = `${context.tagBase} / ${context.unit} ${pad2(index + 1)}`
    nodes.depth.textContent = displayCharacterName(context.depthName || '') || context.depth
    nodes.coverLabel.textContent = context.coverLabel || context.tagBase
    nodes.coverNo.textContent = pad2(context.no ?? index + 1)
    nodes.cover.dataset.seed = String((context.seed ?? 0) % 4)
    nodes.cover.dataset.tone = context.tone || 'violet'
    const title = story ? storyTitleResult(story.title || '', story.key) : null
    nodes.title.textContent = title?.text ?? '未选择章节'
    setStoryTitleMetadata(nodes.title, title || { fallback: false })
  }

  /**
   * 记住当前这一集在播放时缺件，供「补全资源」重新提交。
   *
   * 目录把这一集标为可播放、`missing` 为空时，`storyCompletionKeys` 不会选它；
   * 运行期真正取不到文件（404）才是唯一证据，所以这里按当前集补进
   * {@link brokenStoryKeys}。没有模型或素材的提示只是提示，不阻断文字播放。
   *
   * @returns {void}
   */
  function markBrokenStory() {
    if (typeof story?.key === 'string' && story.key) brokenStoryKeys.add(story.key)
  }

  /**
   * 预加载整章已缓存的图片；单张失败只记进提示，不阻断文字播放。
   * @param {string[]} urls - 同源图片地址。
   * @returns {Promise<void>} 全部尝试完成。
   */
  async function preload(urls) {
    const failed = []
    await Promise.all(urls.map((url) => new Promise((resolve) => {
      const image = new Image()
      image.onload = () => resolve()
      image.onerror = () => {
        failed.push(url)
        resolve()
      }
      image.src = url
    })))
    for (const url of failed) failedAssets.add(url)
    if (failed.length) markBrokenStory()
  }

  /**
   * 按当前档位建播放内核；流畅模式取最新的页面值。
   * @param {object} loaded - 已读取的剧情程序。
   * @returns {DotabyssPlayer} 播放器。
   */
  function mountPlayer(loaded) {
    mountedSmooth = smoothMode
    const mounted = new DotabyssPlayer({
      host: nodes.stage,
      nodes,
      program: loaded,
      story,
      translateName: displayCharacterName,
      translateStoryText: (text) => displayNovelText(text, story?.key || ''),
      translateStoryTitle: (title) => displayNovelTitle(title, story?.key || ''),
      assetBase: library.assetBase,
      sceneBase: derivedBase(library.root, library.generation),
      windowPath: library.ui,
      nativeWindow: prefersNativeWindow(window.innerWidth),
      live2d: library.live2d,
      smooth: smoothMode,
      mosaicScale,
      live2dScale,
      onLine: () => syncFromPlayer(),
      onEnd: () => endPlayback(),
      onError: (error) => fail(error),
      onUnhandled: () => updateNotice(),
      onMissingAudio: () => updateNotice(),
      onWindowNotice: (reason) => {
        windowNote = reason
        updateNotice()
      },
      onLive2dNotice: (reason) => {
        live2dNote = reason
        // 404 说明目录和索引都认为素材已下载，实际文件却不在；记住这一集，
        // 让「补全资源」能带上 repair_missing 重新提交，而不是只显示提示。
        if (/HTTP 404/u.test(String(reason ?? ''))) markBrokenStory()
        updateNotice()
      },
    })
    mounted.onSpineNotice = (reason) => {
      spineNote = String(reason ?? '')
      updateNotice()
    }
    // 详情页的播放器是后挂的，按钮状态要在挂载后补同步一次。
    syncMosaicToggles(mosaicScale)
    return mounted
  }

  /** @returns {void} 从播放内核同步进度、封面与提示。 */
  function syncFromPlayer() {
    if (!player) return
    const line = player.engine.line
    shown = Math.max(0, line + 1)
    nodes.cover.hidden = true
    if (line >= 0) {
      nodes.depth.hidden = true
    }
    updateProgress()
    updateNotice()
    updateControls()
    updateStageLabel()
    syncDebug()
  }

  /** @returns {void} 本章播放结束。 */
  function endPlayback() {
    player?.setAuto(false)
    status = 'ended'
    shown = program?.dialogue ?? 0
    nodes.text.hidden = true
    nodes.dialogue.hidden = true
    nodes.narration.hidden = true
    setStatus('本章结束。可以重播，或从左侧选择其他章节。')
    updateProgress()
    updateControls()
    updateStageLabel()
    if (pendingCatalogRefresh) resumePendingCatalogRefresh()
  }

  function requestNovelTranslation(key, series = '') {
    if (!translationState.enabled || typeof key !== 'string' || !key) return
    const variant = translationState.variant
    void novelTranslations.load({ key, series }, variant).then(() => {
      if (translationState.enabled && translationState.variant === variant && api.currentStoryKey?.() === key) {
        api.refreshTranslations()
      }
    })
  }

  /** @param {unknown} error - 播放中止原因。 @returns {void} */
  function fail(error) {
    startAuto = false
    if (player) {
      player.setAuto(false)
      player.stop()
    }
    status = 'error'
    failure = errorMessage(error)
    // 404 说明目录认为可播放、实际文件却不在:记住这一集,让「补全资源」
    // 能把它重新提交下载,而不是只能一直看这条错误。
    const broken = /HTTP 404/u.test(failure) && typeof story?.key === 'string' && Boolean(story.key)
    if (broken) brokenStoryKeys.add(story.key)
    setStatus('播放中止：' + failure + (broken ? '。可用「补全资源」重新下载本集。' : ''), 'error')
    updateControls()
    updateStageLabel()
  }

  /** @returns {Promise<void>} 从第一句重新播放。 */
  async function restart() {
    if (!player) return
    if (mountedSmooth !== smoothMode) {
      destroyEngine()
      player = mountPlayer(program)
    }
    status = 'ready'
    setStatus('')
    shown = 0
    nodes.cover.hidden = !coverEnabled
    await player.start()
    // 能正常起播就说明这一集的资源已经在位,不再占用补全名额。
    if (typeof story?.key === 'string') brokenStoryKeys.delete(story.key)
    updateProgress()
    updateControls()
    updateStageLabel()
  }

  /** @returns {void} 开始或暂停自动播放；没有程序时先读取。 */
  function play() {
    if (story && !story.playable) {
      showToast(storyBlockReason(story))
      return
    }
    if (!story) return
    if (status === 'loading') {
      showToast('剧情程序仍在读取。')
      return
    }
    if (status === 'error') {
      showToast('剧情程序读取失败：' + failure)
      return
    }
    if (status === 'blocked') {
      showToast(storyBlockReason(story))
      return
    }
    if (!program || !player) {
      startAuto = true
      void loadStory()
      return
    }
    if (status === 'playing') {
      player.setAuto(false)
      status = 'ready'
      setStatus('已暂停。')
      updateControls()
      updateStageLabel()
      return
    }
    if (status === 'ended' || status === 'stopped') {
      void restart().then(() => {
        player?.setAuto(true)
        status = 'playing'
        updateControls()
        updateStageLabel()
      })
      return
    }
    player.setAuto(true)
    status = 'playing'
    setStatus('')
    updateControls()
    updateStageLabel()
  }

  /** @returns {void} 手动推进一段文本；自动播放时重置计时。 */
  function advance() {
    if (!story) return
    if (status === 'loading' || status === 'blocked' || status === 'error' || status === 'empty') return
    if (!program || !player) {
      startAuto = false
      void loadStory()
      return
    }
    if (status === 'ended' || status === 'stopped') {
      void restart()
      return
    }
    player.advance()
    if (status === 'playing') player.setAuto(true)
  }

  /** @returns {void} 回退一段文本；自动播放中回退会先暂停。 */
  function back() {
    if (!program || !player) return
    if (['loading', 'blocked', 'error', 'empty', 'stopped'].includes(status)) return
    if (player.engine.line <= 0) return
    if (status === 'playing') {
      player.setAuto(false)
      status = 'ready'
      updateControls()
    }
    setStatus('')
    void player.previous()
  }

  /**
   * 跳到指定对白；参数是 `engine.seek()` 的对白序号，不是命令下标。
   * @param {number} dialogue - 对白序号。
   * @returns {boolean} 接受跳转时为 true。
   */
  function seek(dialogue) {
    if (!seekReady()) return false
    if (!Number.isInteger(dialogue) || dialogue < 0) return false
    startAuto = false
    const wasPlaying = status === 'playing'
    if (!wasPlaying) player.setAuto(false)
    status = wasPlaying ? 'playing' : 'ready'
    setStatus('')
    void player.engine.seek(dialogue)
    return true
  }

  /**
   * 切换流畅模式：写入设置、同步所有开关，并重挂当前播放器让新档位生效。
   * @returns {Promise<void>}
   */
  async function toggleSmooth() {
    if (smoothBusy) return
    smoothMode = !smoothMode
    const saved = writeSmoothMode(smoothMode)
    syncSmoothToggles(smoothMode)
    const deferred = Boolean(player && program) && (status === 'ended' || status === 'stopped')
    const note = smoothMode ? '流畅模式已开启。' : '流畅模式已关闭。'
    const suffix = deferred ? '重播时生效。' : ''
    showToast((saved ? note : note + '本地存储不可用，设置只在本次浏览有效。') + suffix)
    if (!player || !program) return
    if (status !== 'ready' && status !== 'playing') return
    smoothBusy = true
    const line = player.engine.line
    const wasPlaying = status === 'playing'
    const mine = ++token
    destroyEngine()
    player = mountPlayer(program)
    status = 'ready'
    setStatus('')
    try {
      await player.start({ line: Math.max(0, line) })
      if (mine !== token) return
      if (wasPlaying) {
        player.setAuto(true)
        status = 'playing'
      }
      updateProgress()
      updateNotice()
      updateControls()
      updateStageLabel()
      syncDebug()
    } catch (error) {
      if (mine === token) fail(error)
    } finally {
      smoothBusy = false
    }
  }

  /**
   * 在 1.0 / 0.5 / 0.25 三档间循环，写入设置并热切当前播放器。
   * @returns {void}
   */
  function cycleMosaic() {
    const index = MOSAIC_LEVELS.indexOf(mosaicScale)
    mosaicScale = MOSAIC_LEVELS[(index + 1) % MOSAIC_LEVELS.length]
    const saved = writeMosaicScale(mosaicScale)
    syncMosaicToggles(mosaicScale)
    player?.setMosaicScale(mosaicScale)
    const note = '马赛克强度：' + (mosaicScale === 1 ? '标准 1.0 倍'
      : mosaicScale === 0.5 ? '弱码 0.5 倍'
        : mosaicScale === 0.25 ? '更弱 0.25 倍' : '去码') + '。'
    showToast(saved ? note : note + '本地存储不可用，设置只在本次浏览有效。')
  }

  /** @returns {void} 停止并清空舞台，保留已加载的程序供重播。 */
  function stop() {
    token += 1
    startAuto = false
    player?.stop()
    status = 'stopped'
    shown = 0
    if (player) {
      player.back.hidden = true
      player.back.removeAttribute('src')
    }
    nodes.cover.hidden = !coverEnabled
    nodes.depth.hidden = false
    setStatus('已停止。按播放从头开始。')
    updateProgress()
    updateControls()
    updateStageLabel()
    if (pendingCatalogRefresh) resumePendingCatalogRefresh()
  }

  /** @returns {Promise<void>} 读取并预检当前章节。 */
  async function loadStory() {
    const current = story
    const mine = ++token
    resetVisuals()
    program = null
    failure = ''
    failedAssets = new Set()
    syncDebug()
    applyContext()
    if (!current) {
      status = 'empty'
      startAuto = false
      setStatus('')
      nodes.title.textContent = '未选择章节'
      updateControls()
      updateProgress()
      updateStageLabel()
      return
    }
    if (!current.playable) {
      status = 'blocked'
      startAuto = false
      setStatus(storyBlockReason(current), 'warning')
      updateControls()
      updateProgress()
      updateStageLabel()
      return
    }
    requestNovelTranslation(current.key, current.series)
    status = 'loading'
    nodes.time.textContent = '读取中'
    setStatus('读取剧情程序…')
    updateControls()
    updateStageLabel()
    try {
      const loaded = await loadDotabyssProgram({
        libraryRoot: library.root,
        generation: library.generation,
        source: library.source,
        storyKey: current.key,
        programPath: current.program_path,
      })
      if (mine !== token) return
      if (loaded.version !== 2) {
        throw new Error('剧情程序仍是旧版事件流；请重新生成派生目录后再播放')
      }
      const urls = programAssetUrls(library.index, library.assetBase, loaded)
      await preload(urls)
      if (mine !== token) return
      program = loaded
      shown = 0
      player = mountPlayer(loaded)
      syncDebug()
      nodes.cover.hidden = true
      status = 'ready'
      setStatus('')
      updateNotice()
      updateProgress()
      updateControls()
      updateStageLabel()
      await player.start()
      if (mine !== token) return
      if (startAuto) {
        startAuto = false
        player.setAuto(true)
        status = 'playing'
        updateControls()
        updateStageLabel()
      }
    } catch (error) {
      if (mine !== token) return
      fail(error)
    }
  }

  /** @param {number} target - 队列下标。 @returns {void} */
  function select(target) {
    const next = queue[target]
    if (!next) return
    if (story && story.key === next.key && !['error', 'empty', 'stopped'].includes(status)) {
      index = target
      applyContext()
      if (onIndexChange) onIndexChange(index)
      return
    }
    index = target
    story = next
    applyContext()
    if (onIndexChange) onIndexChange(index)
    void loadStory()
  }

  nodes.stage.addEventListener('click', () => {
    if (!story) return
    if (status === 'blocked') {
      showToast(storyBlockReason(story))
      return
    }
    if (status === 'error') {
      showToast('剧情程序读取失败：' + failure)
      return
    }
    if (status === 'loading') {
      showToast('剧情程序仍在读取。')
      return
    }
    advance()
  })
  const hold = new HoldForward(nodes.stage, {
    canStart: (event) => {
      if (!player || (status !== 'playing' && status !== 'ready')) return false
      if (player.engine.ended || player.ui?.modal || !player.windowVisible) return false
      const hit = event.target?.closest?.('button,input,[role="button"],.dotabyss-native-popup')
      if (hit && hit !== nodes.stage) return false
      const rect = player.window?.layer?.getBoundingClientRect?.()
      if (!rect) return true
      return event.clientX >= rect.left && event.clientX <= rect.right
        && event.clientY >= rect.top && event.clientY <= rect.bottom
    },
    onChange: (active) => {
      player?.setFastForward(active)
      nodes.stage.classList.toggle('is-holding', active)
    },
    onAdvance: () => {
      if (!player || player.engine.ended || player.ui?.modal) {
        hold.stop()
        return
      }
      player.advance()
    },
  })
  nodes.prev.addEventListener('click', back)
  nodes.next.addEventListener('click', advance)
  nodes.play.addEventListener('click', play)
  nodes.stop.addEventListener('click', stop)
  nodes.progress.addEventListener('pointerdown', (event) => {
    if (!seekReady()) return
    const target = progressDialogueAt(nodes.progress, event.clientX, program?.dialogue ?? 0)
    if (target === null) return
    progressDragging = true
    progressPointerId = event.pointerId
    progressPreview = target
    nodes.progress.classList.add('is-dragging')
    nodes.progress.focus({ preventScroll: true })
    nodes.progress.setPointerCapture?.(event.pointerId)
    event.preventDefault()
    updateProgress()
  })
  nodes.progress.addEventListener('pointermove', (event) => {
    if (!progressDragging || event.pointerId !== progressPointerId) return
    const target = progressDialogueAt(nodes.progress, event.clientX, program?.dialogue ?? 0)
    if (target === null) return
    event.preventDefault()
    progressPreview = target
    updateProgress()
  })
  const cancelProgress = (event) => {
    if (!progressDragging || event.pointerId !== progressPointerId) return
    progressDragging = false
    progressPointerId = null
    progressPreview = null
    nodes.progress.classList.remove('is-dragging')
    updateProgress()
  }
  nodes.progress.addEventListener('pointercancel', cancelProgress)
  nodes.progress.addEventListener('lostpointercapture', () => {
    if (progressDragging) cancelProgress({ pointerId: progressPointerId })
  })
  nodes.progress.addEventListener('pointerup', (event) => {
    if (!progressDragging || event.pointerId !== progressPointerId) return
    event.preventDefault()
    const target = progressPreview
    progressDragging = false
    progressPointerId = null
    progressPreview = null
    nodes.progress.classList.remove('is-dragging')
    if (nodes.progress.hasPointerCapture?.(event.pointerId)) nodes.progress.releasePointerCapture(event.pointerId)
    if (target !== null && !seek(target)) updateProgress()
  })
  nodes.progress.addEventListener('keydown', (event) => {
    if (!seekReady()) return
    const total = program?.dialogue ?? 0
    if (!(total > 0)) return
    const current = Math.max(0, Math.min(total - 1, player?.engine?.line ?? 0))
    let target = null
    if (event.key === 'ArrowLeft') target = Math.max(0, current - 1)
    else if (event.key === 'ArrowRight') target = Math.min(total - 1, current + 1)
    else if (event.key === 'Home') target = 0
    else if (event.key === 'End') target = total - 1
    if (target === null) return
    event.preventDefault()
    if (target !== current && !seek(target)) updateProgress()
  })
  nodes.fullscreen.addEventListener('click', () => { void fullscreen.toggle() })

  /**
   * 换一组单集。
   * @param {object[]} stories - 章节内的剧情。
   * @param {number} start - 起始下标。
   * @param {object} nextContext - 页眉坐标。
   * @param {{autoplay?: boolean}} [options] - `autoplay` 为 false 时只准备队列，
   *   等用户点单集再起播；缺省 true。
   * @returns {void}
   */
  function setQueue(stories, start, nextContext, { autoplay = true } = {}) {
    queue = stories
    context = nextContext
    const target = Math.max(0, Math.min(stories.length - 1, start))
    index = -1
    story = null
    startAuto = false
    if (stories.length === 0) {
      token += 1
      resetVisuals()
      program = null
      status = 'empty'
      setStatus('')
      nodes.title.textContent = '未选择章节'
      updateControls()
      updateProgress()
      updateStageLabel()
      return
    }
    if (!autoplay) {
      // 只排队不起播：进入剧情标签时先让用户挑一集，不默认播放第一集。
      token += 1
      resetVisuals()
      program = null
      status = 'empty'
      setStatus('从右侧列表选择一段剧情开始播放。')
      nodes.title.textContent = '未选择章节'
      updateControls()
      updateProgress()
      updateStageLabel()
      return
    }
    select(target)
  }

  const api = {
    root: rootNode,
    setQueue,
    select,
    step: (delta) => { if (delta < 0) back(); else advance() },
    play,
    stop,
    seek,
    engine: () => player?.engine ?? null,
    program: () => program,
    isPlaying: () => status === 'playing',
    /** 播放器占用中：正在播放、暂停在某一集或正在读取。软刷新会重建队列，必须避开这些状态。 */
    isBusy: () => status === 'playing' || status === 'ready' || status === 'loading',
    currentIndex: () => index,
    currentStoryKey: () => story?.key ?? '',
    currentStorySeries: () => story?.series ?? '',
    refreshTranslations() {
      applyContext()
      updateStageLabel()
      player?.refreshTranslation()
    },
    exitFullscreen: () => fullscreen.exit(),
    destroy() {
      token += 1
      startAuto = false
      hold.destroy()
      fullscreen.destroy()
      destroyEngine()
    },
  }

  nodes.smooth.addEventListener('click', () => { void toggleSmooth() })
  nodes.mosaic.addEventListener('click', () => cycleMosaic())
  nodes.cgscale?.addEventListener('input', () => {
    live2dScale = Math.min(2, Math.max(0.5, Number(nodes.cgscale.value) || 1))
    syncLive2dScaleControls(document, live2dScale)
    player?.setLive2dScale(live2dScale)
    writeLive2dScale(live2dScale)
  })
  nodes.cgreset?.addEventListener('click', () => resetLive2dScaleControls(document))
  nodes.debug.addEventListener('click', () => toggleDebug(api, nodes.debug))

  return api
}

/* ---------------- story rendering ---------------- */
/** @param {number} index - 章节下标。 @param {number} chapterNo - 展示编号。 @returns {{tagBase:string, unit:string, depth:string, no:number, seed:number, tone:string}} */
function chapterContext(index, chapterNo) {
  return {
    tagBase: 'CH ' + pad2(chapterNo),
    unit: 'EP',
    depth: 'CH ' + pad2(chapterNo),
    no: chapterNo,
    seed: index % 4,
    tone: TONES[index % TONES.length],
  }
}

/** @param {number} index - 支线下标。 @returns {object} 页眉坐标。 */
function sideContext(index) {
  return {
    tagBase: 'SIDE ' + pad2(index + 1),
    unit: 'EP',
    depth: 'SIDE ' + pad2(index + 1),
    no: index + 1,
    seed: index % 4,
    tone: TONES[index % TONES.length],
    coverLabel: 'SIDE ' + pad2(index + 1),
  }
}

/** @returns {object} 当前剧情的页眉坐标。 */
function storyContext() {
  return storyState.arc === 'side'
    ? sideContext(storyState.chapter)
    : chapterContext(storyState.chapter, storyState.chapter + 1)
}

/** @param {'main'|'side'} arc - 剧情分类。 @returns {string} 分类名。 */
function arcLabel(arc) {
  return arc === 'side' ? '支线' : '主线'
}

/** @returns {object[]} 当前分类的章节。 */
function currentChapters() {
  return (archive && archive[storyState.arc]) || []
}

/** @returns {void} 同步所有主线/支线切换按钮。 */
function syncArcButtons() {
  for (const button of document.querySelectorAll('[data-pa-arc]')) {
    button.setAttribute('aria-pressed', button.dataset.paArc === storyState.arc ? 'true' : 'false')
  }
}

/**
 * 生成章节行。
 * @param {object} chapter - 分组。
 * @param {number} index - 下标。
 * @param {boolean} active - 是否选中。
 * @param {'main'|'side'} arc - 分类。
 * @returns {HTMLLIElement} 列表项。
 */
function chapterRow(chapter, index, active, arc) {
  const item = el('li')
  const button = el('button', 'pa-chapter' + (active ? ' is-active' : ''))
  button.type = 'button'
  button.dataset.chapter = String(index)
  button.setAttribute('aria-pressed', active ? 'true' : 'false')
  const side = arc === 'side'
  const depth = side ? 'S' + pad2(index + 1) : pad2(index + 1)
  const label = side ? 'SIDE ' + pad2(index + 1) : 'CH ' + pad2(index + 1)
  button.append(el('span', 'pa-ch-tick'), el('span', 'pa-ch-depth', depth))
  const main = el('span', 'pa-ch-main')
  const line = el('span', 'pa-ch-line')
  const title = storyTitleResult(chapter.title || '未命名章节', chapter.stories?.[0]?.key || '')
  const titleNode = el('span', 'pa-ch-name', title.text)
  setStoryTitleMetadata(titleNode, title)
  setStoryTitleMetadata(button, title, label + ' · ' + title.text)
  line.append(el('span', 'pa-ch-no', label), titleNode)
  const meta = el('span', 'pa-ch-meta', `${chapter.stories.length} 集 · 可播放 ${chapter.playable}`)
  const bar = el('span', 'pa-ch-bar')
  bar.setAttribute('aria-hidden', 'true')
  const fill = el('i')
  setBar(fill, chapter.stories.length ? (chapter.playable / chapter.stories.length) * 100 : 0)
  bar.append(fill)
  main.append(line, meta, bar)
  button.append(main)
  item.append(button)
  return item
}

/**
 * 生成单集行。
 *
 * R18 行带封面：编号挪进封面左下角，行内多一列缩略图（参考 TSKX 的剧集行）。
 * 封面本身由 {@link StoryCoverRenderer} 异步补上，槽位先占位，渲染失败时只剩编号。
 *
 * @param {object} story - 剧情。
 * @param {number} index - 队列下标。
 * @param {boolean} active - 是否选中。
 * @param {string} [unit] - 行首单位。
 * @param {{cover?: string}} [options] - 封面模型 id。
 * @returns {HTMLLIElement} 列表项。
 */
function episodeRow(story, index, active, unit = 'EP', { cover = '' } = {}) {
  const item = el('li')
  const row = el('div', 'pa-ep-row')
  const button = el('button', 'pa-ep' + (active ? ' is-active' : '') + (story.playable ? '' : ' is-blocked') + (cover ? ' has-cover' : ''))
  button.type = 'button'
  button.dataset.episode = String(index)
  button.dataset.storyKey = String(story.key || '')
  button.setAttribute('aria-pressed', active ? 'true' : 'false')
  const notices = [...story.blockers, ...story.missing, ...story.warnings]
  if (notices.length > 0) button.title = notices.join('；')
  const body = el('span', 'pa-ep-body')
  const titleResult = storyTitleResult(story.title || '未命名章节', story.key)
  const title = el('span', 'pa-ep-title', titleResult.text)
  setStoryTitleMetadata(title, titleResult)
  setStoryTitleMetadata(button, titleResult, false)
  if (isR18Story(story)) {
    const badge = el('span', 'pa-ep-r18', 'R18')
    badge.setAttribute('translate', 'no')
    title.append(badge)
  }
  body.append(title)
  const missingAudio = story.missing.filter(isAudioMissing)
  const missingOther = story.missing.filter((item) => !isAudioMissing(item))
  const meta = story.playable
    ? (missingOther.length > 0
      ? '可播放 · 缺 ' + missingOther.length + ' 项素材'
      : (missingAudio.length > 0 ? '可播放 · 音频未缓存 ' + missingAudio.length + ' 项' : '可播放'))
    : '受阻 · ' + story.blockers.length + ' 项'
  const part = story.parts > 1 ? '第 ' + story.part + '/' + story.parts + ' 话' : ''
  body.append(el('span', 'pa-ep-meta', part ? meta + ' · ' + part : meta))
  const state = el('span', 'pa-ep-state', story.playable ? '可播放' : '受阻')
  state.dataset.state = story.playable ? 'ok' : 'blocked'
  if (cover) {
    const slot = el('span', 'pa-ep-cover')
    slot.dataset.coverModel = cover
    slot.setAttribute('data-r18-cover', '')
    slot.setAttribute('aria-hidden', 'true')
    slot.append(el('span', 'pa-ep-cover-no', pad2(index + 1)))
    button.append(slot)
  } else {
    button.append(el('span', 'pa-ep-no', unit + ' ' + pad2(index + 1)))
  }
  button.append(body, state)
  const download = el('button', 'pa-ep-download-story')
  download.type = 'button'
  download.dataset.paDownloadStory = 'true'
  download.dataset.storyKey = String(story.key || '')
  download.dataset.storyTitle = titleResult.text || '本集剧情'
  download.dataset.storyTitleFallback = String(titleResult.fallback)
  const downloadState = episodeDownloadState(story, titleResult.text || '本集剧情')
  download.hidden = !isLocal || downloadState.hidden
  download.disabled = downloadState.disabled
  download.title = downloadState.title
  setStoryTitleMetadata(download, titleResult, downloadState.ariaLabel)
  download.setAttribute('aria-label', titleResult.fallback
    ? downloadState.ariaLabel + '。' + STORY_TITLE_FALLBACK_HELP
    : downloadState.ariaLabel)
  download.append(downloadIcon())
  const remove = el('button', 'pa-ep-delete')
  remove.type = 'button'
  remove.dataset.paDeleteStory = 'true'
  remove.dataset.storyKey = String(story.key || '')
  remove.dataset.storyTitle = titleResult.text || '本集剧情'
  remove.dataset.storyTitleFallback = String(titleResult.fallback)
  remove.hidden = !isLocal || !story.key
  remove.title = '删除本集资源'
  const removeLabel = '删除「' + (titleResult.text || '本集剧情') + '」的剧情资源'
  setStoryTitleMetadata(remove, titleResult, removeLabel)
  remove.setAttribute('aria-label', titleResult.fallback
    ? removeLabel + '。' + STORY_TITLE_FALLBACK_HELP
    : removeLabel)
  remove.setAttribute('aria-haspopup', 'dialog')
  remove.setAttribute('aria-controls', 'paDeleteSheet')
  remove.setAttribute('aria-expanded', 'false')
  remove.append(deleteIcon())
  row.dataset.hasDelete = String(!remove.hidden)
  row.dataset.hasDownload = String(!download.hidden)
  row.append(button, download, remove)
  item.append(row)
  return item
}

/** @returns {SVGElement} 单集下载按钮使用的图标。 */
function downloadIcon() {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('viewBox', '0 0 20 20')
  svg.setAttribute('fill', 'none')
  svg.setAttribute('stroke', 'currentColor')
  svg.setAttribute('stroke-width', '1.5')
  svg.setAttribute('stroke-linecap', 'round')
  svg.setAttribute('stroke-linejoin', 'round')
  svg.setAttribute('aria-hidden', 'true')
  const arrow = document.createElementNS('http://www.w3.org/2000/svg', 'path')
  arrow.setAttribute('d', 'M10 3.5v9m0 0 3.5-3.5M10 12.5 6.5 9M4 14.5v2h12v-2')
  svg.append(arrow)
  return svg
}

/** @returns {SVGElement} 单集删除按钮使用的图标。 */
function deleteIcon() {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('viewBox', '0 0 20 20')
  svg.setAttribute('fill', 'none')
  svg.setAttribute('stroke', 'currentColor')
  svg.setAttribute('stroke-width', '1.5')
  svg.setAttribute('stroke-linecap', 'round')
  svg.setAttribute('stroke-linejoin', 'round')
  svg.setAttribute('aria-hidden', 'true')
  const bin = document.createElementNS('http://www.w3.org/2000/svg', 'path')
  bin.setAttribute('d', 'M4.5 6h11M8 6V4.2h4V6m2.8 0-.7 10H5.9L5.2 6m3 3v4m3.6-4v4')
  svg.append(bin)
  return svg
}

/** @param {HTMLElement} list - 单集容器。 @param {number} active - 选中下标。 @returns {void} */
function markEpisode(list, active) {
  for (const button of list.querySelectorAll('[data-episode]')) {
    const selected = Number(button.dataset.episode) === active
    button.classList.toggle('is-active', selected)
    button.setAttribute('aria-pressed', selected ? 'true' : 'false')
  }
}

/**
 * 按搜索词过滤章节，保留原始下标。
 * @param {object[]} chapters - 当前分类的全部章节。
 * @returns {{chapter: object, index: number}[]} 过滤后的条目。
 */
function filteredChapterEntries(chapters) {
  const q = normalize(storyState.search)
  return chapters
    .map((chapter, index) => ({ chapter, index }))
    .filter(({ chapter }) => {
      if (!q) return true
      const key = chapter.stories?.[0]?.key || ''
      return normalize(chapter.title + ' ' + displayStoryTitle(chapter.title, key)).includes(q)
    })
}

/**
 * 把章节列表翻到指定页；只重画左栏，不重置播放器。
 * @param {number} page - 目标页码。
 * @returns {void}
 */
function moveChapterPage(page) {
  const data = pageSlice(filteredChapterEntries(currentChapters()), page, STORY_CHAPTER_PAGE_SIZE)
  if (data.page === storyState.chapterPage) return
  storyState.chapterPage = data.page
  renderChapterList()
  dom.chapterPagination.querySelector('button[data-page="' + data.page + '"]')?.focus({ preventScroll: true })
}

/**
 * 把单集列表翻到指定页；不改变当前播放的单集。
 * @param {number} page - 目标页码。
 * @returns {void}
 */
function moveEpisodePage(page) {
  const chapter = currentChapters()[storyState.chapter]
  if (!chapter) return
  const data = pageSlice(chapter.stories, page, STORY_EPISODE_PAGE_SIZE)
  if (data.page === storyState.episodePage) return
  storyState.episodePage = data.page
  renderEpisodes(chapter, storyState.episode)
  dom.storyEpPagination.querySelector('button[data-page="' + data.page + '"]')?.focus({ preventScroll: true })
}

/**
 * 画一组固定槽位页码；上一页与下一页也在里面。
 * @param {HTMLElement} nav - 分页容器。
 * @param {{page: number, totalPages: number}} data - `pageSlice` 的结果。
 * @param {(page: number) => void} onPage - 翻页回调。
 * @returns {void}
 */
function renderPagination(nav, data, onPage) {
  nav.textContent = ''
  nav.hidden = data.totalPages <= 1
  if (nav.hidden) return
  const addButton = (label, target, ariaLabel, disabled, current) => {
    const button = el('button', '', label)
    button.type = 'button'
    button.dataset.page = String(target)
    button.setAttribute('aria-label', ariaLabel)
    button.title = ariaLabel
    if (disabled) button.disabled = true
    if (current) button.setAttribute('aria-current', 'page')
    button.addEventListener('click', () => onPage(target))
    nav.append(button)
  }
  addButton('‹', data.page - 1, '上一页', data.page <= 1, false)
  for (const slot of paginationSlots(data.page, data.totalPages)) {
    if (slot === PAGE_GAP) {
      const gap = el('span', 'pa-pagination-gap', '…')
      gap.setAttribute('aria-hidden', 'true')
      nav.append(gap)
      continue
    }
    addButton(String(slot), slot, '第 ' + slot + ' 页', false, slot === data.page)
  }
  addButton('›', data.page + 1, '下一页', data.page >= data.totalPages, false)
}

/** @returns {void} 渲染章节栏。 */
function renderChapterList() {
  const chapters = currentChapters()
  const q = normalize(storyState.search)
  const entries = filteredChapterEntries(chapters)
  const data = pageSlice(entries, storyState.chapterPage, STORY_CHAPTER_PAGE_SIZE)
  storyState.chapterPage = data.page
  if (data.items.length === 0) {
    renderEmpty(dom.chapterList, q ? '没有匹配的章节。' : `本机目录没有${arcLabel(storyState.arc)}剧情。`)
    dom.chapterFoot.textContent = q ? `0 / ${chapters.length} 章` : '共 0 章'
    renderPagination(dom.chapterPagination, data, moveChapterPage)
    return
  }
  dom.chapterList.replaceChildren(...data.items.map(({ chapter, index }) => (
    chapterRow(chapter, index, index === storyState.chapter, storyState.arc)
  )))
  const range = `${data.start + 1}–${data.end}`
  dom.chapterFoot.textContent = q
    ? `${entries.length} / ${chapters.length} 章 · 显示 ${range}`
    : `共 ${chapters.length} 章 · 显示 ${range}`
  renderPagination(dom.chapterPagination, data, moveChapterPage)
}

/**
 * @param {object} chapter - 当前章节。
 * @param {number} active - 选中单集。
 * @returns {void}
 */
function renderEpisodes(chapter, active) {
  const side = storyState.arc === 'side'
  const label = (side ? 'SIDE ' : 'CH ') + pad2(storyState.chapter + 1)
  const hasStoryKey = chapter.stories.some((story) => story.key)
  dom.chapterDownload.hidden = !isLocal || !hasStoryKey || chapter.playable >= chapter.stories.length
  dom.chapterComplete.hidden = !isLocal
  dom.chapterRepair.hidden = !isLocal
  const title = chapterTitleResult(chapter)
  const heading = label + ' · ' + title.text
  dom.storyEpHead.textContent = heading
  setStoryTitleMetadata(dom.storyEpHead, title, heading)
  dom.storyEpSub.textContent = `${chapter.stories.length} 集 · 可播放 ${chapter.playable}`
  dom.storyEpCount.textContent = chapter.stories.length + ' 集'
  if (chapter.stories.length === 0) {
    storyState.episodePage = 1
    renderEmpty(dom.storyEpList, '本章没有可列出的单集。')
    renderPagination(dom.storyEpPagination, { page: 1, totalPages: 1 }, moveEpisodePage)
    return
  }
  const data = pageSlice(chapter.stories, storyState.episodePage, STORY_EPISODE_PAGE_SIZE)
  storyState.episodePage = data.page
  dom.storyEpList.replaceChildren(...data.items.map((story, offset) => {
    const index = data.start + offset
    return episodeRow(story, index, index === active)
  }))
  renderPagination(dom.storyEpPagination, data, moveEpisodePage)
}

/** @param {object|null} chapter - 当前章节。 @returns {void} */
function updatePicker(chapter) {
  dom.pickerKicker.textContent = arcLabel(storyState.arc)
  if (chapter) {
    const title = chapterTitleResult(chapter)
    const heading = (storyState.arc === 'side' ? 'SIDE ' : 'CH ') + pad2(storyState.chapter + 1) + ' · ' + title.text
    const label = '选择剧情章节，当前为' + arcLabel(storyState.arc)
    dom.pickerValue.textContent = heading
    setStoryTitleMetadata(dom.chapterPicker, title, label + '，' + heading)
    dom.chapterPicker.setAttribute('aria-label', title.fallback
      ? label + '，' + heading + '。' + STORY_TITLE_FALLBACK_HELP
      : label)
  } else {
    dom.pickerValue.textContent = '没有章节'
    setStoryTitleMetadata(dom.chapterPicker, { fallback: false })
    dom.chapterPicker.setAttribute('aria-label', '选择剧情章节，当前为' + arcLabel(storyState.arc))
  }
}

/** @returns {void} 渲染剧情视图。 */
function renderStory() {
  if (!archive) return
  const chapters = currentChapters()
  syncArcButtons()
  if (chapters.length === 0) {
    storyState.chapterPage = 1
    storyState.episodePage = 1
    renderEmpty(dom.chapterList, `本机目录没有${arcLabel(storyState.arc)}剧情。`)
    renderEmpty(dom.storyEpList, '没有可列出的单集。')
    dom.storyEpHead.textContent = '单集'
    dom.storyEpSub.textContent = '没有章节'
    dom.storyEpCount.textContent = '—'
    dom.chapterDownload.hidden = true
    dom.chapterComplete.hidden = true
    dom.chapterRepair.hidden = true
    dom.chapterFoot.textContent = '共 0 章'
    setStoryTitleMetadata(dom.storyEpHead, { fallback: false })
    renderPagination(dom.chapterPagination, { page: 1, totalPages: 1 }, moveChapterPage)
    renderPagination(dom.storyEpPagination, { page: 1, totalPages: 1 }, moveEpisodePage)
    updatePicker(null)
    storyPlayer?.setQueue([], -1, storyContext())
    return
  }
  storyState.chapter = Math.max(0, Math.min(storyState.chapter, chapters.length - 1))
  const chapter = chapters[storyState.chapter]
  storyState.episode = Math.max(0, Math.min(storyState.episode, chapter.stories.length - 1))
  renderChapterList()
  renderEpisodes(chapter, storyState.episode)
  updatePicker(chapter)
  storyPlayer?.setQueue(chapter.stories, storyState.episode, storyContext())
  markEpisode(dom.storyEpList, storyState.episode)
}

/**
 * @param {'main'|'side'} arc - 分类。
 * @returns {void}
 */
function setArc(arc) {
  if (arc !== 'main' && arc !== 'side') return
  if (storyState.arc !== arc) {
    storyState.arc = arc
    storyState.chapter = 0
    storyState.episode = 0
    storyState.chapterPage = 1
    storyState.episodePage = 1
  }
  renderStory()
  if (!dom.chapterSheet.hidden) renderChapterSheet()
}

/** @param {number} index - 章节下标。 @returns {void} */
function selectChapter(index) {
  const chapters = currentChapters()
  if (index < 0 || index >= chapters.length) return
  storyState.chapter = index
  storyState.episode = 0
  storyState.episodePage = 1
  const position = filteredChapterEntries(chapters).findIndex((entry) => entry.index === index)
  storyState.chapterPage = position >= 0
    ? Math.floor(position / STORY_CHAPTER_PAGE_SIZE) + 1
    : 1
  renderStory()
  centerInList(dom.chapterList, dom.chapterList.querySelector('.pa-chapter.is-active'))
  centerInList(dom.storyEpList, dom.storyEpList.querySelector('.pa-ep.is-active'))
}

/**
 * 播放器切到别的单集时，单集列表跟着翻到对应页。
 * @param {number} index - 单集下标。
 * @returns {void}
 */
function syncEpisodePage(index) {
  const chapter = currentChapters()[storyState.chapter]
  if (!chapter) return
  const page = Math.floor(index / STORY_EPISODE_PAGE_SIZE) + 1
  if (page !== storyState.episodePage) {
    storyState.episodePage = clampPage(page, Math.ceil(chapter.stories.length / STORY_EPISODE_PAGE_SIZE))
    renderEpisodes(chapter, index)
    return
  }
  markEpisode(dom.storyEpList, index)
}

/** @param {number} index - 单集下标。 @returns {void} */
function selectEpisode(index) {
  const chapter = currentChapters()[storyState.chapter]
  if (!chapter || !storyPlayer) return
  if (index < 0 || index >= chapter.stories.length) return
  storyState.episode = index
  syncEpisodePage(index)
  storyPlayer.select(index)
  centerInList(dom.storyEpList, dom.storyEpList.querySelector('.pa-ep.is-active'))
}

/* ---------------- roster ---------------- */
/**
 * 角色语音的本机与可下载状态。
 * @param {object} character - 角色。
 * @param {string[]} [pendingGroups] - 仍在待下载列表里的语音组；缺省按全部官方组算。
 * @returns {{count: number, groups: number, available: boolean, downloadable: boolean, text: string}}
 *   已下载条数、官方语音组数，以及页面用的文案。
 */
function rosterVoiceInfo(character, pendingGroups) {
  const count = Number(character.roster?.voice?.count) || 0
  const groups = Array.isArray(character.roster?.voiceGroups) ? character.roster.voiceGroups.length : 0
  const pending = Array.isArray(pendingGroups) ? pendingGroups.length : groups
  if (count > 0) return { count, groups, available: true, downloadable: groups > 0, text: count + ' 条语音' }
  if (groups > 0) {
    if (pending === 0) {
      return { count, groups, available: true, downloadable: false, text: groups + ' 组语音已下载' }
    }
    return { count, groups, available: false, downloadable: true, text: '未下载 · ' + pending + ' 组可下载' }
  }
  return { count, groups, available: false, downloadable: false, text: '无语音' }
}

/**
 * 角色立绘的本机与可下载状态。
 * 官方目录会列出尚未下载的记录，这些条目只有资源键、没有本机文件。
 * @param {object} character - 角色。
 * @returns {{total: number, downloaded: number, downloadable: number, ok: boolean,
 *   pending: boolean, complete: boolean, text: string}} 立绘状态与文案。
 */
function portraitResourceInfo(character) {
  const entries = portraitEntries(character.roster?.skins)
  let downloaded = 0
  let downloadable = 0
  for (const item of entries) {
    const variant = item.entry || {}
    // 图标只是头像回退，不能算立绘已下载；有合成图或分层场景才算。
    if (assetUrl(variant.scene) || assetUrl(variant.image)) {
      downloaded += 1
    } else if (variant.key) {
      downloadable += 1
    }
  }
  const total = entries.length
  return {
    total,
    downloaded,
    downloadable,
    ok: downloaded > 0,
    pending: downloaded === 0 && downloadable > 0,
    complete: total > 0 && downloaded === total,
    text: downloaded > 0
      ? downloaded + ' 张'
      : (downloadable > 0 ? '未下载 · ' + downloadable + ' 张可下载' : '缺失'),
  }
}

/** @param {object[]} stories - 角色剧情目录。 @returns {object} 已下载数与待下载数。 */
function storyResourceInfo(stories) {
  const items = Array.isArray(stories) ? stories : []
  const total = items.length
  const playable = items.filter((story) => story?.playable).length
  const missing = total - playable
  return {
    total,
    playable,
    missing,
    ok: playable > 0,
    pending: total > 0 && playable === 0,
    complete: total > 0 && playable === total,
    text: total === 0
      ? '无'
      : (playable === 0
        ? '未下载 · ' + total + ' 段'
        : (playable < total ? playable + '/' + total + ' 可播放' : total + ' 段')),
  }
}

const ROSTER_FILTERS = Object.freeze([
  { id: 'story', label: '有剧情', test: (character) => character.stories.length > 0 },
  { id: 'r18', label: '有 R18', test: (character) => character.stories.some((story) => story.key.startsWith('hmr_')) },
  { id: 'voice', label: '有语音资源', test: (character) => rosterVoiceInfo(character, batchGroups[String(character.id)]?.voice).downloadable },
  { id: 'skin', label: '有立绘', test: (character) => portraitResourceInfo(character).total > 0 },
])

const ROSTER_SORTS = Object.freeze([
  { id: 'id-asc', key: '编号', dir: '升序' },
  { id: 'id-desc', key: '编号', dir: '降序' },
  { id: 'name-asc', key: '名称', dir: '升序' },
  { id: 'name-desc', key: '名称', dir: '降序' },
  { id: 'stories-desc', key: '剧情', dir: '从多到少' },
  { id: 'portraits-desc', key: '立绘', dir: '从多到少' },
])

/** @returns {Set<string>} 已保存的收藏角色 id。 */
function readFavorites() {
  try {
    const raw = JSON.parse(window.localStorage.getItem(FAV_KEY) || '[]')
    return new Set(Array.isArray(raw) ? raw.filter((item) => typeof item === 'string') : [])
  } catch {
    return new Set()
  }
}

/** @returns {void} 写回收藏；本地存储不可用时只影响记忆。 */
function writeFavorites() {
  try {
    window.localStorage.setItem(FAV_KEY, JSON.stringify([...favorites]))
  } catch { /* 本地存储被禁用 */ }
}

/**
 * 角色卡头像的候选地址：目录图标 → 索引同名图标 → 合成图 → 索引头像。
 * 目录里的旧图标路径失效时逐级回退，任何一级 404 都不会留下破图。
 * @param {object} character - `archive.characters[n]`。
 * @returns {string[]} 去重后的图片地址；都不可用时为空数组。
 */
function rosterPortraitUrls(character) {
  const first = sortedSkins(character.roster?.skins)[0]
  const variant = first?.variants?.G ?? first?.variants?.X
  const urls = []
  const push = (value) => {
    if (value && !urls.includes(value)) urls.push(value)
  }
  push(assetUrl(variant?.icon))
  if (variant?.icon) push(indexedIconUrl(library.index, library.assetBase, variant.icon))
  push(assetUrl(variant?.image))
  push(characterPortraitUrl(library.index, library.assetBase, character.portrait_key))
  return urls
}

/**
 * @param {HTMLElement} element - 头像槽位。
 * @param {object} character - 角色。
 * @param {number} index - 名册下标。
 * @param {{size?: number, lazy?: boolean, padded?: boolean}} [options] - 尺寸与加载策略。
 * @returns {void}
 */
function setSwitchAvatar(element, character, index, { size = 28, lazy = false, padded = false } = {}) {
  const fallback = () => {
    const label = padded ? pad2(index + 1) : String(index + 1)
    const className = padded ? 'pa-switch-mark pa-switch-item-mark' : 'pa-switch-mark'
    const mark = el('span', className, label)
    mark.setAttribute('aria-hidden', 'true')
    return mark
  }
  const urls = rosterPortraitUrls(character)
  if (!urls.length) {
    element.replaceChildren(fallback())
    return
  }
  const image = el('img', 'pa-switch-avatar-img')
  image.alt = ''
  image.width = size
  image.height = size
  image.loading = lazy ? 'lazy' : 'eager'
  image.decoding = 'async'
  let position = 0
  image.addEventListener('error', () => {
    position += 1
    if (position < urls.length) {
      image.src = urls[position]
      return
    }
    if (image.parentElement === element) element.replaceChildren(fallback())
  })
  image.src = urls[0]
  element.replaceChildren(image)
}

/**
 * 把一个代际相对路径换成同源地址；目录数据不合法时返回 null。
 * @param {string|null} path - 代际相对路径。
 * @returns {string|null} 同源地址。
 */
function assetUrl(path) {
  if (!path) return null
  try {
    return assetFilePathUrl(library.assetBase, path)
  } catch {
    return null
  }
}

/** @param {object} character - 角色。 @returns {boolean} 是否通过当前筛选。 */
function matchesFilters(character) {
  for (const id of rosterState.filters) {
    const filter = ROSTER_FILTERS.find((item) => item.id === id)
    if (filter && !filter.test(character)) return false
  }
  if (rosterState.favOnly && !favorites.has(String(character.id))) return false
  const q = normalize(rosterState.q)
  if (!q) return true
  const haystack = normalize([
    character.id,
    character.name,
    displayCharacterName(character.name),
    ...sortedSkins(character.roster?.skins).map((skin) => skin.label),
    ...character.stories.slice(0, 12).flatMap((story) => [story.title, displayStoryTitle(story.title, story.key)]),
  ].join(' '))
  return q.split(/\s+/u).every((term) => haystack.includes(term))
}

/** @param {object[]} characters - 角色数组。 @returns {object[]} 排序后的副本。 */
function sortCharacters(characters) {
  const list = [...characters]
  const byName = (left, right) => left.name.localeCompare(right.name, 'ja')
  switch (rosterState.sort) {
    case 'id-desc':
      list.sort((left, right) => String(right.id).localeCompare(String(left.id), 'en', { numeric: true }))
      break
    case 'name-asc':
      list.sort(byName)
      break
    case 'name-desc':
      list.sort((left, right) => byName(right, left))
      break
    case 'stories-desc':
      list.sort((left, right) => right.stories.length - left.stories.length || byName(left, right))
      break
    case 'portraits-desc':
      list.sort((left, right) => (
        portraitEntries(right.roster?.skins).length - portraitEntries(left.roster?.skins).length
        || byName(left, right)
      ))
      break
    default:
      list.sort((left, right) => String(left.id).localeCompare(String(right.id), 'en', { numeric: true }))
  }
  return list
}

/** @param {object} character - 角色。 @param {number} index - 排序后下标。 @returns {HTMLElement} 角色卡。 */
function rosterCard(character, index) {
  const tone = TONES[index % TONES.length]
  const card = el('article', 'pa-card')
  card.dataset.tone = tone
  const link = el('a', 'pa-card-link')
  link.href = '#/characters/' + encodeURIComponent(character.id)

  const portrait = el('span', 'pa-portrait')
  portrait.dataset.tone = tone
  portrait.setAttribute('aria-hidden', 'true')
  const urls = rosterPortraitUrls(character)
  if (urls.length) {
    const image = document.createElement('img')
    image.className = 'pa-portrait-img'
    image.alt = ''
    image.width = 600
    image.height = 900
    image.loading = index < 5 ? 'eager' : 'lazy'
    image.fetchPriority = index < 5 ? 'high' : 'auto'
    let position = 0
    image.addEventListener('error', () => {
      position += 1
      if (position < urls.length) {
        image.src = urls[position]
        return
      }
      if (image.parentElement === portrait) {
        image.replaceWith(el('span', 'pa-silhouette'), el('span', 'pa-portrait-tag', '立绘缺失'))
      }
    })
    image.src = urls[0]
    portrait.append(image)
  } else {
    portrait.append(el('span', 'pa-silhouette'), el('span', 'pa-portrait-tag', '立绘缺失'))
  }
  portrait.append(el('span', 'pa-portrait-no', pad2(index + 1)))

  const body = el('span', 'pa-card-body')
  const name = el('span', 'pa-card-name')
  name.append(el('strong', '', characterName(character)), el('small', '', '#' + character.id))
  const portraitInfo = portraitResourceInfo(character)
  const voice = rosterVoiceInfo(character, batchGroups[String(character.id)]?.voice)
  // 角色卡不按皮肤计数：皮肤只是额外立绘，不是另一个单位。
  const breakdown = groupStoriesBySeries(character.stories)
    .map((group) => `${group.label} ${group.items.length}`)
    .join(' · ')
  const role = character.roster
    ? (breakdown || '没有剧情')
    : '旧代际目录 · 合成立绘'
  const story = storyResourceInfo(character.stories)
  const r18Stories = character.stories.filter(isR18Story)
  const r18 = storyResourceInfo(r18Stories)
  const rail = el('span', 'pa-card-res')
  rail.setAttribute('role', 'list')
  rail.setAttribute('aria-label', '资源状态')
  // 四类资源压成一行状态点，缺口另占一行摘要：同一网格行里的卡片不会因为
  // 某个角色缺资源而被撑高，逐项数值留在 title 与 aria-label 里。
  const resources = [
    {
      label: '立绘',
      ok: portraitInfo.ok,
      pending: portraitInfo.pending,
      complete: portraitInfo.complete,
      value: portraitInfo.text,
    },
    {
      label: '语音',
      ok: voice.available,
      pending: !voice.available && voice.downloadable,
      complete: voice.available,
      value: voice.text,
    },
    {
      label: '剧情',
      ...story,
      value: story.text,
    },
    { label: 'R18', ...r18, value: r18.total > 0 ? r18.text : '无' },
  ]
  const gaps = resources.filter((resource) => !resource.complete)
    .sort((left, right) => Number(right.label === '语音') - Number(left.label === '语音'))
    .map((resource) => resource.label + ' ' + resource.value)
  for (const resource of resources) {
    const row = el('span', 'pa-res-row')
    row.dataset.state = resource.ok ? 'ok' : (resource.pending ? 'pending' : 'none')
    row.setAttribute('role', 'listitem')
    const label = resource.label + '：' + resource.value
    row.setAttribute('aria-label', label)
    row.title = label
    const key = el('span', 'pa-res-key')
    key.append(el('i'), document.createTextNode(resource.label))
    row.append(key, el('span', 'pa-res-val', resource.value))
    rail.append(row)
  }
  rail.dataset.summary = gaps.length > 0 ? gaps.join(' · ') : '资源齐全'
  rail.dataset.summaryState = gaps.length === 0
    ? 'ready'
    : (resources.some((resource) => resource.pending) ? 'pending' : (resources.some((resource) => resource.ok) ? 'partial' : 'missing'))
  rail.title = gaps.length > 0 ? gaps.join('，') : '四类资源均已下载'
  body.append(name, el('span', 'pa-card-role', role), rail)
  link.append(portrait, body)

  const favorite = el('button', 'pa-fav')
  favorite.type = 'button'
  favorite.dataset.favId = String(character.id)
  const pressed = favorites.has(String(character.id))
  favorite.setAttribute('aria-pressed', pressed ? 'true' : 'false')
  favorite.setAttribute('aria-label', (pressed ? '取消收藏 ' : '收藏 ') + characterName(character))
  const glyph = el('span', 'pa-fav-glyph', '★')
  glyph.setAttribute('aria-hidden', 'true')
  favorite.append(glyph)

  card.append(link, favorite)
  return card
}

/** @returns {void} 渲染角色目录。 */
function renderRoster() {
  if (!archive) return
  const all = archive.characters
  const visible = sortCharacters(all.filter(matchesFilters))
  dom.rosterGrid.replaceChildren(...visible.map((character, index) => rosterCard(character, index)))
  dom.rosterEmpty.hidden = visible.length > 0
  const emptyText = dom.rosterEmpty.querySelector('p')
  if (emptyText) emptyText.textContent = all.length === 0 ? '本机目录还没有角色。' : '没有匹配的角色。'
  const filtered = visible.length !== all.length
  dom.results.hidden = !filtered
  dom.results.textContent = `显示 ${visible.length} / ${all.length} 名角色`
  dom.favOnly.setAttribute('aria-pressed', rosterState.favOnly ? 'true' : 'false')
  dom.favOnlyCount.textContent = String(favorites.size)
  dom.filterCount.textContent = String(rosterState.filters.size)
  dom.filterCount.hidden = rosterState.filters.size === 0
  const sort = ROSTER_SORTS.find((item) => item.id === rosterState.sort) || ROSTER_SORTS[0]
  dom.sortKey.textContent = sort.key
  dom.sortDirLabel.textContent = sort.dir
  dom.sortBtn.setAttribute('aria-label', `当前按${sort.key}${sort.dir}排序，点击切换`)
  syncFilterChips()
  updateFavoriteUi()
}

/** @param {object} character - 角色。 @returns {string} 角色名。 */
function characterName(character) {
  return displayCharacterName(character?.name || '') || (character ? '角色 ' + character.id : '角色')
}

/** @returns {void} 同步所有收藏按钮与计数。 */
function updateFavoriteUi() {
  for (const button of document.querySelectorAll('[data-fav-id]')) {
    const id = button.dataset.favId
    const pressed = favorites.has(id)
    const character = archive?.characters.find((item) => String(item.id) === id)
    button.setAttribute('aria-pressed', pressed ? 'true' : 'false')
    button.setAttribute('aria-label', (pressed ? '取消收藏 ' : '收藏 ') + characterName(character))
  }
  if (dom.favOnlyCount) dom.favOnlyCount.textContent = String(favorites.size)
}

/** @param {string} id - 角色 id。 @returns {void} */
function toggleFavorite(id) {
  if (favorites.has(id)) favorites.delete(id)
  else favorites.add(id)
  writeFavorites()
  updateFavoriteUi()
  if (rosterState.favOnly) renderRoster()
  const character = archive?.characters.find((item) => String(item.id) === id)
  showToast((favorites.has(id) ? '已收藏 ' : '已取消收藏 ') + characterName(character))
}

/** @param {string} id - 筛选项。 @returns {void} */
function toggleFilter(id) {
  if (!ROSTER_FILTERS.some((item) => item.id === id)) return
  if (rosterState.filters.has(id)) rosterState.filters.delete(id)
  else rosterState.filters.add(id)
  syncFilterChips()
  dom.filterCount.textContent = String(rosterState.filters.size)
  dom.filterCount.hidden = rosterState.filters.size === 0
  renderRoster()
}

/** @returns {void} 同步所有筛选 chip 的按下状态。 */
function syncFilterChips() {
  for (const chip of document.querySelectorAll('[data-filter]')) {
    const active = rosterState.filters.has(chip.dataset.filter)
    chip.setAttribute('aria-pressed', active ? 'true' : 'false')
  }
}

/** @param {object} filter - 筛选定义。 @returns {HTMLElement} chip。 */
function filterChip(filter) {
  const count = archive ? archive.characters.filter(filter.test).length : 0
  const chip = el('button', 'pa-filter-chip')
  chip.type = 'button'
  chip.dataset.filter = filter.id
  chip.setAttribute('aria-pressed', rosterState.filters.has(filter.id) ? 'true' : 'false')
  chip.append(document.createTextNode(filter.label + ' '), el('b', '', String(count)))
  return chip
}

/** @returns {void} 渲染角色工具栏下方的常用筛选。 */
function renderInlineFilters() {
  dom.inlineFilters.replaceChildren(...ROSTER_FILTERS.map(filterChip))
}

/** @returns {void} 渲染筛选面板。 */
function renderFilterSheet() {
  const group = el('div', 'pa-filter-group')
  group.append(el('h3', '', '资源'))
  const options = el('div', 'pa-filter-options')
  options.append(...ROSTER_FILTERS.map(filterChip))
  group.append(options)
  const note = el('p', 'pa-empty', '筛选条件之间取交集；同一角色满足全部选中项才会显示。')
  dom.filterBody.replaceChildren(group, note)
}

/* ---------------- detail ---------------- */
/** @param {number} index - 角色下标。 @returns {void} */
function setDetailHeader(character, index) {
  const portraitInfo = portraitResourceInfo(character)
  const voice = rosterVoiceInfo(character, batchGroups[String(character.id)]?.voice)
  const storyCount = character.stories?.length ?? 0
  const breakdown = groupStoriesBySeries(character.stories)
    .map((group) => `${group.label} ${group.items.length}`)
    .join(' · ')
  const portraitText = portraitInfo.downloaded > 0
    ? `${portraitInfo.downloaded} 张立绘`
    : (portraitInfo.downloadable > 0
      ? `立绘未下载 · ${portraitInfo.downloadable} 张可下载`
      : '没有立绘')
  dom.detailName.textContent = characterName(character)
  dom.detailSub.textContent = `#${character.id} · ${portraitText} · ${voice.text}`
    + (character.stories.length > 0
      ? ` · ${character.stories.length} 段剧情（${breakdown}）`
      : ' · 没有剧情')
  dom.switchNow.textContent = characterName(character)
  dom.switchMeta.textContent = `#${character.id} · ${storyCount} 段剧情`
  dom.switchBtn.setAttribute('aria-label', `切换角色，当前为${characterName(character)}，编号 ${character.id}，${storyCount} 段剧情`)
  setSwitchAvatar(dom.switchAvatar, character, index)
  dom.charBody.setAttribute('aria-label', characterName(character) + ' 的角色资料')
  dom.detailFav.dataset.favId = String(character.id)
  const pressed = favorites.has(String(character.id))
  dom.detailFav.setAttribute('aria-pressed', pressed ? 'true' : 'false')
  dom.detailFav.setAttribute('aria-label', (pressed ? '取消收藏 ' : '收藏 ') + characterName(character))
}

/** @param {object} character - 角色。 @returns {void} */
function updateDetailDownloads(character) {
  syncDeleteAvailability()
  syncStoryMaintenanceAvailability()
  const id = String(character.id)
  const groups = batchGroups[id] || { sprites: [], voice: [] }
  const stories = storyGroups[id] || { story: [], r18: [] }
  const storyInfo = storyResourceInfo(character.stories)
  const r18Info = storyResourceInfo(character.stories.filter(isR18Story))
  const voice = rosterVoiceInfo(character, groups.voice)
  dom.dlSprites.disabled = groups.sprites.length === 0
  dom.dlVoice.disabled = groups.voice.length === 0
  dom.dlStory.disabled = !character.stories.length
  dom.dlStoryAll.disabled = !character.stories.length
  dom.dlStoryR18.disabled = !character.stories.some(isR18Story)
  dom.dlSprites.setAttribute('aria-label', '下载 ' + characterName(character) + ' 的立绘')
  const voicePending = voice.count === 0 && groups.voice.length > 0
  if (voicePending) {
    dom.dlVoice.dataset.state = 'pending'
    dom.dlVoice.title = '语音未下载，点击下载'
    dom.dlVoice.setAttribute('aria-label', characterName(character) + ' 的语音未下载，点击下载')
  } else {
    delete dom.dlVoice.dataset.state
    dom.dlVoice.removeAttribute('title')
    dom.dlVoice.setAttribute('aria-label', '下载 ' + characterName(character) + ' 的语音')
  }
  dom.dlStory.setAttribute('aria-label', '下载 ' + characterName(character) + ' 的剧情')
  const setStoryState = (button, info, pendingText, completeText) => {
    if (info.missing > 0) {
      button.dataset.state = 'pending'
      button.title = pendingText(info.missing)
    } else {
      delete button.dataset.state
      if (info.total > 0) button.title = completeText
      else button.removeAttribute('title')
    }
  }
  setStoryState(
    dom.dlStory, storyInfo,
    (count) => '剧情未下载 ' + count + ' 段，点击选择下载范围',
    '剧情已全部下载',
  )
  setStoryState(
    dom.dlStoryAll, storyInfo,
    (count) => '剧情还有 ' + count + ' 段未下载，点击下载整章剧情',
    '剧情已全部下载',
  )
  setStoryState(
    dom.dlStoryR18, r18Info,
    (count) => 'R18 剧情还有 ' + count + ' 段未下载，点击下载',
    'R18 剧情已全部下载',
  )
}

/**
 * 按需创建封面渲染器；整页共用一个，缓存跨角色复用。
 * @returns {StoryCoverRenderer} 渲染器。
 */
function covers() {
  coverRenderer ??= new StoryCoverRenderer({
    live2d: library.live2d,
    asset: (path) => assetFilePathUrl(library.assetBase, path),
    fetchDerived: (path) => fetchJson(programUrl(library.root, library.generation, path)),
    fetchAsset: (path) => fetchJson(assetFilePathUrl(library.assetBase, path)),
    generation: library.generation,
    source: library.source,
  })
  return coverRenderer
}

/**
 * 角色剧情面板：播放器与按分类分组的单集列表。
 *
 * 列表按「角色剧情 / 日常 / R18」分段，行上的 `data-episode` 仍是整份剧情数组的
 * 下标，播放器队列不变；R18 段落的行带动态 CG 封面。
 *
 * @param {object} character - 角色。
 * @param {number} index - 角色下标。
 * @param {HTMLElement} panel - 剧情面板容器。
 * @returns {() => void} 首次打开标签时执行。
 */
function buildCharacterStory(character, index, panel) {
  const playerHost = el('div', 'pa-player-host')
  const episodes = el('div', 'pa-episodes')
  const head = el('div', 'pa-ep-head')
  head.append(
    el('h3', '', '角色剧情'),
    el('span', '', `${character.stories.length} 段 · 可播放 ${character.playable}`),
  )
  const list = el('div', 'pa-ep-groups')
  const groups = groupStoriesBySeries(character.stories)
  if (groups.length === 0) {
    list.append(el('p', 'pa-empty', '这个角色没有关联剧情。'))
  }
  for (const group of groups) {
    const section = el('section', 'pa-ep-group')
    const groupHead = el('div', 'pa-ep-group-head')
    groupHead.append(
      el('span', 'pa-ep-group-name', group.label),
      el('span', 'pa-ep-group-count', group.items.length + ' 段'),
    )
    const items = el('ol', 'pa-ep-list')
    items.append(...group.items.map(({ story, index: storyIndex }) => {
      const model = storyCoverModel(story.key)
      return episodeRow(story, storyIndex, storyIndex === 0, 'STORY', {
        cover: model && library.live2d?.[model] ? model : '',
      })
    }))
    section.append(groupHead, items)
    list.append(section)
  }
  episodes.append(head, list)
  panel.append(playerHost, episodes)

  charPlayer = createPlayer(playerHost, {
    cover: false,
    onIndexChange: (storyIndex) => markEpisode(list, storyIndex),
  })
  let queued = false
  const open = () => {
    if (queued) return
    queued = true
    charPlayer?.setQueue(character.stories, 0, {
      tagBase: 'CHAR ' + pad2(index + 1),
      unit: 'STORY',
      depth: characterName(character),
      depthName: character.name || '',
      no: index + 1,
      seed: index % 4,
      tone: TONES[index % TONES.length],
    }, { autoplay: false })
  }
  list.addEventListener('click', (event) => {
    if (handleEpisodeDeleteClick(event)) return
    if (handleEpisodeDownloadClick(event)) return
    const button = event.target.closest('[data-episode]')
    if (!button) return
    const storyIndex = Number(button.dataset.episode)
    if (!Number.isInteger(storyIndex)) return
    open()
    markEpisode(list, storyIndex)
    charPlayer?.select(storyIndex)
  })
  // 封面槽位在面板里就已建好；进入视口才排队渲染，标签没打开时不占渲染时间。
  for (const slot of list.querySelectorAll('.pa-ep-cover[data-cover-model]')) {
    covers().mount(slot, slot.dataset.coverModel)
  }
  return open
}

/**
 * 旧代际角色：单张合成图 + 剧情播放器。
 * @param {object} character - 角色。
 * @param {number} index - 角色下标。
 * @returns {void}
 */
function renderLegacyCharacter(character, index) {
  const wrap = el('div', 'pa-gallery-body')
  const media = el('div', 'pa-gallery-media')
  const stage = el('div', 'pa-media-stage')
  stage.dataset.tone = TONES[index % TONES.length]
  const url = characterPortraitUrl(library.index, library.assetBase, character.portrait_key)
  if (url) {
    const image = document.createElement('img')
    image.className = 'pa-art-photo'
    image.src = url
    image.alt = characterName(character) + ' 的立绘'
    image.width = 600
    image.height = 900
    stage.append(image)
  } else {
    stage.append(el('span', 'pa-silhouette'), el('span', 'pa-stage-message', '立绘缺失'))
  }
  const meta = el('div', 'pa-media-meta')
  meta.append(el('span', 'pa-media-tag', '#' + character.id), el('span', '', '旧代际目录，只有合成立绘。'))
  media.append(stage, meta)

  const panel = el('section', 'pa-gallery-panel')
  panel.setAttribute('aria-label', characterName(character) + ' 的角色剧情')
  buildCharacterStory(character, index, panel)()
  wrap.append(media, panel)
  dom.charBody.replaceChildren(wrap)
}

/** @param {string} id - 角色 id。 @returns {void} */
function renderCharacter(id) {
  const index = archive?.characters.findIndex((item) => String(item.id) === String(id)) ?? -1
  if (index < 0) {
    go('/characters', true)
    return
  }
  const character = archive.characters[index]
  if (detailId === String(character.id) && charGallery) {
    return
  }
  if (debugState.open && debugState.player === charPlayer) closeDebug(false)
  if (charPlayer) {
    charPlayer.stop()
    charPlayer.destroy()
    charPlayer = null
  }
  charGallery?.destroy()
  charGallery = null
  // 离屏渲染器连同排队中的封面一起释放；已缓存的封面留在渲染器里，下次直接命中。
  coverRenderer?.release()
  detailId = String(character.id)
  setDetailHeader(character, index)
  updateDetailDownloads(character)
  closeSwitchPop()
  closeStoryMenu()

  dom.charBody.replaceChildren()
  if (!character.roster) {
    renderLegacyCharacter(character, index)
    return
  }

  const loadDocument = async (path, parse) => {
    const doc = await fetchJson(programUrl(library.root, library.generation, path))
    return parse(doc, { generation: library.generation, source: library.source })
  }
  charGallery = new CharacterGallery({
    host: dom.charBody,
    name: characterName(character),
    roster: character.roster,
    storyCount: character.stories.length,
    asset: (path) => assetFilePathUrl(library.assetBase, path),
    loadScene: (path) => loadDocument(path, parsePortraitScene),
    loadVoice: (path) => loadDocument(path, parseCharacterVoice),
    fillStory: (panel) => buildCharacterStory(character, index, panel),
    // 离开剧情标签就停掉藏在面板里的剧情播放器，语音与音效不留在后台。
    onTabChange: (tab, previous) => {
      if (previous === 'story' && tab !== 'story') charPlayer?.stop()
    },
  })
}

/** @returns {void} 渲染角色切换弹层。 */
function renderSwitchList() {
  if (!archive) return
  const q = normalize(dom.switchSearch.value)
  const list = archive.characters.map((character, index) => ({ character, index })).filter(({ character }) => (
    !q || normalize(character.id + ' ' + character.name + ' ' + displayCharacterName(character.name)).includes(q)
  ))
  dom.switchList.replaceChildren(...list.map(({ character, index }) => {
    const item = el('button', 'pa-switch-item')
    item.type = 'button'
    item.dataset.switchId = String(character.id)
    item.setAttribute('role', 'option')
    item.setAttribute('aria-selected', String(character.id) === detailId ? 'true' : 'false')
    const avatar = el('span', 'pa-switch-avatar pa-switch-item-avatar')
    avatar.setAttribute('aria-hidden', 'true')
    setSwitchAvatar(avatar, character, index, { size: 34, lazy: true, padded: true })
    const copy = el('span', 'pa-switch-item-copy')
    copy.append(
      el('strong', '', characterName(character)),
      el('span', 'pa-switch-item-meta', `#${character.id} · ${character.stories?.length ?? 0} 段剧情`),
    )
    item.append(avatar, copy)
    return item
  }))
  dom.switchCount.textContent = list.length + ' 名角色'
  dom.switchEmpty.hidden = list.length > 0
}

/** @returns {void} */
function openSwitchPop() {
  dom.switchPop.hidden = false
  dom.switchBtn.setAttribute('aria-expanded', 'true')
  renderSwitchList()
  dom.switchSearch.focus({ preventScroll: true })
  dom.switchSearch.select()
}

/** @returns {void} */
function closeSwitchPop() {
  dom.switchPop.hidden = true
  dom.switchBtn.setAttribute('aria-expanded', 'false')
}

/** @returns {void} */
function closeStoryMenu() {
  dom.dlStoryMenu.hidden = true
  dom.dlStory.setAttribute('aria-expanded', 'false')
}

/** @param {number} delta - 上一个为 -1，下一个为 1。 @returns {void} */
function stepCharacter(delta) {
  if (!archive || !archive.characters.length) return
  const index = archive.characters.findIndex((item) => String(item.id) === detailId)
  if (index < 0) return
  const next = (index + delta + archive.characters.length) % archive.characters.length
  go('/characters/' + archive.characters[next].id)
}

/**
 * 按需下载只写增量观看清单；官方清单刷新等带 `action` 的任务仍走完整发布。
 * @param {object} payload - `startTask` 参数。
 * @returns {object} 需要增量发布时带上 `overlay: true`。
 */
function viewTaskPayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) || payload.action) {
    return payload
  }
  return { ...payload, overlay: true }
}

/**
 * 提交一个下载任务；失败只提示，不影响页面。
 * @param {object} payload - `startTask` 参数。
 * @param {string} label - 成功提示里的资源名。
 * @returns {Promise<boolean>} 任务已提交或已存在时为 true。
 */
async function submitTask(payload, label) {
  if (!isLocal) return
  const deleting = payload?.action === 'delete'
  const repairing = payload?.action === 'repair'
  try {
    const taskId = await startTask(viewTaskPayload(payload))
    trackViewTask(taskId, deleting ? 'delete' : (repairing ? 'repair' : ''))
    openTasks()
    showToast(deleting
      ? '已提交删除' + label + '。'
      : (repairing ? '已提交' + label + '任务。' : '已提交' + label + '下载。'))
    return true
  } catch (error) {
    const message = errorMessage(error)
    if (/HTTP 409\b[\s\S]*已有任务/u.test(message)) {
      openTasks()
      showToast(deleting
        ? '相同范围的删除任务已在任务队列中，可在任务面板查看。'
        : (repairing
          ? '相同范围的修复任务已在任务队列中，可在任务面板查看。'
          : '相同范围的下载已在任务队列中，可在任务面板查看。'))
      return true
    }
    showToast('提交失败：' + message)
    return false
  }
}

/** @param {string} key - 剧情键。 @param {string} title - 剧情标题。 @returns {Promise<boolean>} 是否提交成功。 */
async function downloadStory(key, title) {
  if (!isLocal || !key) return false
  return submitTask({
    game: GAME,
    story_keys: [key],
    limit: 0,
    quality: 'all',
    layer: 'all',
    allow_version_change: true,
    // 索引可能说已下载、文件却不在:允许任务裁掉这些旧记录后重新导出。
    repair_missing: true,
  }, '剧情 · ' + (title || '本集剧情'))
}

/** @param {object[]} stories - 当前页面剧情行。 @returns {Promise<boolean>} 是否提交成功。 */
async function completeStoryResources(stories) {
  if (!isLocal) return false
  // 目录判为可播放、播放时却 404 的集也一并补:它们通常缺的是派生程序或
  // 素材文件,重新提交该集会重编译本集并重建缺掉的派生文档。
  const keys = [...new Set([...storyCompletionKeys(stories), ...brokenStoryKeys])].sort()
  if (!keys.length) {
    showToast('本页剧情资源已完整')
    return false
  }
  const submitted = await submitTask({
    game: GAME,
    story_keys: keys,
    limit: 0,
    quality: 'all',
    layer: 'all',
    allow_version_change: true,
    // 同上:旧代际里缺文件的记录由任务裁掉并重新取回。
    repair_missing: true,
  }, '补全剧情资源')
  // 已经提交过一次,不再重复占补全名额;任务失败会在任务面板里显示。
  if (submitted) brokenStoryKeys.clear()
  return submitted
}

/**
 * 修复代际身份后重新下载同一范围的剧情资源。
 *
 * 修复任务只改写派生文档的身份字段，不补素材；同一游戏的任务按提交顺序排队，
 * 所以紧接着提交的补全会排在修复之后，按当前代际重新导出这些集。
 *
 * @param {object[]} stories - 当前页面剧情行。
 * @returns {Promise<boolean>} 是否提交成功。
 */
async function repairStoryResources(stories) {
  if (!isLocal) return false
  const keys = [...new Set((Array.isArray(stories) ? stories : [])
    .map((story) => story?.key)
    .filter((key) => typeof key === 'string' && key))].sort()
  const repaired = await submitTask({ game: GAME, action: 'repair' }, '修复剧情资源')
  if (!repaired) return false
  if (!keys.length) return true
  return submitTask({
    game: GAME,
    story_keys: keys,
    limit: 0,
    quality: 'all',
    layer: 'all',
    allow_version_change: true,
    repair_missing: true,
  }, '补全剧情资源')
}

/**
 * 下载当前角色的单一分类。
 * @param {'sprites'|'voice'|'story'|'r18'} kind - 分类。
 * @returns {Promise<void>}
 */
async function downloadCharacter(kind) {
  if (!isLocal) return
  const character = archive?.characters.find((item) => String(item.id) === detailId)
  if (!character) return
  const id = String(character.id)
  const groups = batchGroups[id] || { sprites: [], voice: [] }
  const stories = storyGroups[id] || { story: [], r18: [] }
  const name = character.name || '角色 ' + id
  const base = { game: GAME, limit: 0, quality: 'all', layer: 'all', allow_version_change: true }
  if (kind === 'sprites') {
    if (!groups.sprites.length) {
      showToast(name + '没有可下载的立绘。')
      return
    }
    await submitTask({ ...base, kinds: ['charastand', 'live2d'], groups: groups.sprites }, name + '的立绘')
    return
  }
  if (kind === 'voice') {
    if (!groups.voice.length) {
      showToast(name + '没有可下载的语音。')
      return
    }
    await submitTask({ ...base, kinds: ['voice'], groups: groups.voice }, name + '的语音')
    return
  }
  const keys = kind === 'r18'
    ? stories.r18
    : [...stories.story, ...stories.r18]
  if (!keys.length) {
    const hasStories = character.stories.length > 0
    const hasR18Stories = character.stories.some(isR18Story)
    if (kind === 'r18' && hasR18Stories) {
      showToast(name + '的 R18 剧情已全部下载。')
      return
    }
    if (kind !== 'r18' && hasStories) {
      showToast(name + '的剧情已全部下载。')
      return
    }
    showToast(name + '没有可下载的剧情。')
    return
  }
  await submitTask({ ...base, story_keys: [...new Set(keys)].sort() }, name + (kind === 'r18' ? '的 R18 剧情' : '的剧情'))
}

/* ---------------- layers ---------------- */
const layerState = { sheet: null, scrim: null, trigger: null }
const hideTimers = new WeakMap()

/** @returns {void} 按会话权限更新页面中所有删除入口。 */
function syncDeleteAvailability() {
  if (dom.deleteCharacter) dom.deleteCharacter.hidden = !isLocal
  for (const button of document.querySelectorAll('[data-pa-delete-story]')) {
    button.hidden = !isLocal || !button.dataset.storyKey
    const row = button.closest('.pa-ep-row')
    if (row) row.dataset.hasDelete = String(!button.hidden)
  }
  for (const button of document.querySelectorAll('[data-pa-download-story]')) {
    button.hidden = !isLocal || !button.dataset.storyKey
    const row = button.closest('.pa-ep-row')
    if (row) row.dataset.hasDownload = String(!button.hidden)
  }
}

/** @returns {void} 按本机会话权限更新剧情维护入口。 */
function syncStoryMaintenanceAvailability() {
  for (const button of [dom.chapterComplete, dom.chapterRepair, dom.detailComplete, dom.detailRepair]) {
    if (button) button.hidden = !isLocal
  }
  if (dom.detailStoryMaintenance) dom.detailStoryMaintenance.hidden = !isLocal
}

/** @param {Event} event - 单集列表的点击事件。 @returns {boolean} 是否为下载按钮点击。 */
function handleEpisodeDownloadClick(event) {
  const button = event.target.closest('[data-pa-download-story]')
  if (!button) return false
  event.preventDefault()
  event.stopPropagation()
  if (!isLocal || button.disabled || !button.dataset.storyKey) return true
  void downloadStory(button.dataset.storyKey, button.dataset.storyTitle)
  return true
}

/** @param {object} target - 单个待删除角色或单集。 @param {HTMLElement} trigger - 打开弹层的按钮。 @returns {void} */
function openDeleteConfirm(target, trigger) {
  if (!isLocal || deleteConfirmState.busy || !target || !trigger) return
  const isCharacter = target.kind === 'character'
  const id = String(target.id ?? '')
  const key = String(target.key ?? '')
  if ((isCharacter && !id) || (!isCharacter && (!key || target.kind !== 'story'))) return
  const name = String(target.name || (isCharacter ? '该角色' : '本集剧情'))
  deleteConfirmState.target = isCharacter
    ? { kind: 'character', id, name }
    : { kind: 'story', key, name }
  dom.deleteTitle.textContent = isCharacter ? '删除角色资源' : '删除本集资源'
  dom.deleteCopy.textContent = isCharacter
    ? `将删除「${name}」的剧情、专属语音与立绘。仍被其他剧情引用的立绘会保留，其他角色与无关剧情不在本次删除目标内。此操作不可撤销，但可以重新下载。`
    : `将删除「${name}」的单集剧情脚本及本集独占资源。与同章其他集共用的素材会保留，角色级立绘、语音不在本次删除目标内。此操作不可撤销，但可以重新下载。`
  dom.deleteSubmit.disabled = false
  dom.deleteSubmit.textContent = '确认删除'
  dom.deleteCancel.disabled = false
  openLayer(dom.deleteSheet, dom.deleteScrim, trigger)
}

/** @param {object|null} target - 当前确认目标。 @returns {Promise<boolean>} 是否已提交或已在队列中。 */
async function submitDeleteRequest(target) {
  if (!isLocal || !target) return false
  if (target.kind === 'character' && target.id) {
    return submitTask({ game: GAME, action: 'delete', delete_characters: [String(target.id)] }, '角色「' + target.name + '」资源')
  }
  if (target.kind === 'story' && target.key) {
    return submitTask({ game: GAME, action: 'delete', delete_stories: [String(target.key)] }, '单集「' + target.name + '」资源')
  }
  return false
}

/** @returns {void} 取消删除确认并恢复触发按钮焦点。 */
function cancelDeleteConfirm() {
  closeLayer(true)
  if (!deleteConfirmState.busy) deleteConfirmState.target = null
}

/** @returns {Promise<boolean>} 提交当前确认中的删除任务。 */
async function confirmDelete() {
  const target = deleteConfirmState.target
  if (!isLocal || !target || deleteConfirmState.busy) return false
  deleteConfirmState.busy = true
  dom.deleteSubmit.disabled = true
  dom.deleteSubmit.textContent = '正在提交…'
  dom.deleteCancel.disabled = true
  let submitted = false
  try {
    submitted = await submitDeleteRequest(target)
  } catch (error) {
    showToast('提交失败：' + errorMessage(error))
  }
  deleteConfirmState.busy = false
  if (submitted) {
    deleteConfirmState.target = null
    if (layerState.sheet === dom.deleteSheet) closeLayer(false)
    return true
  }
  dom.deleteSubmit.disabled = false
  dom.deleteSubmit.textContent = '确认删除'
  dom.deleteCancel.disabled = false
  return false
}

/** @param {Event} event - 单集列表的点击事件。 @returns {boolean} 是否为删除按钮点击。 */
function handleEpisodeDeleteClick(event) {
  const button = event.target.closest('[data-pa-delete-story]')
  if (!button) return false
  event.preventDefault()
  event.stopPropagation()
  if (!isLocal || !button.dataset.storyKey) return true
  openDeleteConfirm({
    kind: 'story', key: button.dataset.storyKey, name: button.dataset.storyTitle,
  }, button)
  return true
}

/** @returns {boolean} 是否有弹层打开。 */
function layerOpen() {
  return Boolean(layerState.sheet)
}

/**
 * 打开底部弹层。
 * @param {HTMLElement} sheet - 弹层。
 * @param {HTMLElement} scrim - 背景遮罩。
 * @param {HTMLElement} trigger - 触发按钮。
 * @returns {void}
 */
function openLayer(sheet, scrim, trigger) {
  if (layerState.sheet && !closeLayer(false)) return
  const pending = hideTimers.get(sheet)
  if (pending) {
    window.clearTimeout(pending)
    hideTimers.delete(sheet)
  }
  layerState.sheet = sheet
  layerState.scrim = scrim
  layerState.trigger = trigger
  scrim.hidden = false
  sheet.hidden = false
  document.body.style.overflow = 'hidden'
  trigger.setAttribute('aria-expanded', 'true')
  window.requestAnimationFrame(() => {
    sheet.classList.add('is-open')
    const first = sheet.querySelector('button:not([disabled]), input:not([disabled]), [href]')
    first?.focus({ preventScroll: true })
  })
}

/**
 * 关闭当前弹层。
 * @param {boolean} returnFocus - 是否把焦点还给触发按钮。
 * @returns {boolean} 弹层是否关闭。
 */
function closeLayer(returnFocus = true) {
  const { sheet, scrim, trigger } = layerState
  if (!sheet) return true
  if (sheet === dom.pluginSettingsSheet && savedPluginSettingsSnapshot !== null
    && pluginSettingsSnapshot() !== savedPluginSettingsSnapshot
    && !window.confirm('主机设置尚未保存，确定放弃更改吗？')) return false
  if (sheet === dom.taskSheet) {
    stopTaskPoll()
    taskCancelConfirm = { id: '', until: 0 }
  }
  layerState.sheet = null
  layerState.scrim = null
  layerState.trigger = null
  sheet.classList.remove('is-open')
  document.body.style.overflow = ''
  if (trigger) trigger.setAttribute('aria-expanded', 'false')
  const pending = hideTimers.get(sheet)
  if (pending) window.clearTimeout(pending)
  const timer = window.setTimeout(() => {
    sheet.hidden = true
    if (scrim) scrim.hidden = true
    hideTimers.delete(sheet)
  }, 220)
  hideTimers.set(sheet, timer)
  if (returnFocus && trigger?.isConnected) trigger.focus({ preventScroll: true })
  return true
}

/** @returns {void} 渲染章节选择弹层。 */
function renderChapterSheet() {
  const chapters = currentChapters()
  dom.chapterSheetNote.textContent = arcLabel(storyState.arc) + ' · ' + chapters.length + ' 章'
  const list = el('ol')
  list.append(...chapters.map((chapter, index) => {
    const item = el('li')
    const button = el('button', 'pa-sheet-item' + (index === storyState.chapter ? ' is-active' : ''))
    button.type = 'button'
    button.dataset.chapterIndex = String(index)
    const title = chapterTitleResult(chapter)
    const label = (storyState.arc === 'side' ? 'SIDE ' : 'CH ') + pad2(index + 1)
    const name = el('span', 'n', title.text)
    setStoryTitleMetadata(name, title)
    setStoryTitleMetadata(button, title, label + ' · ' + title.text)
    button.append(
      el('span', 'd', label),
      name,
      el('span', 'm', chapter.stories.length + ' 集'),
    )
    item.append(button)
    return item
  }))
  dom.chapterSheetBody.replaceChildren(list)
  syncArcButtons()
}

/** @returns {void} */
function openChapterSheet() {
  renderChapterSheet()
  openLayer(dom.chapterSheet, dom.sheetScrim, dom.chapterPicker)
}

/** @returns {void} */
function openFilterSheet() {
  renderFilterSheet()
  openLayer(dom.filterSheet, dom.filterScrim, dom.filterBtn)
}

const TASK_STATE_TEXT = Object.freeze({
  pending: '等待中', running: '进行中', done: '已完成', failed: '失败', cancelled: '已取消',
})

/** @param {number} value - 字节数。 @returns {string} 紧凑本地化大小。 */
function taskBytes(value) {
  if (!Number.isFinite(value) || value < 0) return ''
  const mb = value / 1048576
  return new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 1 }).format(mb) + ' MB'
}

/** @param {object|null} progress - 任务进度。 @returns {number|null} 可确定时的百分比。 */
function taskProgressPercent(progress) {
  if (!progress || typeof progress !== 'object' || Array.isArray(progress)) return null
  if (typeof progress.percent === 'number' && Number.isFinite(progress.percent)) {
    return Math.round(Math.max(0, Math.min(100, progress.percent)))
  }
  if (typeof progress.bytesDone === 'number' && Number.isFinite(progress.bytesDone)
    && typeof progress.bytesTotal === 'number' && Number.isFinite(progress.bytesTotal)
    && progress.bytesTotal > 0) {
    return Math.round(Math.max(0, Math.min(100, progress.bytesDone / progress.bytesTotal * 100)))
  }
  if (typeof progress.done === 'number' && Number.isFinite(progress.done)
    && typeof progress.total === 'number' && Number.isFinite(progress.total) && progress.total > 0) {
    return Math.round(Math.max(0, Math.min(100, progress.done / progress.total * 100)))
  }
  return null
}

/** @param {object|null} progress - 任务进度。 @returns {string} 已完成的真实数量。 */
function taskProgressText(progress) {
  if (!progress || typeof progress !== 'object' || Array.isArray(progress)) return '等待进度'
  const details = []
  if (typeof progress.bytesDone === 'number' && Number.isFinite(progress.bytesDone) && progress.bytesDone >= 0) {
    const done = taskBytes(progress.bytesDone)
    const total = typeof progress.bytesTotal === 'number' && Number.isFinite(progress.bytesTotal) && progress.bytesTotal > 0
      ? taskBytes(progress.bytesTotal) : ''
    details.push('已下载 ' + done + (total ? ' / ' + total : ''))
  }
  if (typeof progress.done === 'number' && Number.isFinite(progress.done) && progress.done >= 0
    && typeof progress.total === 'number' && Number.isFinite(progress.total) && progress.total > 0) {
    details.push(new Intl.NumberFormat('zh-CN').format(progress.done) + ' / '
      + new Intl.NumberFormat('zh-CN').format(progress.total) + ' 项')
  }
  return details.join(' · ') || (typeof progress.message === 'string' && progress.message.trim()
    ? progress.message.trim() : '等待进度')
}

/** @param {string} value - ISO 日期。 @returns {string} 本地时间文本。 */
function taskTime(value) {
  if (typeof value !== 'string' || !value) return ''
  const date = new Date(value)
  return Number.isFinite(date.getTime())
    ? new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(date)
    : ''
}

/** @param {string} value - 状态提示。 @param {string} [tone] - error/success。 @returns {void} */
function setTaskSettingsHint(value, tone = '') {
  dom.taskSettingsHint.textContent = value
  dom.taskSettingsHint.className = 'pa-task-settings-hint' + (tone ? ' is-' + tone : '')
}

/** @param {string} value - 列表状态。 @param {string} [tone] - error。 @returns {void} */
function setTaskListStatus(value, tone = '') {
  dom.taskListStatus.textContent = value
  dom.taskListStatus.hidden = !value
  if (tone) dom.taskListStatus.dataset.tone = tone
  else dom.taskListStatus.removeAttribute('data-tone')
}

/** @param {Array<object>} tasks - 本游戏任务。 @returns {void} 重画并保留滚动与操作焦点。 */
function renderTasks(tasks) {
  const body = dom.taskSheetBody
  const active = document.activeElement
  const focusedTask = body.contains(active) ? active.dataset.taskId || '' : ''
  const focusedAction = focusedTask ? active.dataset.taskAction || '' : ''
  body.replaceChildren()
  if (!tasks.length) {
    const empty = el('p', 'pa-task-empty', '还没有 DOTABYSS 下载任务。')
    empty.setAttribute('role', 'listitem')
    body.append(empty)
    taskListScrollTop = 0
    body.scrollTop = 0
    return
  }

  for (const task of tasks.slice().reverse()) {
    const state = Object.hasOwn(TASK_STATE_TEXT, task.state) ? task.state : 'unknown'
    const row = el('article', 'pa-task-row is-' + state)
    row.setAttribute('role', 'listitem')
    const head = el('div', 'pa-task-head')
    const title = taskTitle(task, { archive, batchGroups })
    head.append(el('span', 'pa-task-label', title))
    head.append(el('span', 'pa-task-state', TASK_STATE_TEXT[state] || String(task.state || '未知')))
    row.append(head)

    const time = taskTime(task.started_at)
    if (time) row.append(el('div', 'pa-task-time', '创建于 ' + time))

    const progress = task.progress && typeof task.progress === 'object' ? task.progress : null
    const percent = taskProgressPercent(progress)
    const progressRow = el('div', 'pa-task-progress')
    const bar = el('progress', 'pa-task-bar')
    bar.max = 100
    if (percent === null) bar.removeAttribute('value')
    else bar.value = percent
    bar.setAttribute('aria-label', percent === null ? '下载进度未知' : '下载进度 ' + percent + '%')
    progressRow.append(bar, el('span', 'pa-task-pct', percent === null ? '—' : percent + '%'))
    row.append(progressRow)

    const meta = el('div', 'pa-task-meta')
    meta.append(el('span', 'pa-task-count', taskProgressText(progress)))
    const range = taskRangeText(task)
    if (range) meta.append(el('span', 'pa-task-scope', range))
    if (typeof progress?.message === 'string' && progress.message.trim()
      && taskProgressText(progress) !== progress.message.trim()) {
      meta.append(el('span', 'pa-task-msg', progress.message.trim()))
    }
    row.append(meta)

    const actions = el('div', 'pa-task-actions')
    if (typeof task.error === 'string' && task.error.trim()) row.append(el('p', 'pa-task-error', task.error.trim()))
    if (state === 'failed' && task.scope?.action === 'update'
      && ['light', 'full'].includes(task.scope.update_mode)) {
      const retry = el('button', 'pa-task-action', '重试更新')
      retry.type = 'button'
      retry.dataset.taskId = String(task.id)
      retry.dataset.taskAction = 'retry'
      actions.append(retry)
    }
    if (state === 'done') {
      const target = taskNavigation(task, { archive, batchGroups })
      if (target) {
        const navigate = el('button', 'pa-task-action', target.kind === 'character' ? '查看角色' : '查看剧情')
        navigate.type = 'button'
        navigate.dataset.taskId = String(task.id)
        navigate.dataset.taskAction = 'navigate'
        navigate.setAttribute('aria-label', '打开' + title)
        actions.append(navigate)
      }
    }
    if (state === 'pending' || state === 'running') {
      const cancel = el('button', 'pa-task-action', '取消')
      cancel.type = 'button'
      cancel.dataset.taskId = String(task.id)
      cancel.dataset.taskAction = 'cancel'
      if (taskCancelConfirm.id === String(task.id) && taskCancelConfirm.until > Date.now()) {
        cancel.dataset.confirmed = 'true'
        cancel.textContent = '确认取消'
      }
      actions.append(cancel)
    }
    if (actions.childElementCount) row.append(actions)
    body.append(row)
  }

  body.scrollTop = taskListScrollTop
  if (focusedTask) {
    const replacement = [...body.querySelectorAll('[data-task-id]')].find((node) =>
      node.dataset.taskId === focusedTask && node.dataset.taskAction === focusedAction)
    replacement?.focus({ preventScroll: true })
  }
}

/** @returns {void} 停止本页下载任务的结束轮询。 */
function stopViewTaskPoll() {
  if (viewTaskPollTimer !== null) {
    window.clearInterval(viewTaskPollTimer)
    viewTaskPollTimer = null
  }
}

/** @returns {void} 任务面板关掉后仍继续轮询，直到本页发起的任务结束。 */
function startViewTaskPoll() {
  if (viewTaskPollTimer !== null) return
  viewTaskPollTimer = window.setInterval(() => {
    if (!pendingViewTasks.size) {
      stopViewTaskPoll()
      return
    }
    void refreshTasks()
  }, 2000)
}

/**
 * 跟踪本页提交的下载任务。
 * @param {string|undefined} taskId - `startTask` 返回的任务 id。
 * @returns {void}
 */
function trackViewTask(taskId, kind = '') {
  if (taskId === undefined || taskId === null || taskId === '') return
  const id = String(taskId)
  pendingViewTasks.add(id)
  if (kind === 'delete') pendingDeleteTasks.add(id)
  if (kind === 'repair') pendingRepairTasks.add(id)
  startViewTaskPoll()
  void refreshTasks()
}

/**
 * 当前页面是否有播放器占用（播放、暂停或读取中）。
 * @returns {boolean} 占用时为 true。
 */
function isViewPlayerBusy() {
  return Boolean(storyPlayer?.isBusy?.() || charPlayer?.isBusy?.())
}

/** @returns {void} 播放结束后检查是否可以执行目录软刷新。 */
function checkPendingCatalogRefresh() {
  catalogRefreshCheckTimer = null
  if (!pendingCatalogRefresh) return
  if (isViewPlayerBusy()) {
    catalogRefreshCheckTimer = window.setTimeout(checkPendingCatalogRefresh, 1200)
    return
  }
  pendingCatalogRefresh = false
  requestCatalogRefresh()
}

/** @returns {void} 用户停止播放或播放结束时立即复查挂起的目录刷新。 */
function resumePendingCatalogRefresh() {
  if (catalogRefreshCheckTimer !== null) {
    window.clearTimeout(catalogRefreshCheckTimer)
    catalogRefreshCheckTimer = null
  }
  checkPendingCatalogRefresh()
}

/** @returns {void} 播放中时挂起目录软刷新。 */
function deferCatalogRefresh() {
  pendingCatalogRefresh = true
  if (catalogRefreshCheckTimer === null) {
    catalogRefreshCheckTimer = window.setTimeout(checkPendingCatalogRefresh, 1200)
  }
}

/** @returns {void} 请求一次目录软刷新；同一轮完成任务共用一个防抖定时器。 */
function requestCatalogRefresh() {
  if (pendingRepairReload) {
    pendingRepairReload = false
    window.location.reload()
    return
  }
  if (isViewPlayerBusy()) {
    deferCatalogRefresh()
    return
  }
  pendingCatalogRefresh = false
  if (catalogRefreshPromise) {
    catalogRefreshAgain = true
    return
  }
  if (viewReloadTimer !== null) return
  viewReloadTimer = window.setTimeout(() => {
    viewReloadTimer = null
    if (isViewPlayerBusy()) {
      deferCatalogRefresh()
      return
    }
    catalogRefreshPromise = refreshCatalogFromOverlay().finally(() => {
      catalogRefreshPromise = null
      if (catalogRefreshAgain) {
        catalogRefreshAgain = false
        requestCatalogRefresh()
      }
    })
  }, 450)
}

/**
 * 保存软刷新前的剧情位置。
 * @returns {{hash: string, arc: string, chapter: number, episode: number, chapterKey: string, chapterTitle: string, episodeKey: string}}
 */
function catalogRefreshPosition() {
  const chapter = currentChapters()[storyState.chapter]
  return {
    hash: window.location.hash,
    arc: storyState.arc,
    chapter: storyState.chapter,
    episode: storyState.episode,
    chapterKey: typeof chapter?.stories?.[0]?.key === 'string' ? chapter.stories[0].key : '',
    chapterTitle: typeof chapter?.title === 'string' ? chapter.title : '',
    episodeKey: typeof chapter?.stories?.[storyState.episode]?.key === 'string'
      ? chapter.stories[storyState.episode].key : '',
  }
}

/** @param {ReturnType<typeof catalogRefreshPosition>} position - 刷新前位置。 @returns {void} 恢复剧情位置。 */
function restoreCatalogRefreshPosition(position) {
  const route = parsePath(position.hash)
  if (route.name !== 'story') return
  const arc = route.arc || position.arc
  if (arc !== 'main' && arc !== 'side') return
  const chapters = archive?.[arc] || []
  if (!chapters.length) return
  const byKey = position.chapterKey
    ? chapters.findIndex((chapter) => chapter.stories?.[0]?.key === position.chapterKey)
    : -1
  const byTitle = position.chapterTitle
    ? chapters.findIndex((chapter) => chapter.title === position.chapterTitle)
    : -1
  const chapter = Math.max(0, Math.min(
    chapters.length - 1,
    byKey >= 0 ? byKey : (byTitle >= 0 ? byTitle : position.chapter),
  ))
  const stories = chapters[chapter]?.stories || []
  const episodeByKey = position.episodeKey
    ? stories.findIndex((story) => story?.key === position.episodeKey)
    : -1
  storyState.arc = arc
  storyState.chapter = chapter
  storyState.episode = Math.max(0, Math.min(
    Math.max(0, stories.length - 1),
    episodeByKey >= 0 ? episodeByKey : position.episode,
  ))
  storyState.chapterPage = Math.floor(chapter / STORY_CHAPTER_PAGE_SIZE) + 1
  storyState.episodePage = Math.floor(storyState.episode / STORY_EPISODE_PAGE_SIZE) + 1
}

/**
 * 从最新 overlay 重建本页目录，不触发整页导航。
 *
 * 基础索引必须始终作为合并起点，否则 overlay 删除条目后，旧页面内存中的
 * 条目会继续残留。读取或校验失败时保留现有目录，下一次成功任务完成后重试。
 * @returns {Promise<void>}
 */
async function refreshCatalogFromOverlay() {
  if (!ready || !library.index) return
  const position = catalogRefreshPosition()
  const previousEntries = library.index.entries
  const previousOverlay = library.overlay
  try {
    if (pendingDeleteGenerationCheck) {
      let latestOverlay = null
      let activeGeneration = ''
      try {
        latestOverlay = await fetchJson(derivedBase(library.root, library.generation) + '/view/overlay.json')
      } catch {
        latestOverlay = null
      }
      try {
        const manifest = parseManifest(await fetchJson(library.root.replace(/\/$/u, '') + '/manifest.json'))
        activeGeneration = findDotabyssGeneration(manifest)?.generation || ''
      } catch {
        activeGeneration = ''
      }
      if (deleteGenerationChanged(latestOverlay, activeGeneration, library.generation)) {
        pendingDeleteGenerationCheck = false
        window.location.reload()
        return
      }
      pendingDeleteGenerationCheck = false
    }
    const overlay = await loadDotabyssOverlay({
      libraryRoot: library.root,
      generation: library.generation,
    })
    // loadDotabyssOverlay 将网络错误与校验失败统一返回 null；已有 overlay 时
    // 不用失败结果覆盖当前目录，避免一次瞬时错误让已下载内容消失。
    if (overlay === null && previousOverlay !== null) return
    const entries = mergeOverlayEntries(library.baseEntries, overlay?.entries)
    const catalog = await loadDotabyssCatalog({
      libraryRoot: library.root,
      generation: library.generation,
      source: library.source,
      overlay,
    })
    const nextArchive = buildArchive(catalog)
    if (isViewPlayerBusy()) {
      deferCatalogRefresh()
      return
    }
    library.index.entries = entries
    library.overlay = overlay
    library.ui = catalog.ui
    library.live2d = catalog.live2d
    archive = nextArchive
    batchGroups = characterBatchGroups(archive.characters, library.index.entries)
    storyGroups = characterStoryGroups(archive.characters)
    coverRenderer?.release()
    coverRenderer = null
    if (manifestGame) fillStats(manifestGame)
    renderInlineFilters()
    if (archive.unassigned.length > 0) {
      const keys = archive.unassigned.slice(0, 6).map((story) => story.key).join('、')
      showAlert(`有 ${archive.unassigned.length} 段剧情未归入主线、支线或角色视图：${keys}${archive.unassigned.length > 6 ? ' 等' : ''}。本页没有隐藏它们，需在目录层补齐归属。`)
    } else {
      hideAlert()
    }
    // 软刷新发生在播放停止后；清掉详情缓存标记，确保同一角色 id 也重新取
    // 新目录，而剧情位置由 key/title 恢复，找不到时由 restoreCatalogRefreshPosition 夹取。
    if (charPlayer) {
      charPlayer.stop()
      charPlayer.destroy()
      charPlayer = null
    }
    charGallery?.destroy()
    charGallery = null
    detailId = ''
    restoreCatalogRefreshPosition(position)
    applyRoute(position.hash)
  } catch {
    library.index.entries = previousEntries
    library.overlay = previousOverlay
  }
}

/**
 * 本页发起的下载任务中，只要有一个成功结束就安排一次软刷新；失败或取消
 * 只移出待跟踪集合，仍在运行的任务继续轮询。
 *
 * @param {object[]} tasks - 当前游戏任务快照。
 * @returns {void}
 */
function checkViewReload(tasks) {
  if (!pendingViewTasks.size) return
  const progress = pendingTaskProgress(pendingViewTasks, tasks)
  const byId = new Map((Array.isArray(tasks) ? tasks : [])
    .filter((task) => task && task.id !== undefined && task.id !== null)
    .map((task) => [String(task.id), task]))
  let completed = false
  let deletionCompleted = false
  let repairCompleted = false
  for (const id of progress.finished) {
    const task = byId.get(id)
    const deleting = pendingDeleteTasks.has(id)
    const repairing = pendingRepairTasks.has(id)
    pendingViewTasks.delete(id)
    pendingDeleteTasks.delete(id)
    pendingRepairTasks.delete(id)
    if (task?.state === 'done') {
      completed = true
      if (deleting) deletionCompleted = true
      if (repairing) repairCompleted = true
    }
  }
  if (!pendingViewTasks.size) stopViewTaskPoll()
  if (deletionCompleted) pendingDeleteGenerationCheck = true
  if (repairCompleted) pendingRepairReload = true
  // 修复之后还排着补全任务时先不刷新:等这一轮任务全部结束再重载,
  // 否则修复一完成就重载,补全的结果和进度看不到。
  if (pendingRepairReload && !pendingViewTasks.size) {
    requestCatalogRefresh()
    return
  }
  if (completed && !repairCompleted) requestCatalogRefresh()
}

/** @returns {Promise<void>} 更新本游戏任务列表与更新坞快照。 */
function refreshTasks() {
  if (!isLocal) return Promise.resolve()
  if (taskRefreshPromise) return taskRefreshPromise
  taskRefreshPromise = listTasks().then((tasks) => {
    const allTasks = Array.isArray(tasks) ? tasks : []
    taskSnapshot = allTasks.filter((task) => task && task.game === GAME)
    updateDock?.setTasks(taskSnapshot)
    setTaskCount(taskSnapshot.filter((task) => task.state === 'pending' || task.state === 'running').length)
    checkViewReload(taskSnapshot)
    if (!dom.taskSheet.hidden) renderTasks(taskSnapshot)
    if (dom.taskListStatus.textContent.startsWith('任务读取失败：')) setTaskListStatus('')
  }).catch((error) => {
    if (!dom.taskSheet.hidden) {
      setTaskListStatus('任务读取失败：' + errorMessage(error) + '。请检查本机服务，页面会自动重试。', 'error')
    }
  }).finally(() => {
    taskRefreshPromise = null
  })
  return taskRefreshPromise
}

/** @param {number} count - 活跃任务数。 @returns {void} 同步按钮数量与可访问名称。 */
function setTaskCount(count) {
  const value = Math.max(0, Number(count) || 0)
  dom.taskCount.textContent = value > 99 ? '99+' : String(value)
  dom.taskCount.hidden = value === 0
  dom.taskBtn.setAttribute('aria-label', value ? '下载任务，' + value + ' 个进行中' : '下载任务')
}

/** @returns {void} 从更新坞的任务角标同步页面入口，不另外轮询。 */
function syncTaskCountFromDock() {
  const badge = dom.updateHost.querySelector('.gud-badge')
  if (!badge) return
  dom.taskCount.textContent = badge.textContent || '0'
  dom.taskCount.hidden = badge.hidden
  const active = badge.hidden ? 0 : badge.textContent
  dom.taskBtn.setAttribute('aria-label', active ? '下载任务，' + active + ' 个进行中' : '下载任务')
}

/** @returns {void} 本机窄屏显示维护区入口，并跟随更新坞状态。 */
function initToolsToggle() {
  dom.toolsToggle.hidden = !isLocal
  dom.topbar.classList.add('is-collapsed')
  dom.toolsToggle.addEventListener('click', () => {
    const expanded = dom.toolsToggle.getAttribute('aria-expanded') === 'true'
    dom.toolsToggle.setAttribute('aria-expanded', String(!expanded))
    dom.topbar.classList.toggle('is-collapsed', expanded)
  })
  const sync = () => {
    const dock = dom.updateHost.firstElementChild
    const state = dock?.dataset.state || ''
    const next = state === 'error' ? 'error'
      : state === 'available' || state === 'update' ? 'available' : 'idle'
    dom.toolsToggle.dataset.state = next
    dom.toolsToggleText.textContent = next === 'error' ? '资源维护 · 状态读取失败'
      : next === 'available' ? '资源维护 · 有可用更新' : '资源维护'
    syncTaskCountFromDock()
  }
  sync()
  if (typeof MutationObserver === 'function') {
    new MutationObserver(sync).observe(dom.updateHost, {
      childList: true, subtree: true, attributes: true, characterData: true,
      attributeFilter: ['data-state', 'hidden'],
    })
  }
}

/** @returns {Promise<void>} 读取并填充任务设置。 */
async function loadTaskSettings() {
  const request = ++taskSettingsRequest
  const session = taskSheetSession
  try {
    const response = await fetch('/api/settings', { cache: 'no-store', credentials: 'same-origin' })
    if (!response.ok) throw new Error('HTTP ' + response.status)
    const doc = await response.json()
    if (request !== taskSettingsRequest || session !== taskSheetSession || dom.taskSheet.hidden) return
    const workers = doc?.downloadWorkers
    dom.taskWorkers.value = Number.isInteger(workers) && workers >= 1 && workers <= 32 ? String(workers) : '16'
    dom.taskWorkers.removeAttribute('aria-invalid')
    const retention = Number.isInteger(doc?.taskRetentionDays) && doc.taskRetentionDays >= 3 && doc.taskRetentionDays <= 365
      ? doc.taskRetentionDays : 7
    const oldOption = dom.taskRetention.querySelector('[data-pa-current-retention]')
    oldOption?.remove()
    if (![3, 7, 30].includes(retention)) {
      const option = el('option', '', retention + ' 天（当前）')
      option.value = String(retention)
      option.dataset.paCurrentRetention = 'true'
      dom.taskRetention.append(option)
    }
    dom.taskRetention.value = String(retention)
    dom.taskRetention.removeAttribute('aria-invalid')
    taskRetentionSavedValue = String(retention)
  } catch (error) {
    if (request === taskSettingsRequest && session === taskSheetSession && !dom.taskSheet.hidden) {
      setTaskSettingsHint('读取设置失败：' + errorMessage(error) + '。重新打开任务面板重试。', 'error')
    }
  }
}

/** @param {object} patch - 要更新的全局下载设置。 @returns {Promise<object>} 保存后的设置。 */
async function postTaskSettings(patch) {
  if (!isLocal) throw new Error('远程设备只读观看')
  const response = await fetch('/api/settings', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(patch), credentials: 'same-origin',
  })
  if (!response.ok) {
    throw await responseError(response)
  }
  return response.json()
}

/** @param {Response} response - 错误响应。 @returns {Promise<Error>} 可读服务端错误。 */
async function responseError(response) {
  const body = await response.text().catch(() => '')
  let detail = body.trim()
  if (detail.startsWith('{')) {
    try {
      const doc = JSON.parse(detail)
      if (typeof doc?.detail === 'string' && doc.detail.trim()) detail = doc.detail.trim()
    } catch { /* 非 JSON 正文继续按纯文本处理。 */ }
  }
  detail = detail.split('\n')[0].replace(/^\d{3}\s+/u, '').trim()
  return new Error(detail || 'HTTP ' + response.status)
}

/** @param {object} patch - 设置字段。 @param {string} success - 成功提示。 @param {HTMLElement} source - 校验出错时聚焦的控件。 @returns {Promise<void>} */
async function saveTaskSetting(patch, success, source) {
  if (taskSettingsBusy) return
  const session = taskSheetSession
  if ('downloadWorkers' in patch) {
    const workers = patch.downloadWorkers
    if (!Number.isInteger(workers) || workers < 1 || workers > 32) {
      source.setAttribute('aria-invalid', 'true')
      setTaskSettingsHint('下载并发必须是 1-32 的整数。', 'error')
      source.focus()
      return
    }
    source.removeAttribute('aria-invalid')
  }
  if ('taskRetentionDays' in patch) {
    const days = patch.taskRetentionDays
    if (!Number.isInteger(days) || days < 3 || days > 365) {
      source.setAttribute('aria-invalid', 'true')
      setTaskSettingsHint('任务记录保留天数无效，请重新选择。', 'error')
      source.focus()
      return
    }
    source.removeAttribute('aria-invalid')
  }
  taskSettingsBusy = true
  dom.taskWorkers.disabled = true
  dom.taskWorkersSave.disabled = true
  dom.taskRetention.disabled = true
  dom.taskWorkersSave.textContent = '保存中…'
  setTaskSettingsHint('正在保存…')
  try {
    const saved = await postTaskSettings(patch)
    if (session === taskSheetSession && !dom.taskSheet.hidden) {
      if (patch.downloadWorkers !== undefined) dom.taskWorkers.value = String(saved?.downloadWorkers ?? patch.downloadWorkers)
      if (patch.taskRetentionDays !== undefined) {
        dom.taskRetention.value = String(saved?.taskRetentionDays ?? patch.taskRetentionDays)
        taskRetentionSavedValue = dom.taskRetention.value
      }
      setTaskSettingsHint(success, 'success')
    }
  } catch (error) {
    if (session === taskSheetSession && !dom.taskSheet.hidden) {
      if (patch.taskRetentionDays !== undefined) dom.taskRetention.value = taskRetentionSavedValue
      setTaskSettingsHint('保存失败：' + errorMessage(error) + '。请检查设置或本机服务状态后重试。', 'error')
    }
  } finally {
    taskSettingsBusy = false
    dom.taskWorkers.disabled = false
    dom.taskWorkersSave.disabled = false
    dom.taskRetention.disabled = false
    dom.taskWorkersSave.textContent = '保存并发'
  }
}

/** @returns {void} 打开 DOTABYSS 任务面板并启动 2 秒轮询。 */
function openTaskSheet() {
  if (!isLocal || layerState.sheet === dom.taskSheet) return
  taskSheetSession += 1
  taskCancelConfirm = { id: '', until: 0 }
  setTaskSettingsHint('')
  setTaskListStatus('')
  renderTasks(taskSnapshot)
  openLayer(dom.taskSheet, dom.taskScrim, dom.taskBtn)
  void loadTaskSettings()
  void refreshTasks()
  taskPollTimer = window.setInterval(() => {
    if (!dom.taskSheet.hidden && !document.hidden) void refreshTasks()
  }, 2000)
}

/** @returns {void} 停止任务面板轮询。 */
function stopTaskPoll() {
  if (taskPollTimer !== null) {
    window.clearInterval(taskPollTimer)
    taskPollTimer = null
  }
}

/** @param {object} task - 失败更新任务。 @returns {Promise<void>} 重新提交同一更新范围。 */
async function retryTask(task) {
  const mode = task?.scope?.update_mode
  if (!isLocal || !['light', 'full'].includes(mode)) return
  try {
    const response = await fetch('/api/update/games/' + encodeURIComponent(GAME) + '/apply', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ confirm: GAME, mode }), credentials: 'same-origin',
    })
    if (!response.ok) {
      throw await responseError(response)
    }
    const modeName = mode === 'light' ? '基础资料' : '完整资源'
    updateDock?.refresh()
    await refreshTasks()
    setTaskListStatus('已重新发起' + modeName + '更新。')
  } catch (error) {
    setTaskListStatus('重试更新失败：' + errorMessage(error) + '。请确认更新范围仍可用后重试。', 'error')
  }
}

dom.taskSheetBody.addEventListener('click', (event) => {
  const button = event.target.closest('[data-task-action]')
  if (!button) return
  const task = taskSnapshot.find((item) => String(item.id) === button.dataset.taskId)
  if (!task) return
  if (button.dataset.taskAction === 'navigate') {
    const target = taskNavigation(task, { archive, batchGroups })
    if (!target) return
    go(target.path)
    if (target.arc) {
      dom.chapterSearch.value = ''
      storyState.search = ''
      storyState.arc = target.arc
      storyState.chapter = target.chapterIndex
      storyState.episode = target.episodeIndex
      storyState.chapterPage = Math.floor(target.chapterIndex / STORY_CHAPTER_PAGE_SIZE) + 1
      storyState.episodePage = Math.floor(target.episodeIndex / STORY_EPISODE_PAGE_SIZE) + 1
      renderStory()
      centerInList(dom.chapterList, dom.chapterList.querySelector('.pa-chapter.is-active'))
      centerInList(dom.storyEpList, dom.storyEpList.querySelector('.pa-ep.is-active'))
    } else if (Number.isInteger(target.storyIndex) && target.storyIndex >= 0) {
      charGallery?.activate('story')
      dom.charBody.querySelector('.pa-gallery-story [data-episode="' + target.storyIndex + '"]')?.click()
    }
  } else if (button.dataset.taskAction === 'cancel') {
    const taskId = String(task.id)
    if (taskCancelConfirm.id !== taskId || taskCancelConfirm.until <= Date.now()) {
      taskCancelConfirm = { id: taskId, until: Date.now() + 5000 }
      button.dataset.confirmed = 'true'
      button.textContent = '确认取消'
      return
    }
    taskCancelConfirm = { id: '', until: 0 }
    button.disabled = true
    void cancelTask(task.id).then(async (cancelled) => {
      await refreshTasks()
      setTaskListStatus(cancelled ? '已请求取消任务。' : '任务已经结束，无法取消。', cancelled ? '' : 'error')
    }).catch((error) => {
      setTaskListStatus('取消任务失败：' + errorMessage(error) + '。请稍后重试。', 'error')
    }).finally(() => { button.disabled = false })
  } else if (button.dataset.taskAction === 'retry') {
    void retryTask(task).finally(() => { button.disabled = false })
  }
})

dom.taskBtn.addEventListener('click', openTaskSheet)
dom.taskClose.addEventListener('click', () => closeLayer(true))
dom.taskScrim.addEventListener('click', () => closeLayer(true))
dom.taskSettingsForm.addEventListener('submit', (event) => {
  event.preventDefault()
  void saveTaskSetting({ downloadWorkers: Number(dom.taskWorkers.value) }, '已保存，对之后开始的下载生效。', dom.taskWorkers)
})
dom.taskWorkers.addEventListener('input', () => dom.taskWorkers.removeAttribute('aria-invalid'))
dom.taskSheetBody.addEventListener('scroll', () => { taskListScrollTop = dom.taskSheetBody.scrollTop }, { passive: true })
dom.taskRetention.addEventListener('change', () => {
  void saveTaskSetting({ taskRetentionDays: Number(dom.taskRetention.value) },
    '已保存，任务记录保留 ' + dom.taskRetention.value + ' 天。', dom.taskRetention)
})

/* ---------------- routing ---------------- */
/** @param {string} name - 视图名。 @returns {void} */
function setTab(name) {
  for (const tab of document.querySelectorAll('[data-pa-tab]')) {
    if (tab.dataset.paTab === name) tab.setAttribute('aria-current', 'page')
    else tab.removeAttribute('aria-current')
  }
}

/** @param {string} name - 视图名。 @returns {object|null} 该视图的播放器 API。 */
function playerForView(name) {
  if (name === 'story') return storyPlayer
  if (name === 'character') return charPlayer
  return null
}

/**
 * 空格键要推进的播放器；鉴赏页停在立绘/语音标签时不推进隐藏的剧情。
 * @returns {object|null} 播放器 API。
 */
function keyboardPlayer() {
  if (currentView !== 'character') return playerForView(currentView)
  if (charGallery && !charGallery.isStoryTab()) return null
  return charPlayer
}

/** @param {'story'|'roster'|'character'} name - 视图名。 @returns {void} */
function showView(name) {
  const changed = currentView !== name
  if (changed) void playerForView(currentView)?.exitFullscreen()
  if (currentView === 'character' && name !== 'character') {
    charGallery?.deactivate()
    charPlayer?.stop()
    coverRenderer?.release()
    if (pendingCatalogRefresh) resumePendingCatalogRefresh()
  }
  // 顶部标签切走剧情页时同样停播，避免隐藏的播放器在后台继续出声。
  if (currentView === 'story' && name !== 'story') storyPlayer?.stop()
  dom.story.hidden = name !== 'story'
  dom.characters.hidden = name === 'story'
  dom.roster.hidden = name !== 'roster'
  dom.character.hidden = name !== 'character'
  // 详情页隐藏更新坞，与参考页的 isDetail 行为一致。
  const updateHost = document.getElementById('paUpdateDock')
  if (updateHost) updateHost.hidden = name === 'character'
  currentView = name
  document.body.dataset.paView = name
  if (debugState.open && debugState.player && debugState.player !== playerForView(name)) closeDebug(false)
  if (!changed) return
  window.scrollTo(0, 0)
  window.requestAnimationFrame(() => window.scrollTo(0, 0))
}

/**
 * @param {string} path - hash 路径。
 * @returns {{name: 'story'|'roster'|'character'|'unknown', id?: string, arc?: 'main'|'side'}} 路由。
 */
function parsePath(path) {
  const raw = String(path || '').replace(/^#\/?/u, '')
  const parts = raw.split('/').filter(Boolean)
  if (parts.length === 0 || parts[0] === 'story') return { name: 'story' }
  if (parts[0] === 'main') return { name: 'story', arc: 'main' }
  if (parts[0] === 'side') return { name: 'story', arc: 'side' }
  // 旧地址兼容：并入剧情总览。
  if (parts[0] === 'tavern') return { name: 'story', arc: 'main' }
  if (parts[0] === 'characters') {
    if (parts[1]) {
      try {
        return { name: 'character', id: decodeURIComponent(parts[1]) }
      } catch {
        return { name: 'unknown' }
      }
    }
    return { name: 'roster' }
  }
  return { name: 'unknown' }
}

/** @param {string} [hash] - 目标 hash；默认读地址栏。 @returns {void} */
function applyRoute(hash = window.location.hash) {
  if (!ready) {
    showView('story')
    setTab('story')
    return
  }
  const route = parsePath(hash)
  if (layerOpen()) closeLayer(false)
  if (route.name === 'unknown') {
    go('/story', true)
    return
  }
  if (route.name === 'character') {
    showView('character')
    setTab('characters')
    renderCharacter(route.id)
    return
  }
  if (route.name === 'roster') {
    showView('roster')
    setTab('characters')
    renderRoster()
    return
  }
  if (route.arc && route.arc !== storyState.arc) {
    storyState.arc = route.arc
    storyState.chapter = 0
    storyState.episode = 0
    storyState.chapterPage = 1
    storyState.episodePage = 1
  }
  renderStory()
  showView('story')
  setTab('story')
}

/**
 * 页面内跳转；地址栏写入失败不影响视图切换。
 * @param {string} path - `/story` 等。
 * @param {boolean} [replace] - 是否替换历史记录。
 * @returns {void}
 */
function go(path, replace) {
  const hash = '#' + (String(path || '').charAt(0) === '/' ? path : '/' + path)
  let written = false
  try {
    if (window.location.hash !== hash) {
      if (replace) window.history.replaceState(null, '', hash)
      else window.history.pushState(null, '', hash)
      written = true
    }
  } catch { /* 内嵌预览可能禁止改写地址栏 */ }
  if (!written) {
    try { window.location.hash = hash } catch { /* 忽略 */ }
  }
  applyRoute(hash)
}

/* ---------------- batch import ---------------- */
/** 批量下载的四个分类；仅 R18 是剧情下的子项，二者共用一个任务。 */
const BATCH_CATEGORIES = Object.freeze([
  { id: 'sprites', label: '立绘', description: '角色立绘与 Live2D 模型' },
  { id: 'voice', label: '语音', description: '角色语音与剧情语音' },
  { id: 'story', label: '剧情', description: '角色剧情及其引用素材（含日常与 R18）' },
  {
    id: 'r18',
    label: '仅 R18',
    description: '只取角色剧情中的 R18 部分',
    parent: 'story',
  },
])

/**
 * 把选择翻译成下载 payload；立绘、语音与合并后的剧情各最多一个任务。
 * @param {Array<{id: string, categories: string[]}>} picks - 弹窗给出的选择。
 * @returns {object[]} payload 数组。
 */
function batchPayloads(picks) {
  const spriteGroups = []
  const voiceGroups = []
  const storyKeys = []
  for (const pick of Array.isArray(picks) ? picks : []) {
    const groups = batchGroups[pick.id] || { sprites: [], voice: [] }
    const categories = Array.isArray(pick.categories) ? pick.categories : []
    if (categories.includes('sprites')) spriteGroups.push(...groups.sprites)
    if (categories.includes('voice')) voiceGroups.push(...groups.voice)
    const stories = storyGroups[pick.id] || { story: [], r18: [] }
    if (categories.includes('story')) storyKeys.push(...stories.story, ...stories.r18)
    if (categories.includes('r18')) storyKeys.push(...stories.r18)
  }
  const unique = (values) => [...new Set(values)]
  const payloads = []
  if (spriteGroups.length) {
    payloads.push({
      game: GAME,
      kinds: ['charastand', 'live2d'],
      groups: unique(spriteGroups),
      limit: 0,
      quality: 'all',
      layer: 'all',
      allow_version_change: true,
    })
  }
  if (voiceGroups.length) {
    payloads.push({
      game: GAME,
      kinds: ['voice'],
      groups: unique(voiceGroups),
      limit: 0,
      quality: 'all',
      layer: 'all',
      allow_version_change: true,
    })
  }
  const uniqueStoryKeys = unique(storyKeys).sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
  if (uniqueStoryKeys.length) {
    payloads.push({
      game: GAME,
      allow_version_change: true,
      story_keys: uniqueStoryKeys,
      limit: 0,
      quality: 'all',
      layer: 'all',
    })
  }
  return payloads
}

/** @returns {void} 打开任务面板。 */
function openTasks() {
  if (!isLocal) return
  openTaskSheet()
}

/**
 * 顺序提交任务；部分失败时保留已提交数量，让用户知道哪些已经生效。
 * @param {object[]} payloads - 待提交任务。
 * @returns {Promise<void>}
 */
async function submitBatch(payloads) {
  if (!isLocal) return
  let started = 0
  const taskIds = []
  try {
    for (const payload of payloads) {
      taskIds.push(await startTask(viewTaskPayload(payload)))
      started += 1
    }
  } catch (error) {
    for (const taskId of taskIds) trackViewTask(taskId)
    const reason = error instanceof Error && error.message
      ? error.message
      : '提交失败，请稍后再试。'
    throw new Error((started ? '已提交 ' + started + ' 个任务；' : '') + reason)
  }
  for (const taskId of taskIds) trackViewTask(taskId)
  openTasks()
}

/** @returns {void} 打开批量下载；目录未就绪时只提示。 */
function openBatch() {
  if (!isLocal) return
  if (!ready || !archive) {
    showToast('剧情目录还没有载入，等加载完成后再打开批量下载。')
    return
  }
  if (batchDialog) {
    batchDialog.close(true)
    batchDialog.destroy()
    batchDialog = null
  }
  batchDialog = createBatchDownload({
    title: '批量下载资源',
    note: '按角色挑选立绘、语音与剧情；仅 R18 是剧情下的子项，只取其中的 R18 部分。立绘、语音各自提交任务，剧情与仅 R18 合并为一个任务，并连带下载各自剧情引用素材。只取本机缺少的资源。',
    characters: archive.characters.map((character) => {
      const id = String(character.id)
      const groups = batchGroups[id] || { sprites: [], voice: [] }
      const stories = storyGroups[id] || { story: [], r18: [] }
      const parts = []
      if (groups.sprites.length) parts.push('立绘 ' + groups.sprites.length)
      if (groups.voice.length) parts.push('语音组 ' + groups.voice.length)
      const storyCount = stories.story.length + stories.r18.length
      if (storyCount) parts.push('剧情 ' + storyCount)
      if (stories.r18.length) parts.push('仅 R18 ' + stories.r18.length)
      return {
        id,
        name: characterName(character),
        meta: parts.length ? parts.join(' · ') : '本代没有可下载素材',
      }
    }),
    categories: BATCH_CATEGORIES,
    available: (character, categoryId) => {
      const groups = batchGroups[String(character.id)] || { sprites: [], voice: [] }
      if (categoryId === 'sprites') return groups.sprites.length > 0
      if (categoryId === 'voice') return groups.voice.length > 0
      const stories = storyGroups[String(character.id)] || { story: [], r18: [] }
      if (categoryId === 'story') return stories.story.length + stories.r18.length > 0
      if (categoryId === 'r18') return stories.r18.length > 0
      return false
    },
    buildPayloads: batchPayloads,
    taskCount: (picks) => batchPayloads(picks).length,
    onStart: submitBatch,
  })
  if (!batchDialog) {
    showToast('这个代际没有可下载的素材分类。')
    return
  }
  batchDialog.open()
}

/** @returns {void} 打开资源包导入；不要求本机已有代际。 */
function openImport() {
  if (!isLocal) return
  if (!importDialog) {
    importDialog = createResourceImport({
      game: GAME,
      onStarted: openTasks,
    })
  }
  if (importDialog) importDialog.open()
}

/* ---------------- stats / boot ---------------- */
/** @returns {void} 把库与目录统计写进页面。 */
function fillStats(manifestGame) {
  const stats = archive.stats
  const withStories = archive.characters.filter((character) => character.stories.length > 0).length
  const portraits = archive.characters.reduce((total, character) => total + portraitEntries(character.roster?.skins).length, 0)
  const voices = archive.characters.reduce((total, character) => total + rosterVoiceInfo(character, batchGroups[String(character.id)]?.voice).count, 0)
  const voiceDownloadable = archive.characters.filter((character) => rosterVoiceInfo(character, batchGroups[String(character.id)]?.voice).downloadable).length
  dom.storyStats.textContent = `主线 ${stats.mainChapters} 章 ${stats.mainEpisodes} 集 · 支线 ${stats.sideChapters} 篇 ${stats.sideEpisodes} 集`
  dom.rosterStats.textContent = `${stats.characters} 名角色 · ${withStories} 名有剧情 · ${portraits} 张立绘 · 已下载 ${voices} 条语音 · ${voiceDownloadable} 名可下载语音`
  // 顶栏状态只在异常时出现：资料完整时没有要说的，写「本机离线」只是噪声。
  const note = manifestGame.complete ? '' : '资料未标记完整'
  dom.navNote.textContent = note
  dom.navNote.hidden = !note
}

/** @param {string} message - 阻断信息。 @returns {void} */
function showAlert(message) {
  dom.alert.textContent = message
  dom.alert.hidden = false
}

/** @returns {void} 隐藏提示条。 */
function hideAlert() {
  dom.alert.textContent = ''
  dom.alert.hidden = true
}

/** @returns {void} 渲染尚未导入资源时的可操作空态。 */
function renderEmptyLibrary() {
  showAlert('本机还没有 DOTABYSS 资源，可以用「导入资源包」或「下载游戏资源」。')
  dom.navNote.hidden = true
  dom.storyStats.textContent = '尚未导入资源'
  dom.rosterStats.textContent = '尚未导入资源'
  dom.chapterFoot.textContent = '—'
  dom.pickerValue.textContent = '尚未导入资源'
  dom.storyEpHead.textContent = '单集'
  dom.storyEpSub.textContent = '没有可列出的单集。'
  dom.storyEpCount.textContent = '—'
  dom.chapterDownload.hidden = true
  renderEmpty(dom.chapterList, '导入资源包后，这里会显示剧情。')
  renderEmpty(dom.storyEpList, '没有可列出的单集。')
  renderEmptyBlock(dom.storyPlayerHost, '还没有可播放的剧情。')
  dom.rosterGrid.replaceChildren()
  dom.rosterEmpty.hidden = false
  const emptyText = dom.rosterEmpty.querySelector('p')
  if (emptyText) emptyText.textContent = '导入资源包后，这里会显示角色。'
  dom.charBody.replaceChildren(el('p', 'pa-empty', '导入资源包后，这里会显示角色。'))
}

/** @param {unknown} error - 启动失败原因。 @returns {void} 把失败明确写进页面。 */
function failBoot(error) {
  if (error instanceof EmptyLibraryError) {
    renderEmptyLibrary()
    return
  }
  const message = errorMessage(error)
  showAlert('无法读取 DOTABYSS 剧情目录：' + message)
  dom.storyStats.textContent = '剧情目录不可用'
  dom.rosterStats.textContent = '剧情目录不可用'
  dom.chapterFoot.textContent = '—'
  dom.pickerValue.textContent = '剧情目录不可用'
  dom.storyEpHead.textContent = '不可用'
  dom.storyEpSub.textContent = '剧情目录不可用'
  dom.storyEpCount.textContent = '—'
  dom.chapterDownload.hidden = true
  dom.chapterComplete.hidden = true
  dom.chapterRepair.hidden = true
  renderEmpty(dom.chapterList, '剧情目录不可用：' + message)
  renderEmpty(dom.storyEpList, '剧情目录不可用。')
  renderEmptyBlock(dom.storyPlayerHost, '没有可播放的剧情目录。')
  dom.rosterGrid.replaceChildren()
  dom.rosterEmpty.hidden = false
  const emptyText = dom.rosterEmpty.querySelector('p')
  if (emptyText) emptyText.textContent = '剧情目录不可用：' + message
  dom.charBody.replaceChildren(el('p', 'pa-empty', '剧情目录不可用。'))
}

/** 读取资源库并渲染，再按会话权限处理管理入口。 */
async function boot(sessionReady) {
  try {
    const config = await loadConfig()
    library.root = config.libraryRoot
    void loadStoryTitleOverrideTable()
    let manifest
    try {
      manifest = parseManifest(await fetchJson(library.root.replace(/\/$/u, '') + '/manifest.json'))
    } catch (error) {
      if (isMissingManifest(error)) throw new EmptyLibraryError()
      throw error
    }
    manifestGame = findDotabyssGeneration(manifest)
    if (!manifestGame) throw new EmptyLibraryError()
    library.generation = manifestGame.generation
    // 优先读分片索引:服务端同时给出代际来源与不完整条目,每条带 complete,
    // 批量下载状态与完整索引一致。分片、条目状态或来源缺失时退回完整索引。
    const view = await loadViewIndex(library.root, GAME, manifestGame.generation, { entryState: true })
      .catch(() => null)
    if (view && view.source === 'split' && view.entryState && view.sourceIdentity) {
      library.index = view
      library.source = view.sourceIdentity
    } else {
      library.index = await loadGeneration(library.root, GAME, manifestGame.generation)
      if (!library.index.source) throw new Error('代际索引缺少来源身份，无法校验派生目录。')
      library.source = library.index.source
    }
    library.baseEntries = library.index.entries.slice()
    library.assetBase = gameAssetBase(library.root)
    const overlay = await loadDotabyssOverlay({
      libraryRoot: library.root,
      generation: library.generation,
    })
    library.overlay = overlay
    library.index.entries = mergeOverlayEntries(library.baseEntries, overlay?.entries)
    const catalog = await loadDotabyssCatalog({
      libraryRoot: library.root,
      generation: library.generation,
      source: library.source,
      overlay,
    })
    library.ui = catalog.ui
    library.live2d = catalog.live2d
    archive = buildArchive(catalog)
    batchGroups = characterBatchGroups(archive.characters, library.index.entries)
    storyGroups = characterStoryGroups(archive.characters)
    ready = true
    fillStats(manifestGame)
    renderInlineFilters()
    storyPlayer = createPlayer(dom.storyPlayerHost, {
      cover: true,
      onIndexChange: (index) => {
        storyState.episode = index
        syncEpisodePage(index)
      },
    })
    if (archive.unassigned.length > 0) {
      const keys = archive.unassigned.slice(0, 6).map((story) => story.key).join('、')
      showAlert(`有 ${archive.unassigned.length} 段剧情未归入主线、支线或角色视图：${keys}${archive.unassigned.length > 6 ? ' 等' : ''}。本页没有隐藏它们，需在目录层补齐归属。`)
    } else {
      hideAlert()
    }
    applyRoute()
    if (await sessionReady) {
      const query = new URLSearchParams(window.location.search)
      if (query.get('batch') === '1') openBatch()
      if (query.get('import') === '1') openImport()
    }
  } catch (error) {
    ready = false
    failBoot(error)
    if (await sessionReady && new URLSearchParams(window.location.search).get('import') === '1') openImport()
  }
}

/* ---------------- events ---------------- */
dom.chapterSearch.addEventListener('input', () => {
  storyState.search = dom.chapterSearch.value
  storyState.chapterPage = 1
  renderChapterList()
})
dom.chapterList.addEventListener('click', (event) => {
  const button = event.target.closest('[data-chapter]')
  if (!button) return
  selectChapter(Number(button.dataset.chapter))
})
dom.chapterDownload.addEventListener('click', () => {
  if (!isLocal) return
  const chapter = currentChapters()[storyState.chapter]
  if (!chapter) return
  const keys = [...new Set(chapter.stories.map((story) => story.key).filter(Boolean))].sort()
  if (!keys.length) return
  void submitTask({ game: GAME, limit: 0, quality: 'all', layer: 'all', allow_version_change: true, story_keys: keys }, '剧情 · ' + (chapter.title || '本章'))
})
dom.chapterComplete.addEventListener('click', () => {
  const chapter = currentChapters()[storyState.chapter]
  void completeStoryResources(chapter?.stories)
})
dom.chapterRepair.addEventListener('click', () => {
  const chapter = currentChapters()[storyState.chapter]
  void repairStoryResources(chapter?.stories)
})
dom.detailComplete.addEventListener('click', () => {
  const character = archive?.characters.find((item) => String(item.id) === detailId)
  void completeStoryResources(character?.stories)
})
dom.detailRepair.addEventListener('click', () => {
  const character = archive?.characters.find((item) => String(item.id) === detailId)
  void repairStoryResources(character?.stories)
})
dom.storyEpList.addEventListener('click', (event) => {
  if (handleEpisodeDeleteClick(event)) return
  if (handleEpisodeDownloadClick(event)) return
  const button = event.target.closest('[data-episode]')
  if (!button) return
  selectEpisode(Number(button.dataset.episode))
})
dom.chapterPicker.addEventListener('click', openChapterSheet)
dom.chapterClose.addEventListener('click', () => closeLayer(true))
dom.sheetScrim.addEventListener('click', () => closeLayer(true))

document.addEventListener('click', (event) => {
  const arc = event.target.closest('[data-pa-arc]')
  if (!arc) return
  event.preventDefault()
  setArc(arc.dataset.paArc)
})

dom.chapterSheet.addEventListener('click', (event) => {
  const item = event.target.closest('[data-chapter-index]')
  if (!item) return
  selectChapter(Number(item.dataset.chapterIndex))
  closeLayer(true)
})

dom.search.addEventListener('input', () => {
  rosterState.q = dom.search.value
  renderRoster()
})

dom.sortBtn.addEventListener('click', () => {
  const index = ROSTER_SORTS.findIndex((item) => item.id === rosterState.sort)
  rosterState.sort = ROSTER_SORTS[(index + 1) % ROSTER_SORTS.length].id
  renderRoster()
})

dom.favOnly.addEventListener('click', () => {
  rosterState.favOnly = !rosterState.favOnly
  renderRoster()
})

dom.filterBtn.addEventListener('click', openFilterSheet)
dom.filterClose.addEventListener('click', () => closeLayer(true))
dom.filterScrim.addEventListener('click', () => closeLayer(true))
dom.filterApply.addEventListener('click', () => closeLayer(true))
dom.filterReset.addEventListener('click', () => {
  rosterState.filters.clear()
  syncFilterChips()
  dom.filterCount.textContent = '0'
  dom.filterCount.hidden = true
  renderRoster()
})

dom.resetFilters.addEventListener('click', () => {
  rosterState.q = ''
  rosterState.favOnly = false
  rosterState.filters.clear()
  dom.search.value = ''
  renderRoster()
})

dom.rosterGrid.addEventListener('click', (event) => {
  // 收藏按钮是角色卡的兄弟节点，不包在链接里；这里只处理它的点击。
  const favorite = event.target.closest('[data-fav-id]')
  if (favorite) {
    event.preventDefault()
    toggleFavorite(favorite.dataset.favId)
  }
})

dom.detailFav.addEventListener('click', () => {
  if (detailId) toggleFavorite(detailId)
})

dom.deleteCharacter.addEventListener('click', () => {
  const character = archive?.characters.find((item) => String(item.id) === detailId)
  if (!character) return
  openDeleteConfirm({
    kind: 'character', id: String(character.id), name: character.name || '角色 ' + character.id,
  }, dom.deleteCharacter)
})
dom.deleteCancel.addEventListener('click', cancelDeleteConfirm)
dom.deleteScrim.addEventListener('click', cancelDeleteConfirm)
dom.deleteSubmit.addEventListener('click', () => { void confirmDelete() })

dom.dlSprites.addEventListener('click', () => { void downloadCharacter('sprites') })
dom.dlVoice.addEventListener('click', () => { void downloadCharacter('voice') })
dom.dlStory.addEventListener('click', () => {
  const open = dom.dlStoryMenu.hidden
  dom.dlStoryMenu.hidden = !open
  dom.dlStory.setAttribute('aria-expanded', open ? 'true' : 'false')
})
dom.dlStoryAll.addEventListener('click', () => {
  closeStoryMenu()
  void downloadCharacter('story')
})
dom.dlStoryR18.addEventListener('click', () => {
  closeStoryMenu()
  void downloadCharacter('r18')
})

dom.switchBtn.addEventListener('click', () => {
  if (dom.switchPop.hidden) openSwitchPop()
  else closeSwitchPop()
})
dom.switchSearch.addEventListener('input', renderSwitchList)
dom.switchList.addEventListener('click', (event) => {
  const item = event.target.closest('[data-switch-id]')
  if (!item) return
  closeSwitchPop()
  go('/characters/' + item.dataset.switchId)
})
dom.prevChar.addEventListener('click', () => stepCharacter(-1))
dom.nextChar.addEventListener('click', () => stepCharacter(1))

document.addEventListener('click', (event) => {
  if (!dom.switchPop.hidden && !event.target.closest('.pa-switchbar')) closeSwitchPop()
  if (!dom.dlStoryMenu.hidden && !event.target.closest('#paDetailDownloads')) closeStoryMenu()
  if (!dom.gameSwitchMenu.hidden && !event.target.closest('.pa-switch-game')) setGameMenu(false)
})

document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape') return
  if (layerOpen()) {
    event.preventDefault()
    if (layerState.sheet === dom.deleteSheet) cancelDeleteConfirm()
    else closeLayer(true)
    return
  }
  if (!dom.switchPop.hidden) {
    event.preventDefault()
    closeSwitchPop()
    dom.switchBtn.focus({ preventScroll: true })
    return
  }
  if (!dom.dlStoryMenu.hidden) {
    event.preventDefault()
    closeStoryMenu()
    dom.dlStory.focus({ preventScroll: true })
    return
  }
  if (!dom.gameSwitchMenu.hidden) {
    event.preventDefault()
    setGameMenu(false)
    dom.gameSwitchBtn.focus({ preventScroll: true })
  }
})

document.addEventListener('keydown', (event) => {
  if (event.key !== 'Tab' || !layerOpen()) return
  const focusables = [...layerState.sheet.querySelectorAll(
    'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [href], [tabindex]:not([tabindex="-1"])',
  )].filter((node) => node.offsetParent !== null)
  if (focusables.length === 0) return
  const first = focusables[0]
  const last = focusables[focusables.length - 1]
  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault()
    last.focus()
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault()
    first.focus()
  }
})

document.addEventListener('click', (event) => {
  const chip = event.target.closest('[data-filter]')
  if (!chip) return
  toggleFilter(chip.dataset.filter)
})

document.addEventListener('click', (event) => {
  const link = event.target.closest('[data-pa-go]')
  if (!link) return
  event.preventDefault()
  go(link.dataset.paGo)
})

document.addEventListener('keydown', (event) => {
  if (event.key !== ' ' && event.key !== 'Enter') return
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
  const active = document.activeElement
  if (active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.tagName === 'SELECT' || active.isContentEditable)) return
  if (active && active.closest && active.closest('[data-player]')) return
  if (active && (active.tagName === 'BUTTON' || active.tagName === 'A')) return
  const player = keyboardPlayer()
  if (!player) return
  event.preventDefault()
  player.play()
})

dom.batchBtn.addEventListener('click', openBatch)
dom.pluginSettingsBtn.addEventListener('click', () => {
  syncTranslationControls()
  dom.settingsR18Mask.checked = readR18Masked()
  setPluginSettingsHint('')
  openLayer(dom.pluginSettingsSheet, dom.pluginSettingsScrim, dom.pluginSettingsBtn)
  // 主机设置在远程会返回 403;内容偏好不需要读主机设置。
  if (isLocal) void loadPluginSettings()
})
dom.pluginSettingsClose.addEventListener('click', () => closeLayer(true))
dom.pluginSettingsScrim.addEventListener('click', () => closeLayer(true))
dom.settingsLan.addEventListener('change', renderCurrentLanUrl)
dom.settingsPort.addEventListener('input', renderCurrentLanUrl)
dom.settingsAddress.addEventListener('input', renderCurrentLanUrl)
dom.settingsR18Mask.addEventListener('change', () => {
  const masked = dom.settingsR18Mask.checked
  writeR18Masked(masked)
  applyR18Mask(document.documentElement, masked)
})
dom.settingsSave.addEventListener('click', () => { void savePluginSettings() })
dom.translationEnabled.addEventListener('change', () => changeTranslationEnabled(dom.translationEnabled.checked))
dom.translationVariant.addEventListener('change', () => changeTranslationVariant(dom.translationVariant.value))
dom.translationRefresh.addEventListener('click', () => { void loadMasterTranslation({ refresh: true }) })

// 事件对象不能当成 hash 传进 applyRoute，否则会被解析成未知路由并跳回剧情。
window.addEventListener('hashchange', () => applyRoute())
window.addEventListener('popstate', () => applyRoute())

const sessionReady = readSessionLocal().then((local) => {
  isLocal = local
  document.documentElement.dataset.remote = local ? '0' : '1'
  dom.pluginSettingsBtn.hidden = false
  syncHostSettingsAvailability(local)
  syncTranslationControls()
  syncDeleteAvailability()
  syncStoryMaintenanceAvailability()
  if (local) {
    updateDock = mountGameUpdateDock({
      game: GAME,
      container: byId('paUpdateDock'),
      onTasks: openTasks,
      onBatch: openBatch,
      onImport: openImport,
      local,
    })
    initToolsToggle()
    void refreshTasks()
  }
  return local
})
void boot(sessionReady).then(() => {
  if (translationState.enabled && archive) void loadMasterTranslation()
  showLaunchNoticeOnce('dotabyss', {
    title: '像素深渊',
    message: '本页只读取本机档案；主线、支线与角色剧情按已下载内容显示。剧情播放器是自制实现，可能与官方客户端有细微差异；原生客户端的像素舞台没有搬过来。R18 封面跟随主页的遮罩设置。',
    tone: 'info',
    timeout: 10000,
  })
})
