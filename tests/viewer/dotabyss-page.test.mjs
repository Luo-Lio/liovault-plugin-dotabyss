import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'

import {
  PAGE_GAP,
  STORY_CHAPTER_PAGE_SIZE,
  STORY_EPISODE_PAGE_SIZE,
  clampPage,
  pageSlice,
  paginationSlots,
} from '../../viewer/app/games/dotabyss/story-pages.js'
import { characterStoryGroups } from '../../viewer/app/games/dotabyss/dotabyss-batch.js'
import { isR18Story } from '../../viewer/app/games/dotabyss/dotabyss-story-series.js'
import { pendingTaskProgress, taskTitle } from '../../viewer/app/games/dotabyss/dotabyss-tasks.js'
import { portraitEntries } from '../../viewer/app/games/dotabyss/character-gallery.js'
import { nextSegmentDialogue } from '../../viewer/app/games/dotabyss/storyui.js'

const html = readFileSync(new URL('../../viewer/app/games/dotabyss/index.html', import.meta.url), 'utf8')
const css = readFileSync(new URL('../../viewer/app/games/dotabyss/page.css', import.meta.url), 'utf8')
const js = readFileSync(new URL('../../viewer/app/games/dotabyss/page.js', import.meta.url), 'utf8')
const batchDownload = readFileSync(new URL('../../viewer/app/core/batch-download.js', import.meta.url), 'utf8')
const gallery = readFileSync(new URL('../../viewer/app/games/dotabyss/character-gallery.js', import.meta.url), 'utf8')
const cover = readFileSync(new URL('../../viewer/app/games/dotabyss/story-cover.js', import.meta.url), 'utf8')
const storyui = readFileSync(new URL('../../viewer/app/games/dotabyss/storyui.js', import.meta.url), 'utf8')

test('页面:剧情、角色与播放器模板都已就位', () => {
  assert.match(html, /href="\.\/page\.css"/u)
  assert.match(html, /src="\.\/page\.js"/u)
  for (const id of ['paApp', 'paStory', 'paCharacters', 'paRoster', 'paChar', 'paChapterList',
    'paStoryEpList', 'paRosterGrid', 'paPlayerTemplate', 'paStoryPlayer', 'paChapterSheet',
    'paAlert', 'paNavNote', 'paToast', 'paCharBody', 'paSearch', 'paFavOnly', 'paFilterSheet',
    'paDetailName', 'paToolsToggle', 'paTasksBtn', 'paTaskCount', 'paTaskScrim', 'paTaskSheet',
    'paTaskWorkers', 'paTaskRetention', 'paTaskSettingsForm', 'paTaskSheetBody',
    'paPluginSettingsBtn', 'paPluginSettingsSheet', 'paPluginSettingsScrim', 'paPluginSettingsClose',
    'paSettingsPort', 'paSettingsLan', 'paSettingsAddress', 'paSettingsR18Mask',
    'paSettingsHint', 'paSettingsLanUrl', 'paSettingsSave',
    'paTranslationEnabled', 'paTranslationVariant', 'paTranslationUpdated', 'paTranslationStatus',
    'paTranslationRefresh']) {
    assert.match(html, new RegExp(`id="${id}"`, 'u'), id)
  }
  for (const tab of ['story', 'characters']) {
    assert.match(html, new RegExp(`data-pa-tab="${tab}"`, 'u'), tab)
  }
  assert.doesNotMatch(html, /data-pa-tab="tavern"/u)
  assert.doesNotMatch(html, /paTavern|paMainPlayer|paSidePlayer/u)
  assert.match(html, /<template id="paPlayerTemplate">/u)
  assert.match(html, /data-role="notice"[^>]*aria-live="polite"/u)
  for (const role of ['stage', 'bg', 'cast', 'dialogue', 'narration', 'status', 'notice',
    'prev', 'play', 'next', 'stop', 'smooth', 'mosaic', 'fullscreen']) {
    assert.match(html, new RegExp(`data-role="${role}"`, 'u'), role)
  }
  assert.match(html, /class="pa-frame"[^>]*type="button"[^>]*data-role="stage"/u)
  assert.match(html, /data-role="stage"[^>]*aria-label="剧情舞台/u)
  assert.doesNotMatch(html, /data-role="slot-/u)
})

test('页面:page.js 读取的每个 id 都存在于 HTML', () => {
  const ids = new Set([...js.matchAll(/byId\('([^']+)'\)/gu)].map((match) => match[1]))
  assert.ok(ids.size > 0)
  for (const id of ids) assert.match(html, new RegExp(`id="${id}"`, 'u'), id)
})

test('剧情:当前章节可按需下载未完成的剧情素材', () => {
  assert.match(html, /<button class="pa-ep-download" id="paChapterDownload" type="button" aria-label="下载当前章节的剧情素材" hidden>/u)
  assert.match(js, /chapterDownload: byId\('paChapterDownload'\)/u)
  assert.match(js, /dom\.chapterDownload\.hidden = !isLocal \|\| !hasStoryKey \|\| chapter\.playable >= chapter\.stories\.length/u)
  assert.match(js, /dom\.chapterDownload\.hidden = true/u)
  assert.match(js, /allow_version_change: true, story_keys: keys \}, '剧情 · ' \+ \(chapter\.title \|\| '本章'\)/u)
  assert.match(js, /dom\.storyEpList\.addEventListener\('click',[\s\S]{0,180}?handleEpisodeDownloadClick\(event\)/u)
  assert.match(js, /list\.addEventListener\('click',[\s\S]{0,180}?handleEpisodeDownloadClick\(event\)/u)
  assert.match(js, /row\.append\(button, download, remove\)/u)
  assert.match(js, /download\.hidden = !isLocal \|\| downloadState\.hidden/u)
  assert.match(js, /download\.disabled = downloadState\.disabled/u)
  assert.match(js, /download\.setAttribute\('aria-label', titleResult\.fallback\s*\? downloadState\.ariaLabel \+ '。' \+ STORY_TITLE_FALLBACK_HELP\s*: downloadState\.ariaLabel\)/u)
  assert.match(css, /\.pa-ep-download-story:focus-visible/u)
  assert.match(css, /\.pa-ep-download-story:disabled/u)
})

test('角色详情:剧情下载菜单展开时不被按钮组裁切', () => {
  assert.match(html, /id="paDetailDownloads"[\s\S]{0,1200}?id="paDlStoryMenu"[\s\S]{0,400}?id="paDlStoryAll"[\s\S]{0,200}?id="paDlStoryR18"/u)
  assert.match(css, /\.pa-dl-cluster:has\(> \.pa-dl-menu:not\(\[hidden\]\)\)\s*\{\s*overflow:\s*visible;\s*\}/u)
})

test('剧情:进入角色剧情标签不默认起播,切走时停掉播放器', () => {
  assert.match(js, /charPlayer\?\.setQueue\(character\.stories, 0, \{[\s\S]{0,400}?\}, \{ autoplay: false \}\)/u)
  assert.match(js, /onTabChange: \(tab, previous\) => \{\s*if \(previous === 'story' && tab !== 'story'\) charPlayer\?\.stop\(\)/u)
  assert.match(js, /if \(currentView === 'story' && name !== 'story'\) storyPlayer\?\.stop\(\)/u)
})

test('马赛克:控制条按钮与档位切换都已接线', () => {
  assert.match(html, /data-role="mosaic"/u)
  assert.match(html, /data-role="mosaic-level"/u)
  assert.match(js, /nodes\.mosaic\.addEventListener\('click', \(\) => cycleMosaic\(\)\)/u)
})

test('剧情播放器:进度条按对白序号定位,拖动仅在松开时提交', () => {
  assert.match(html, /class="pa-track" data-role="progress" role="slider" tabindex="0"[^>]*aria-label="剧情进度"/u)
  assert.match(html, /aria-valuemin="0"[^>]*aria-valuemax="0"[^>]*aria-valuenow="0"[^>]*aria-valuetext=/u)
  assert.doesNotMatch(html, /class="pa-track"[^>]*aria-hidden="true"/u)
  assert.match(js, /nodes\.progress\.addEventListener\('pointerdown'/u)
  assert.match(js, /nodes\.progress\.addEventListener\('pointermove'/u)
  assert.match(js, /nodes\.progress\.addEventListener\('pointerup'/u)
  assert.match(js, /if \(target !== null && !seek\(target\)\) updateProgress\(\)/u)
  assert.match(js, /event\.key === 'ArrowLeft'/u)
  assert.match(js, /event\.key === 'ArrowRight'/u)
  assert.match(js, /event\.key === 'Home'/u)
  assert.match(js, /event\.key === 'End'/u)
  assert.match(css, /\.pa-track\s*\{[^}]*height:\s*16px[^}]*background:\s*transparent/u)
  assert.match(css, /\.pa-track::before\s*\{[^}]*height:\s*3px/u)
  assert.match(css, /\.pa-track:focus-visible/u)
  assert.match(css, /\.pa-track\[aria-disabled="true"\]/u)

  const { progressDialogueAt } = extractLocalFunctions(['progressDialogueAt'])
  const track = { getBoundingClientRect: () => ({ left: 100, width: 200 }) }
  assert.equal(progressDialogueAt(track, 100, 5), 0)
  assert.equal(progressDialogueAt(track, 200, 5), 2)
  assert.equal(progressDialogueAt(track, 300, 5), 4)
  assert.equal(progressDialogueAt(track, 50, 5), 0)
  assert.equal(progressDialogueAt(track, 350, 5), 4)
  assert.equal(progressDialogueAt(track, 200, 0), null)
})

test('跳过剧情:当前对白后的下一段定位与弹窗摘要均使用真实数据', () => {
  const program = {
    commands: [
      { op: 'message', dialogue: 0 },
      { op: 'segment' },
      { op: 'fade' },
      { op: 'message', dialogue: 1 },
      { op: 'message', dialogue: 2 },
    ],
    dialogue: 3,
  }
  assert.equal(nextSegmentDialogue(program, 0), 1)
  assert.equal(nextSegmentDialogue(program, 1), null)
  assert.equal(nextSegmentDialogue(program, -1), null)
  assert.equal(nextSegmentDialogue(null, 0), null)
  assert.match(storyui, /view\.setText\('Box\/TextTitle', title\)/u)
  assert.match(storyui, /view\.setText\('Box\/Contents\/Text',/u)
  assert.match(storyui, /view\.setText\('Box\/Contents\/TextNote',/u)
  assert.match(storyui, /const segmentTarget = nextSegmentDialogue\(program, engine\.line\)/u)
  assert.match(storyui, /typeof engine\.seek !== 'function'/u)
})

function extractLocalFunctions(names, context = {}) {
  const definitions = names.map((name) => {
    const asyncStart = js.indexOf(`async function ${name}(`)
    const start = asyncStart >= 0 ? asyncStart : js.indexOf(`function ${name}(`)
    assert.notEqual(start, -1, name)
    let depth = 0
    let opened = false
    for (let index = start; index < js.length; index += 1) {
      if (js[index] === '{') {
        opened = true
        depth += 1
      }
      if (js[index] === '}') depth -= 1
      if (opened && depth === 0) return js.slice(start, index + 1)
    }
    assert.fail(`function ${name} is not closed`)
  })
  return runInNewContext(`${definitions.join('\n')}; ({ ${names.join(', ')} })`, context)
}

test('删除资源:入口存在且非本机不可用', () => {
  assert.match(js, /dom\.deleteCharacter = el\('button', 'pa-delete-character', '删除该角色资源'\)/u)
  assert.match(js, /dom\.deleteSheet\.hidden = true/u)
  assert.match(js, /remove\.dataset\.paDeleteStory = 'true'/u)
  assert.match(js, /remove\.hidden = !isLocal \|\| !story\.key/u)
  assert.match(css, /\.pa-ep-row\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)\s+28px\s+28px/u)
  assert.match(css, /data-has-download="false"\]\[data-has-delete="false"/u)
  assert.match(css, /\.pa-ep-delete:focus-visible/u)

  const characterButton = { hidden: false }
  const storyButton = {
    hidden: false,
    dataset: { storyKey: 'hmr_11180100012' },
    closest: () => row,
  }
  const row = { dataset: {} }
  const document = {
    querySelectorAll: (selector) => selector === '[data-pa-delete-story]' ? [storyButton] : [],
  }
  const { syncDeleteAvailability } = extractLocalFunctions(['syncDeleteAvailability'], {
    dom: { deleteCharacter: characterButton },
    document,
    isLocal: false,
  })
  syncDeleteAvailability()
  assert.equal(characterButton.hidden, true)
  assert.equal(storyButton.hidden, true)
  assert.equal(row.dataset.hasDelete, 'false')
})

test('回退剧情标题会附带提示,标题恢复为正常值后清理提示属性', () => {
  const attributes = new Map()
  const element = {
    getAttribute: (name) => attributes.get(name) ?? null,
    setAttribute: (name, value) => attributes.set(name, String(value)),
    removeAttribute: (name) => attributes.delete(name),
  }
  const { setStoryTitleMetadata } = extractLocalFunctions(['setStoryTitleMetadata'], {
    STORY_TITLE_FALLBACK_HELP: '官方剧情脚本没有提供标题，汉化无法补出；可在 dotabyss/overrides/story-titles.json 补录',
    storyTitleAttributeDefaults: new WeakMap(),
  })

  setStoryTitleMetadata(element, { text: '卡緹爾的剧情', fallback: true })
  assert.match(element.getAttribute('title'), /dotabyss\/overrides\/story-titles\.json/u)
  assert.match(element.getAttribute('aria-label'), /卡緹爾的剧情/u)
  setStoryTitleMetadata(element, { text: '人工标题', fallback: false })
  assert.equal(element.getAttribute('title'), null)
  assert.equal(element.getAttribute('aria-label'), null)
})

test('单集下载:状态区分已下载、仅缺音频、受阻与无 key', () => {
  const { episodeDownloadState, isAudioMissing } = extractLocalFunctions(
    ['episodeDownloadState', 'isAudioMissing'],
    { AUDIO_MISSING_PREFIXES: ['语音:', 'BGM:', '背景语音:', '音效:'] },
  )
  const done = episodeDownloadState({ key: 'hmn_1', title: '已完成', playable: true, missing: [], blockers: [] })
  assert.equal(done.hidden, false)
  assert.equal(done.disabled, true)
  assert.equal(done.title, '本集已下载')

  const audio = episodeDownloadState({ key: 'hmn_2', title: '缺音频', playable: true, missing: ['语音: voice.ogg'], blockers: [] })
  assert.equal(audio.disabled, false)
  assert.equal(audio.title, '补全本集音频')

  const blocked = episodeDownloadState({ key: 'hmn_3', title: '受阻', playable: false, missing: [], blockers: ['缺少剧情脚本'] })
  assert.equal(blocked.disabled, false)
  assert.equal(blocked.title, '下载本集剧情素材：缺少剧情脚本')
  assert.match(blocked.ariaLabel, /下载「受阻」的剧情素材/u)

  const noKey = episodeDownloadState({ title: '无键', playable: false, missing: [], blockers: [] })
  assert.equal(noKey.hidden, true)
  assert.equal(noKey.disabled, false)
  assert.equal(isAudioMissing('BGM: theme.ogg'), true)
})

test('剧情资源入口:单集下载、补全与修复提交各自精确 payload', async () => {
  const submissions = []
  const toasts = []
  const { downloadStory, completeStoryResources, repairStoryResources } = extractLocalFunctions(
    ['downloadStory', 'storyCompletionKeys', 'isAudioMissing', 'completeStoryResources', 'repairStoryResources'],
    {
      isLocal: true,
      GAME: 'dotabyss',
      showToast: (message) => toasts.push(message),
      submitTask: async (...args) => { submissions.push(args); return true },
      brokenStoryKeys: new Set(['hmn_4']),
    },
  )

  assert.equal(await downloadStory('hmn_1', '单集甲'), true)
  assert.equal(await completeStoryResources([
    { key: 'hmn_2', playable: false, missing: [], blockers: [] },
    { key: 'hmn_2', playable: true, missing: ['语音: voice.ogg'], blockers: [] },
    { key: 'hmn_3', playable: true, missing: [], blockers: [] },
    { playable: false, missing: ['素材'], blockers: [] },
  ]), true)
  assert.equal(await completeStoryResources([{ key: 'hmn_3', playable: true, missing: [], blockers: [] }]), false)
  assert.equal(await repairStoryResources([
    { key: 'hmn_5', playable: true, missing: [], blockers: [] },
    { key: 'hmn_6', playable: true, missing: [], blockers: [] },
    { key: 'hmn_5', playable: true, missing: [], blockers: [] },
  ]), true)
  assert.deepEqual(JSON.parse(JSON.stringify(submissions)), [
    [{
      game: 'dotabyss', story_keys: ['hmn_1'], limit: 0, quality: 'all', layer: 'all', allow_version_change: true, repair_missing: true,
    }, '剧情 · 单集甲'],
    [{
      game: 'dotabyss', story_keys: ['hmn_2', 'hmn_4'], limit: 0, quality: 'all', layer: 'all', allow_version_change: true, repair_missing: true,
    }, '补全剧情资源'],
    [{ game: 'dotabyss', action: 'repair' }, '修复剧情资源'],
    [{
      game: 'dotabyss', story_keys: ['hmn_5', 'hmn_6'], limit: 0, quality: 'all', layer: 'all', allow_version_change: true, repair_missing: true,
    }, '补全剧情资源'],
  ])
  assert.deepEqual(toasts, ['本页剧情资源已完整'])
  assert.match(js, /修复代际身份后重新下载本页剧情资源/u)
  const { viewTaskPayload } = extractLocalFunctions(['viewTaskPayload'])
  const repairPayload = { game: 'dotabyss', action: 'repair' }
  assert.equal(viewTaskPayload(repairPayload), repairPayload)

  const tracked = []
  let startedPayload = null
  const { submitTask } = extractLocalFunctions(['submitTask'], {
    isLocal: true,
    viewTaskPayload: (payload) => payload,
    startTask: async (payload) => { startedPayload = payload; return 'repair-id' },
    trackViewTask: (id, kind) => tracked.push([id, kind]),
    openTasks: () => {},
    showToast: () => {},
    errorMessage: String,
  })
  assert.equal(await submitTask(repairPayload, '修复剧情资源'), true)
  assert.deepEqual(JSON.parse(JSON.stringify(startedPayload)), repairPayload)
  assert.deepEqual(tracked, [['repair-id', 'repair']])
})

test('播放缺件:素材 404 时记住当前集,供补全资源重新提交', () => {
  const broken = new Set(['hmn_old'])
  const { markBrokenStory } = extractLocalFunctions(['markBrokenStory'], {
    story: { key: 'hmr_10040100022' },
    brokenStoryKeys: broken,
  })
  markBrokenStory()
  assert.deepEqual([...broken], ['hmn_old', 'hmr_10040100022'])
  const empty = extractLocalFunctions(['markBrokenStory'], {
    story: null,
    brokenStoryKeys: new Set(),
  })
  empty.markBrokenStory()
  assert.match(js, /onLive2dNotice: \(reason\) => \{[\s\S]{0,260}markBrokenStory\(\)/u)
  assert.match(js, /if \(failed\.length\) markBrokenStory\(\)/u)
})

test('删除资源:单集删除点击阻止行选集冒泡', () => {
  const calls = []
  const button = {
    dataset: { storyKey: 'hmr_11180100012', storyTitle: '深渊来信' },
  }
  const event = {
    target: { closest: (selector) => selector === '[data-pa-delete-story]' ? button : null },
    preventDefault: () => calls.push('prevent'),
    stopPropagation: () => calls.push('stop'),
  }
  const { handleEpisodeDeleteClick } = extractLocalFunctions(['handleEpisodeDeleteClick'], {
    isLocal: true,
    openDeleteConfirm: (target, trigger) => calls.push([target.kind, target.key, target.name, trigger === button]),
  })
  assert.equal(handleEpisodeDeleteClick(event), true)
  assert.deepEqual(calls, [
    'prevent',
    'stop',
    ['story', 'hmr_11180100012', '深渊来信', true],
  ])
})

test('删除资源:确认提交精确角色与归并单集 payload,取消不提交', async () => {
  const submissions = []
  const closes = []
  const layerState = { sheet: null }
  const makeControl = () => ({ disabled: false, textContent: '', setAttribute() {} })
  const dom = {
    deleteSheet: {},
    deleteScrim: {},
    deleteTitle: makeControl(),
    deleteCopy: makeControl(),
    deleteSubmit: makeControl(),
    deleteCancel: makeControl(),
  }
  const context = {
    isLocal: true,
    GAME: 'dotabyss',
    dom,
    deleteConfirmState: { target: null, busy: false },
    layerState,
    openLayer: (sheet) => { layerState.sheet = sheet },
    closeLayer: (restoreFocus) => {
      closes.push(restoreFocus)
      layerState.sheet = null
    },
    submitTask: async (...args) => {
      submissions.push(args)
      return true
    },
    errorMessage: (error) => String(error),
    showToast: () => {},
  }
  const { openDeleteConfirm, submitDeleteRequest, cancelDeleteConfirm, confirmDelete } = extractLocalFunctions(
    ['openDeleteConfirm', 'submitDeleteRequest', 'cancelDeleteConfirm', 'confirmDelete'], context,
  )

  openDeleteConfirm({ kind: 'story', key: 'hmr_11180100012', name: '深渊来信' }, {})
  assert.match(dom.deleteCopy.textContent, /单集剧情脚本及本集独占资源/u)
  assert.match(dom.deleteCopy.textContent, /共用的素材会保留/u)
  assert.match(dom.deleteCopy.textContent, /角色级立绘、语音不在本次删除目标内/u)
  assert.equal(await confirmDelete(), true)
  assert.equal(JSON.stringify(submissions.pop()), JSON.stringify([
    { game: 'dotabyss', action: 'delete', delete_stories: ['hmr_11180100012'] },
    '单集「深渊来信」资源',
  ]))

  openDeleteConfirm({ kind: 'character', id: '111801000', name: '角色甲' }, {})
  assert.equal(dom.deleteTitle.textContent, '删除角色资源')
  assert.match(dom.deleteCopy.textContent, /剧情、专属语音与立绘/u)
  assert.match(dom.deleteCopy.textContent, /仍被其他剧情引用的立绘会保留/u)
  assert.match(dom.deleteCopy.textContent, /其他角色与无关剧情不在本次删除目标内/u)
  assert.match(dom.deleteCopy.textContent, /不可撤销/u)
  assert.equal(await confirmDelete(), true)
  assert.equal(JSON.stringify(submissions.pop()), JSON.stringify([
    { game: 'dotabyss', action: 'delete', delete_characters: ['111801000'] },
    '角色「角色甲」资源',
  ]))
  assert.deepEqual(closes, [false, false])

  openDeleteConfirm({ kind: 'story', key: 'hmr_11180100012', name: '深渊来信' }, {})
  cancelDeleteConfirm()
  assert.equal(context.deleteConfirmState.target, null)
  assert.deepEqual(submissions, [])
  assert.equal(closes.at(-1), true)
})

test('删除资源:提交忙碌时禁用控件并阻止重复提交', async () => {
  const submissions = []
  let finishSubmission
  const dom = {
    deleteSheet: {},
    deleteSubmit: { disabled: false, textContent: '确认删除' },
    deleteCancel: { disabled: false },
  }
  const context = {
    isLocal: true,
    GAME: 'dotabyss',
    dom,
    deleteConfirmState: {
      target: { kind: 'character', id: '111801000', name: '角色甲' },
      busy: false,
    },
    layerState: { sheet: null },
    submitTask: (payload) => {
      submissions.push(payload)
      return new Promise((resolve) => { finishSubmission = resolve })
    },
  }
  const { confirmDelete } = extractLocalFunctions(
    ['submitDeleteRequest', 'confirmDelete'], context,
  )

  const first = confirmDelete()
  assert.equal(context.deleteConfirmState.busy, true)
  assert.equal(dom.deleteSubmit.disabled, true)
  assert.equal(dom.deleteSubmit.textContent, '正在提交…')
  assert.equal(dom.deleteCancel.disabled, true)
  assert.equal(await confirmDelete(), false)
  assert.equal(submissions.length, 1)
  finishSubmission(true)
  assert.equal(await first, true)
})

test('删除任务卡:按单角色和单集目录标题显示目标名', () => {
  const archive = {
    main: [],
    side: [],
    characters: [
      { id: '111801000', name: '角色甲', stories: [] },
    ],
  }
  assert.equal(taskTitle({ scope: { action: 'delete', delete_characters: ['111801000'] } }, { archive }), '删除资源 · 角色甲')
  archive.main.push({ stories: [{ key: 'hmr_11180100012', title: '深渊来信' }] })
  assert.equal(taskTitle({ scope: { action: 'delete', delete_stories: ['hmr_11180100012'] } }, { archive }), '删除资源 · 深渊来信')
})

test('角色资源:可下载语音不冒充已下载,剧情按可播放数显示', () => {
  const { rosterVoiceInfo, storyResourceInfo } = extractLocalFunctions(['rosterVoiceInfo', 'storyResourceInfo'])
  const voicePending = rosterVoiceInfo({ roster: { voice: null, voiceGroups: ['hmn_100000001'] } })
  assert.equal(voicePending.available, false)
  assert.equal(voicePending.downloadable, true)
  assert.equal(voicePending.text, '未下载 · 1 组可下载')

  const voiceDownloaded = rosterVoiceInfo({ roster: { voice: { count: 3 }, voiceGroups: ['hmn_100000001'] } })
  assert.equal(voiceDownloaded.available, true)
  assert.equal(voiceDownloaded.text, '3 条语音')

  const voiceGroupsDone = rosterVoiceInfo(
    { roster: { voice: null, voiceGroups: ['hmr_100000001'] } },
    [],
  )
  assert.equal(voiceGroupsDone.available, true)
  assert.equal(voiceGroupsDone.downloadable, false)
  assert.equal(voiceGroupsDone.text, '1 组语音已下载')

  const voiceGroupsPending = rosterVoiceInfo(
    { roster: { voice: null, voiceGroups: ['hmr_100000001', 'outv_100000001'] } },
    ['outv_100000001'],
  )
  assert.equal(voiceGroupsPending.available, false)
  assert.equal(voiceGroupsPending.downloadable, true)
  assert.equal(voiceGroupsPending.text, '未下载 · 1 组可下载')

  const noPlayable = storyResourceInfo([{ playable: false }, { playable: false }])
  assert.equal(noPlayable.pending, true)
  assert.equal(noPlayable.complete, false)
  assert.equal(noPlayable.text, '未下载 · 2 段')

  const partiallyPlayable = storyResourceInfo([{ playable: true }, { playable: false }, { playable: true }])
  assert.equal(partiallyPlayable.ok, true)
  assert.equal(partiallyPlayable.complete, false)
  assert.equal(partiallyPlayable.text, '2/3 可播放')

  const fullyPlayable = storyResourceInfo([{ playable: true }, { playable: true }])
  assert.equal(fullyPlayable.complete, true)
  assert.equal(fullyPlayable.text, '2 段')
})

test('角色资源:只有图标不算立绘已下载', () => {
  const { portraitResourceInfo } = extractLocalFunctions(['portraitResourceInfo'], {
    portraitEntries,
    assetUrl: (path) => path || '',
  })
  const iconOnly = portraitResourceInfo({
    roster: {
      skins: [{
        label: '基本',
        art_id: '111901001',
        variants: { G: {
          art_id: '111901001G',
          key: 'CharaStand111901001G.prefab',
          image: null,
          scene: null,
          icon: 'icon.png',
        } },
      }],
    },
  })
  assert.equal(iconOnly.downloaded, 0)
  assert.equal(iconOnly.downloadable, 1)
  assert.equal(iconOnly.pending, true)
  assert.equal(iconOnly.text, '未下载 · 1 张可下载')

  const downloaded = portraitResourceInfo({
    roster: {
      skins: [{
        label: '基本',
        art_id: '100100100',
        variants: { G: {
          art_id: '100100100G',
          key: 'CharaStand100100100G.prefab',
          image: 'assets/chara.png',
          scene: null,
          icon: 'icon.png',
        } },
      }],
    },
  })
  assert.equal(downloaded.downloaded, 1)
  assert.equal(downloaded.complete, true)
  assert.equal(downloaded.text, '1 张')
})

test('角色详情:已全部可播时剧情入口仍启用并标记完成', () => {
  const makeButton = () => ({
    disabled: true,
    title: '',
    dataset: {},
    attributes: {},
    setAttribute(name, value) { this.attributes[name] = value },
    removeAttribute(name) {
      delete this.attributes[name]
      if (name === 'title') this.title = ''
    },
  })
  const makeDom = () => ({
    dlSprites: makeButton(),
    dlVoice: makeButton(),
    dlStory: makeButton(),
    dlStoryAll: makeButton(),
    dlStoryR18: makeButton(),
  })
  const runUpdate = (character) => {
    const dom = makeDom()
    const { updateDetailDownloads } = extractLocalFunctions(
      ['updateDetailDownloads', 'storyResourceInfo', 'rosterVoiceInfo'],
      {
        dom,
        batchGroups: {},
        storyGroups: characterStoryGroups([character]),
        syncDeleteAvailability: () => {},
        syncStoryMaintenanceAvailability: () => {},
        isR18Story,
        characterName: (item) => item.name,
      },
    )
    updateDetailDownloads(character)
    return dom
  }
  const character = {
    id: '1',
    name: 'Alice',
    roster: { voice: null, voiceGroups: [] },
    stories: [
      { key: 'hmn_10010010001', playable: true },
      { key: 'hmn_10010010002', playable: true },
      { key: 'men_10010010003', playable: true },
      { key: 'men_10010010004', playable: true },
      { key: 'hmr_10010010005', playable: true },
      { key: 'hmr_10010010006', playable: true },
      { key: 'hmr_10010010007', playable: true },
    ],
  }
  const dom = runUpdate(character)
  assert.deepEqual(characterStoryGroups([character])['1'], { story: [], r18: [] })
  assert.equal(dom.dlStory.disabled, false)
  assert.equal(dom.dlStoryAll.disabled, false)
  assert.equal(dom.dlStoryR18.disabled, false)
  assert.equal(dom.dlStory.title, '剧情已全部下载')
  assert.equal(dom.dlStoryAll.title, '剧情已全部下载')
  assert.equal(dom.dlStoryR18.title, 'R18 剧情已全部下载')

  const noR18 = runUpdate({ ...character, id: '2', stories: character.stories.slice(0, 4) })
  assert.equal(noR18.dlStory.disabled, false)
  assert.equal(noR18.dlStoryAll.disabled, false)
  assert.equal(noR18.dlStoryR18.disabled, true)

  const empty = runUpdate({ ...character, id: '3', stories: [] })
  assert.equal(empty.dlStory.disabled, true)
  assert.equal(empty.dlStoryAll.disabled, true)
  assert.equal(empty.dlStoryR18.disabled, true)
})

test('角色下载:已全部可播时提示完成,无剧情时提示没有可下载项', async () => {
  const playable = {
    id: '1',
    name: 'Alice',
    stories: [
      { key: 'hmn_10010010001', playable: true },
      { key: 'men_10010010002', playable: true },
      { key: 'hmr_10010010003', playable: true },
    ],
  }
  const empty = { id: '2', name: 'Bob', stories: [] }
  const runDownload = async (character) => {
    const toasts = []
    const submissions = []
    const { downloadCharacter } = extractLocalFunctions(['downloadCharacter'], {
      isLocal: true,
      archive: { characters: [character] },
      detailId: character.id,
      batchGroups: {},
      storyGroups: characterStoryGroups([character]),
      isR18Story,
      GAME: 'dotabyss',
      characterName: (item) => item.name,
      showToast: (message) => toasts.push(message),
      submitTask: async (...args) => submissions.push(args),
    })
    await downloadCharacter('story')
    await downloadCharacter('r18')
    return { submissions, toasts }
  }

  assert.deepEqual(await runDownload(playable), {
    submissions: [],
    toasts: ['Alice的剧情已全部下载。', 'Alice的 R18 剧情已全部下载。'],
  })
  assert.deepEqual(await runDownload(empty), {
    submissions: [],
    toasts: ['Bob没有可下载的剧情。', 'Bob没有可下载的剧情。'],
  })
})

test('页面:角色筛选与卡片摘要按实际下载状态显示', () => {
  assert.match(js, /label: '有语音资源', test: \(character\) => rosterVoiceInfo\(character, batchGroups\[String\(character\.id\)\]\?\.voice\)\.downloadable/u)
  assert.match(js, /const voiceDownloadable = archive\.characters\.filter\(\(character\) => rosterVoiceInfo\(character, batchGroups\[String\(character\.id\)\]\?\.voice\)\.downloadable\)\.length/u)
  assert.match(js, /已下载 \$\{voices\} 条语音 · \$\{voiceDownloadable\} 名可下载语音/u)
  assert.match(js, /resources\.filter\(\(resource\) => !resource\.complete\)/u)
  assert.match(js, /Number\(right\.label === '语音'\) - Number\(left\.label === '语音'\)/u)
  assert.match(js, /complete: voice\.available/u)
  assert.match(js, /pending: !voice\.available && voice\.downloadable/u)
  assert.match(js, /const r18Stories = character\.stories\.filter\(isR18Story\)/u)
  assert.match(js, /row\.dataset\.state = resource\.ok \? 'ok' : \(resource\.pending \? 'pending' : 'none'\)/u)
  assert.match(css, /\.pa-res-row\[data-state="pending"\]/u)
  assert.match(css, /\.pa-card-res\[data-summary-state="pending"\]/u)
  assert.match(js, /voice\.count === 0 && groups\.voice\.length > 0/u)
  assert.match(js, /语音未下载，点击下载/u)
  assert.match(js, /setStoryState\([\s\S]{0,50}dom\.dlStoryR18, r18Info,/u)
})

test('页面:分集列表区分画面缺失与仅音频未缓存', () => {
  assert.match(js, /const AUDIO_MISSING_PREFIXES = Object\.freeze\(\['语音:', 'BGM:', '背景语音:', '音效:'\]\)/u)
  assert.match(js, /function isAudioMissing\(item\)/u)
  assert.match(js, /可播放 · 缺 ' \+ missingOther\.length \+ ' 项素材/u)
  assert.match(js, /可播放 · 音频未缓存 ' \+ missingAudio\.length \+ ' 项/u)
  assert.match(js, /missingAudio = story\.missing\.filter\(isAudioMissing\)/u)
  assert.match(js, /button\.title = notices\.join\('；'\)/u)
})

test('页面:任务队列说明与重复范围冲突反馈明确', () => {
  assert.match(html, /同一游戏的下载任务按提交顺序执行；可以继续新建，后来的任务会显示等待中。/u)
  assert.match(html, /aria-describedby="paTaskSheetNote paTaskQueueNote"/u)
  assert.match(js, /HTTP 409\\b/u)
  assert.match(js, /相同范围的下载已在任务队列中，可在任务面板查看。/u)
  assert.match(js, /openTasks\(\)[\s\S]{0,240}相同范围的下载已在任务队列中/u)
})

test('页面:下载完成后按 overlay 增量刷新,播放期间延后', () => {
  assert.match(js, /window\.location\.reload\s*\(/u)
  assert.match(js, /async function refreshCatalogFromOverlay\(\)/u)
  assert.match(js, /mergeOverlayEntries\(library\.baseEntries, overlay\?\.entries\)/u)
  assert.match(js, /library\.baseEntries = library\.index\.entries\.slice\(\)/u)

  const checkViewReload = js.match(/function checkViewReload\(tasks\) \{[\s\S]*?\n\}/u)?.[0] ?? ''
  assert.notEqual(checkViewReload, '')
  assert.doesNotMatch(checkViewReload, /progress\.(?:done|waiting)/u)
  const pending = new Set(['done', 'running', 'failed'])
  const pendingDeleteTasks = new Set()
  const pendingRepairTasks = new Set()
  const refreshes = []
  const { checkViewReload: checkTasks } = extractLocalFunctions(['checkViewReload'], {
    pendingViewTasks: pending,
    pendingDeleteTasks,
    pendingRepairTasks,
    pendingTaskProgress,
    pendingDeleteGenerationCheck: false,
    pendingRepairReload: false,
    stopViewTaskPoll: () => {},
    requestCatalogRefresh: () => refreshes.push('soft'),
  })
  checkTasks([
    { id: 'done', state: 'done' },
    { id: 'running', state: 'running' },
    { id: 'failed', state: 'failed' },
  ])
  assert.deepEqual(refreshes, ['soft'])
  assert.deepEqual([...pending], ['running'])
  checkTasks([
    { id: 'running', state: 'running' },
  ])
  assert.deepEqual(refreshes, ['soft'])
  assert.deepEqual([...pending], ['running'])

  const deletionPending = new Set(['delete'])
  const deletionIds = new Set(['delete'])
  const deletionState = { value: false }
  const deletionContext = {
    pendingViewTasks: deletionPending,
    pendingDeleteTasks: deletionIds,
    pendingRepairTasks: new Set(),
    pendingTaskProgress,
    stopViewTaskPoll: () => {},
    pendingDeleteGenerationCheck: false,
    pendingRepairReload: false,
    requestCatalogRefresh: () => { deletionState.value = true },
  }
  const { checkViewReload: checkDeletion } = extractLocalFunctions(['checkViewReload'], deletionContext)
  checkDeletion([{ id: 'delete', state: 'done' }])
  assert.equal(deletionContext.pendingDeleteGenerationCheck, true)
  assert.equal(deletionState.value, true)

  let reloads = 0
  const repairPending = new Set(['repair'])
  const repairIds = new Set(['repair'])
  const repairContext = {
    pendingViewTasks: repairPending,
    pendingDeleteTasks: new Set(),
    pendingRepairTasks: repairIds,
    pendingTaskProgress,
    stopViewTaskPoll: () => {},
    pendingDeleteGenerationCheck: false,
    pendingRepairReload: false,
    isViewPlayerBusy: () => false,
    pendingCatalogRefresh: false,
    catalogRefreshPromise: null,
    catalogRefreshAgain: false,
    viewReloadTimer: null,
    window: { location: { reload: () => { reloads += 1 } } },
    requestCatalogRefresh: null,
  }
  const { checkViewReload: checkRepair, requestCatalogRefresh } = extractLocalFunctions(
    ['checkViewReload', 'requestCatalogRefresh'], repairContext,
  )
  repairContext.requestCatalogRefresh = requestCatalogRefresh
  checkRepair([{ id: 'repair', state: 'done' }])
  assert.equal(reloads, 1)
  assert.equal(repairContext.pendingRepairReload, false)

  // 修复后还有排队的补全:先不重载,等补全结束再一起刷新。
  let chainedReloads = 0
  const chainedContext = {
    pendingViewTasks: new Set(['repair-2', 'download-2']),
    pendingDeleteTasks: new Set(),
    pendingRepairTasks: new Set(['repair-2']),
    pendingTaskProgress,
    stopViewTaskPoll: () => {},
    pendingDeleteGenerationCheck: false,
    pendingRepairReload: false,
    isViewPlayerBusy: () => false,
    pendingCatalogRefresh: false,
    catalogRefreshPromise: null,
    catalogRefreshAgain: false,
    viewReloadTimer: null,
    window: { location: { reload: () => { chainedReloads += 1 } } },
    requestCatalogRefresh: null,
  }
  const { checkViewReload: checkChained, requestCatalogRefresh: chainedRefresh } = extractLocalFunctions(
    ['checkViewReload', 'requestCatalogRefresh'], chainedContext,
  )
  chainedContext.requestCatalogRefresh = chainedRefresh
  checkChained([{ id: 'repair-2', state: 'done' }, { id: 'download-2', state: 'running' }])
  assert.equal(chainedReloads, 0)
  assert.equal(chainedContext.pendingRepairReload, true)
  checkChained([{ id: 'download-2', state: 'done' }])
  assert.equal(chainedReloads, 1)
  assert.equal(chainedContext.pendingRepairReload, false)

  const cancelledContext = {
    ...repairContext,
    pendingViewTasks: new Set(['repair-cancelled']),
    pendingRepairTasks: new Set(['repair-cancelled']),
    pendingRepairReload: false,
  }
  const { checkViewReload: checkCancelledRepair } = extractLocalFunctions(
    ['checkViewReload', 'requestCatalogRefresh'], cancelledContext,
  )
  checkCancelledRepair([{ id: 'repair-cancelled', state: 'cancelled' }])
  assert.equal(reloads, 1)

  const failedContext = {
    ...repairContext,
    pendingViewTasks: new Set(['repair-failed']),
    pendingRepairTasks: new Set(['repair-failed']),
    pendingRepairReload: false,
  }
  const { checkViewReload: checkFailedRepair } = extractLocalFunctions(
    ['checkViewReload', 'requestCatalogRefresh'], failedContext,
  )
  checkFailedRepair([{ id: 'repair-failed', state: 'failed' }])
  assert.equal(reloads, 1)

  assert.match(js, /function deleteGenerationChanged\(overlay, activeGeneration, generation\)/u)
  const { deleteGenerationChanged } = extractLocalFunctions(['deleteGenerationChanged'])
  assert.equal(deleteGenerationChanged({ generation: 'g2' }, 'g1', 'g1'), true)
  assert.equal(deleteGenerationChanged({ generation: 'g1' }, 'g1', 'g1'), false)
  assert.equal(deleteGenerationChanged(null, 'g2', 'g1'), true)

  assert.match(js, /function deferCatalogRefresh\(\) \{[\s\S]{0,160}pendingCatalogRefresh = true/u)
  assert.match(js, /isBusy: \(\) => status === 'playing' \|\| status === 'ready' \|\| status === 'loading'/u)
  assert.match(js, /function isViewPlayerBusy\(\) \{\s*return Boolean\(storyPlayer\?\.isBusy\?\.\(\) \|\| charPlayer\?\.isBusy\?\.\(\)\)/u)
  assert.match(js, /function requestCatalogRefresh\(\) \{\s*if \(pendingRepairReload\) \{\s*pendingRepairReload = false\s*window\.location\.reload\(\)/u)
  assert.match(js, /if \(isViewPlayerBusy\(\)\) \{\s*deferCatalogRefresh\(\)/u)
  assert.match(js, /if \(pendingCatalogRefresh\) resumePendingCatalogRefresh\(\)/u)
})

test('页面:不加载远端资源,不自带内联样式或脚本', () => {
  assert.doesNotMatch(html, /https?:\/\//u)
  assert.doesNotMatch(html, /<style[\s>]/iu)
  assert.doesNotMatch(html, /\sstyle=/iu)
  assert.doesNotMatch(css, /@import/iu)
  assert.doesNotMatch(css, /url\(\s*['"]?(?:https?:)?\/\//iu)
  assert.doesNotMatch(js, /innerHTML/u)
  assert.doesNotMatch(js, /document\.write/u)
  assert.doesNotMatch(js, /eval\(/u)
})

test('页面:Spine runtime 使用先于模块脚本的同源本地脚本', () => {
  const runtimeAt = html.indexOf('<script src="/vendor/spine41/spine-webgl.js"></script>')
  const moduleAt = html.indexOf('<script type="module" src="./page.js"></script>')
  assert.notEqual(runtimeAt, -1)
  assert.ok(moduleAt > runtimeAt)
  assert.equal([...html.matchAll(/<script\s+[^>]*src="\/vendor\/spine(?:41)?\/spine-webgl\.js"/gu)].length, 1)
  assert.doesNotMatch(html, /src="\/vendor\/spine\/spine-webgl\.js"/u)
  assert.doesNotMatch(html, /<script\s+[^>]*src="https?:\/\//iu)
})

test('页面:模块只引用同源相对文件,不直连外部地址', () => {
  for (const match of js.matchAll(/from\s+['"]([^'"]+)['"]/gu)) {
    assert.match(match[1], /^\.\.?\//u, match[1])
  }
  assert.doesNotMatch(js, /fetch\(\s*['"]https?:/u)
  assert.doesNotMatch(js, /new\s+WebSocket|EventSource/u)
})

test('页面:启动优先读分片索引,带条目状态,缺失时退回完整索引', () => {
  assert.match(js, /import \{ loadViewIndex \} from '\.\.\/\.\.\/core\/view-index\.js'/u)
  assert.match(js, /loadViewIndex\(library\.root, GAME, manifestGame\.generation, \{ entryState: true \}\)/u)
  assert.match(js, /if \(view && view\.source === 'split' && view\.entryState && view\.sourceIdentity\) \{/u)
  assert.match(js, /library\.index = await loadGeneration\(library\.root, GAME, manifestGame\.generation\)/u)
})

test('角色鉴赏:只保留立绘、语音与剧情三个页签,不再加载 Live2D', () => {
  assert.match(gallery, /\{ key: 'art', label: '立绘'/u)
  assert.match(gallery, /\{ key: 'voice', label: '语音'/u)
  assert.match(gallery, /\{ key: 'story', label: '剧情'/u)
  assert.doesNotMatch(gallery, /key: 'live'/u)
  assert.doesNotMatch(gallery, /LiveStage|Live2D|live2dPixelBudget/u)
})

test('批量下载:四种分类,仅 R18 是剧情子项,剧情与仅 R18 合并为一个任务', () => {
  for (const [id, label] of [['sprites', '立绘'], ['voice', '语音'], ['story', '剧情'], ['r18', '仅 R18']]) {
    assert.match(js, new RegExp(`id: '${id}',[\\s\\S]{0,40}?label: '${label}'`, 'u'))
  }
  assert.match(js, /id: 'r18',[\s\S]{0,80}?parent: 'story'/u)
  assert.match(js, /仅 R18 是剧情下的子项/u)
  assert.match(js, /角色剧情及其引用素材（含日常与 R18）/u)
  assert.match(js, /只取角色剧情中的 R18 部分/u)
  assert.doesNotMatch(js, /酒馆/u)
  assert.match(js, /allow_version_change: true,\s*story_keys:\s*uniqueStoryKeys/u)
  assert.match(js, /stories\.story\.length \+ stories\.r18\.length/u)
  assert.match(js, /storyKeys\.push\(\.\.\.stories\.story, \.\.\.stories\.r18\)/u)
  assert.match(js, /categories\.includes\('story'\)/u)
  assert.match(js, /categories\.includes\('r18'\)/u)
  assert.match(js, /taskCount: \(picks\) => batchPayloads\(picks\)\.length/u)
  assert.match(js, /剧情与仅 R18.*一个任务/u)
})

test('批量下载:每次打开重建角色行并移除旧弹层', () => {
  const created = []
  const roots = new Set()
  const calls = []
  const context = {
    isLocal: true,
    ready: true,
    archive: { characters: [{ id: '1', name: 'Alice' }] },
    batchDialog: null,
    batchGroups: { '1': { sprites: [], voice: [] } },
    storyGroups: { '1': { story: [], r18: [] } },
    BATCH_CATEGORIES: [{ id: 'story' }, { id: 'r18' }],
    characterName: (character) => character.name,
    batchPayloads: () => [],
    submitBatch: () => {},
    showToast: () => {},
    createBatchDownload: (options) => {
      const root = {}
      roots.add(root)
      const instance = {
        close: (restoreFocus) => calls.push(['close', root, restoreFocus]),
        destroy: () => {
          calls.push(['destroy', root])
          roots.delete(root)
        },
        open: () => calls.push(['open', root]),
      }
      const rows = options.characters.map((character) => ({
        character,
        disabled: Object.fromEntries(options.categories.map(({ id }) => [
          id,
          !options.available(character, id),
        ])),
      }))
      created.push({ options, root, instance, rows })
      return instance
    },
  }
  const { openBatch } = extractLocalFunctions(['openBatch'], context)

  openBatch()
  const first = created[0]
  assert.deepEqual(first.rows[0].disabled, { story: true, r18: true })
  assert.equal(first.options.characters[0].meta, '本代没有可下载素材')

  context.storyGroups = { '1': { story: ['hmn_1'], r18: ['hmr_1'] } }
  openBatch()

  const second = created[1]
  assert.equal(calls[1][0], 'close')
  assert.equal(calls[1][2], true)
  assert.equal(calls[2][0], 'destroy')
  assert.equal(first.root === second.root, false)
  assert.equal(roots.size, 1)
  assert.deepEqual(second.rows[0].disabled, { story: false, r18: false })
  assert.equal(second.options.characters[0].meta, '剧情 2 · 仅 R18 1')
  assert.deepEqual(calls.filter(([action]) => action === 'open').map(([, root]) => root), [first.root, second.root])
  assert.match(batchDownload, /input\.disabled = !usable/u)
  assert.match(batchDownload, /destroy:\s*\(\)\s*=>\s*\{[\s\S]*?root\.remove\(\)/u)
})

test('页面:图片有替代文本与尺寸,舞台与控件有可读标签', () => {
  for (const [tag] of html.matchAll(/<img\b[^>]*>/gu)) {
    assert.match(tag, /alt="/u, tag)
    assert.match(tag, /width="\d+"/u, tag)
    assert.match(tag, /height="\d+"/u, tag)
  }
  for (const role of ['prev', 'play', 'next', 'stop', 'fullscreen']) {
    assert.match(html, new RegExp(`data-role="${role}"[^>]*aria-label="`, 'u'), role)
  }
  assert.match(html, /id="paAlert"[^>]*role="alert"/u)
  assert.match(html, /id="paNavNote"[^>]*role="status"/u)
})

test('页面:动态 CG 缩放可一键重置,剧情舞台在各布局保持 16:9', () => {
  assert.match(html, /class="pa-cg-controls"[^>]*role="group"[^>]*aria-label="动态 CG 取景"/u)
  assert.match(html, /data-role="cgreset"[^>]*aria-label="重置动态 CG 缩放"[^>]*disabled/u)
  assert.match(js, /nodes\.cgreset\?\.addEventListener\('click',[\s\S]{0,120}resetLive2dScaleControls/u)
  assert.match(js, /function resetLive2dScaleControls\(doc\)[\s\S]{0,250}slider\.value = '1'[\s\S]{0,150}dispatchEvent/u)
  assert.match(css, /\.pa-story-main > \.pa-player-host \.pa-player-stage\s*\{[^}]*aspect-ratio:\s*16\s*\/\s*9/u)
  assert.match(css, /@media\s*\(max-width:\s*959px\)[\s\S]{0,650}\.pa-story-main > \.pa-player-host \.pa-player-stage\s*\{[^}]*aspect-ratio:\s*16\s*\/\s*9/u)
  assert.match(css, /@media\s*\(max-width:\s*380px\)/u)
  assert.match(css, /\.pa-cg-controls:focus-within/u)
  assert.match(css, /\.pa-cg-controls \.pa-ctrl-range\s*\{\s*width:\s*44px/u)
})

test('页面:剧情网格保留,角色详情改用顶部角色条与加宽媒体区', () => {
  assert.match(html, /class="pa-story-main"[\s\S]{0,500}id="paStoryPlayer"[\s\S]{0,500}class="pa-episodes/u)
  assert.match(html, /class="pa-charstrip"/u)
  assert.match(html, /class="pa-switchbar"[\s\S]{0,160}id="paPrevChar"/u)
  assert.match(html, /class="pa-switchbar"[\s\S]{0,1800}id="paSwitchPop"/u)
  assert.match(html, /id="paSwitchBtn"/u)
  assert.match(html, /id="paNextChar"/u)
  assert.match(html, /id="paSwitchMeta"/u)
  assert.doesNotMatch(html, /pa-switchrail|paDetailDrawerToggle|paDetailDrawer/u)
  assert.match(css, /--pa-max:\s*1240px/u)
  assert.match(css, /\.pa-story-body\s*\{[^}]*grid-template-columns:\s*clamp\(190px,\s*21vw,\s*248px\)\s+minmax\(0,\s*1fr\)/u)
  assert.match(css, /\.pa-story-main\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)\s+clamp\(250px,\s*20vw,\s*280px\)/u)
  assert.match(css, /\.pa-gallery-art\s*\{[^}]*minmax\(216px,\s*300px\)/u)
  assert.match(css, /\.pa-charstrip\s*\{[^}]*position:\s*sticky/u)
  assert.match(css, /\.pa-switch-pop\s*\{[^}]*width:\s*min\(420px,\s*calc\(100vw\s*-\s*24px\)\)/u)
  assert.doesNotMatch(css, /\.pa-switchrail|padding-left:\s*276px/u)
  assert.match(css, /--pa-stage-h:\s*clamp\(420px,\s*60vh,\s*640px\)/u)
  assert.match(css, /\.pa-gallery-story\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)\s+clamp\(270px,\s*22vw,\s*320px\)/u)
  const mobileStage = [...css.matchAll(/\.pa-media-col \.pa-media-stage\s*\{([^}]+)\}/gu)].at(-1)?.[1] ?? ''
  assert.match(mobileStage, /aspect-ratio:\s*3\s*\/\s*4/u)
  assert.match(mobileStage, /max-height:\s*min\(78vh,\s*560px\)/u)
  assert.match(css, /\.pa-grid\s*\{[^}]*minmax\(146px,\s*1fr\)/u)
  assert.match(js, /getElementById\('paUpdateDock'\)/u)
  assert.match(js, /onTasks:\s*openTasks/u)
  assert.match(js, /task\.game === GAME/u)
  assert.match(js, /event\.target\.closest\('\.pa-switchbar'\)/u)
  assert.doesNotMatch(js, /paDetailDrawerToggle|paDetailDrawer|setDrawerCollapsed/u)
  assert.match(js, /updateHost\.hidden = name === 'character'/u)
  assert.match(js, /el\('span', 'pa-ep-state'/u)
  assert.match(js, /el\('span', 'pa-card-res'\)/u)
})

test('样式:舞台立绘按原始比例取宽,不被容器压扁', () => {
  assert.match(css, /\.pa-cast-item\s*\{[^}]*width:\s*max-content/u)
  assert.match(css, /\.pa-cast-img\s*\{[^}]*max-width:\s*none/u)
  assert.match(css, /\.pa-cast-img\s*\{[^}]*object-fit:\s*contain/u)
})

test('样式:尊重减少动态效果偏好,并提供键盘焦点', () => {
  assert.match(css, /prefers-reduced-motion:\s*reduce/u)
  assert.match(css, /:focus-visible/u)
  assert.doesNotMatch(css, /outline:\s*none/u)
  assert.match(css, /aspect-ratio:\s*16\s*\/\s*9/u)
  assert.match(css, /\.pa-player:fullscreen/u)
})

test('页面:去掉无信息量的装饰文本', () => {
  for (const mark of ['DOT ABYSS', 'STORY ARCHIVE', 'CHARACTER ARCHIVE', 'Command Tape', '像素舞台']) {
    assert.doesNotMatch(html, new RegExp(mark, 'u'), mark)
  }
  for (const mark of ['pa-kicker', 'pa-tab-count', 'pa-detail-code', 'pa-detail-facts', 'pa-foot-mark',
    'pa-stage-hint', 'pa-frame-note', 'pa-debug-kicker']) {
    assert.doesNotMatch(html, new RegExp(mark, 'u'), mark)
    assert.doesNotMatch(css, new RegExp('\\.' + mark, 'u'), mark)
  }
  for (const mark of ["textContent = '本机离线'", 'paDetailCode', 'paDetailFacts', 'paFootState', 'paCountStory', 'paChapterState']) {
    assert.doesNotMatch(js, new RegExp(mark, 'u'), mark)
  }
  // 顶栏状态只在资料不完整或读取失败时出现。
  assert.match(html, /id="paNavNote"[^>]*role="status"[^>]*hidden/u)
  assert.match(js, /dom\.navNote\.hidden = !note/u)
})

test('页面:顶栏任务入口与更新坞折叠状态已接入', () => {
  assert.match(html, /class="pa-tools-toggle"[^>]*id="paToolsToggle"/u)
  assert.match(html, /class="pa-tool-btn"[^>]*id="paTasksBtn"/u)
  assert.match(html, /id="paTaskCount"/u)
  assert.match(html, /id="paNavNote"[^>]*role="status"[^>]*hidden/u)
  const topbarStart = html.indexOf('class="pa-topbar')
  const topbarEnd = html.indexOf('</div>\n  <p class="pa-local"', topbarStart)
  const topbar = html.slice(topbarStart, topbarEnd)
  assert.ok(topbar.indexOf('id="paToolsToggle"') < topbar.indexOf('id="paUpdateDock"'))
  assert.ok(topbar.indexOf('id="paUpdateDock"') < topbar.indexOf('class="pa-topbar-actions"'))
  assert.ok(topbar.indexOf('class="pa-topbar-actions"') < topbar.indexOf('id="paTasksBtn"'))
  assert.match(css, /\.pa-topbar\s*\{[^}]*display:\s*flex[^}]*flex-wrap:\s*wrap[^}]*align-items:\s*center[^}]*gap:\s*8px\s+10px[^}]*margin:\s*0\s+0\s+14px[^}]*padding:\s*0/u)
  assert.match(css, /\.pa-update-host\s*\{[^}]*flex:\s*1\s+1\s+540px[^}]*min-width:\s*0[^}]*--gud-radius:\s*999px/u)
  assert.match(css, /\.pa-topbar\s+\.gud-task-btn/u)
  assert.match(css, /\[data-gud-key="mode:batch"\]/u)
  assert.match(css, /\.pa-tools-toggle\s*\{/u)
  assert.match(css, /\.pa-topbar\.is-collapsed\s*>\s*:not\(\.pa-tools-toggle\)/u)
})

test('页面:未导入资源时显示可操作空态,其他启动错误仍保留技术提示', () => {
  assert.match(js, /class EmptyLibraryError extends Error/u)
  assert.match(js, /error\.message === 'HTTP 404'/u)
  assert.match(js, /if \(error instanceof EmptyLibraryError\) \{[\s\S]{0,120}renderEmptyLibrary\(\)/u)
  assert.match(js, /本机还没有 DOTABYSS 资源，可以用「导入资源包」或「下载游戏资源」。/u)
  assert.match(js, /dom\.storyStats\.textContent = '尚未导入资源'/u)
  assert.match(js, /dom\.rosterStats\.textContent = '尚未导入资源'/u)
  assert.match(js, /renderEmpty\(dom\.chapterList, '导入资源包后，这里会显示剧情。'\)/u)
  assert.match(js, /renderEmpty\(dom\.storyEpList, '没有可列出的单集。'\)/u)
  assert.match(js, /renderEmptyBlock\(dom\.storyPlayerHost, '还没有可播放的剧情。'\)/u)
  assert.match(js, /emptyText\.textContent = '导入资源包后，这里会显示角色。'/u)
  assert.match(js, /showAlert\('无法读取 DOTABYSS 剧情目录：' \+ message\)/u)
  assert.match(js, /if \(!manifestGame\) throw new EmptyLibraryError\(\)/u)
})

test('页面:空库仍挂载更新坞并保留 import 深链', () => {
  assert.match(js, /updateDock = mountGameUpdateDock\(/u)
  assert.match(js, /onImport: openImport/u)
  assert.match(js, /if \(await sessionReady && new URLSearchParams\(window\.location\.search\)\.get\('import'\) === '1'\) openImport\(\)/u)
  assert.match(js, /function openImport\(\) \{[\s\S]{0,180}if \(!isLocal\) return/u)
})

test('页面:任务面板按游戏过滤并显示进度、错误、取消与更新重试', () => {
  assert.match(js, /listTasks\(\)/u)
  assert.match(js, /task\.game === GAME/u)
  assert.match(js, /progress\.percent/u)
  assert.match(js, /progress\.bytesDone[\s\S]{0,220}progress\.bytesTotal/u)
  assert.match(js, /cancelTask\(task\.id\)/u)
  assert.match(js, /确认取消/u)
  assert.match(js, /retryTask\(task\)/u)
  assert.match(js, /taskNavigation\(task, \{ archive, batchGroups \}\)/u)
  assert.match(js, /storyState\.episode = target\.episodeIndex/u)
  assert.match(js, /centerInList\(dom\.storyEpList/u)
  assert.match(js, /taskRangeText\(task\)/u)
  assert.match(js, /responseError\(response\)/u)
  assert.match(js, /role', 'listitem'/u)
  assert.match(html, /id="paTaskSheetBody"[^>]*role="list"/u)
  assert.match(html, /id="paTaskSettingsForm"/u)
  assert.match(html, /type="submit"[^>]*formnovalidate/u)
  assert.match(js, /setAttribute\('aria-invalid', 'true'\)/u)
  assert.match(css, /\.pa-task-input\[aria-invalid="true"\]/u)
  assert.match(css, /\.pa-task-action\[data-confirmed="true"\]/u)
  assert.match(js, /setInterval\(\(\) => \{[\s\S]{0,160}refreshTasks\(\)/u)
  assert.match(js, /fetch\('\/api\/settings'/u)
  assert.match(js, /downloadWorkers/u)
  assert.match(js, /taskRetentionDays/u)
  assert.match(css, /\.pa-task-sheet\s*\{/u)
  assert.match(css, /overscroll-behavior:\s*contain/u)
  assert.match(css, /@media\s*\(max-width:\s*640px\)[\s\S]{0,700}\.pa-task-sheet[\s\S]{0,400}bottom:\s*0/u)
  assert.match(css, /env\(safe-area-inset-bottom\)/u)
})

test('角色剧情:按分类分组,不再按皮肤归属', () => {
  assert.match(js, /groupStoriesBySeries\(character\.stories\)/u)
  assert.match(js, /el\('span', 'pa-ep-group-name', group\.label\)/u)
  assert.match(js, /el\('span', 'pa-ep-group-count'/u)
  assert.match(css, /\.pa-ep-groups\s*\{/u)
  assert.match(css, /\.pa-ep-group-head\s*\{/u)
  // 剧情已按角色合并:行上不再标所属衣装,页面也不再统计每套皮肤的剧情条数。
  assert.doesNotMatch(js, /pa-ep-skin/u)
  assert.doesNotMatch(js, /skinStoryCounts|storyArtId/u)
  assert.doesNotMatch(css, /\.pa-ep-skin/u)
})

test('角色详情:皮肤只作为额外立绘,不再有衣装分类', () => {
  assert.doesNotMatch(html, /pa-outfit|paVariants|paOutfitCount|角色与衣装/u)
  assert.doesNotMatch(css, /\.pa-outfit/u)
  assert.doesNotMatch(js, /renderOutfits|syncOutfitChips|dom\.variants|套衣装/u)
  assert.match(js, /portraitEntries\(character\.roster\?\.skins\)/u)
  // 立绘面板按 TSKX 的媒体块排布:左舞台 + 右「立绘版本」列表,表情条压在舞台底部。
  assert.match(gallery, /export function portraitEntries\(skins\)/u)
  assert.match(gallery, /node\('aside', 'pa-media-side'\)/u)
  assert.match(gallery, /node\('div', 'pa-portrait-variants'\)/u)
  assert.match(gallery, /node\('span', 'pa-variant-state', '当前'\)/u)
  assert.match(gallery, /node\('div', 'pa-face-bar'\)/u)
  assert.match(gallery, /this\.selectPortrait\(0\)/u)
  assert.doesNotMatch(gallery, /selectSkin|selectVariant|onSkin/u)
  assert.match(css, /\.pa-media-side\s*\{/u)
  assert.match(css, /\.pa-portrait-variants\s*\{/u)
  assert.match(css, /\.pa-variant\[aria-pressed="true"\]/u)
  assert.match(css, /\.pa-face-bar\s*\{/u)
})

test('语音面板:按 TSKX 的语音档案排布', () => {
  assert.match(gallery, /node\('div', 'pa-voice-filters'\)/u)
  assert.match(gallery, /node\('div', 'pa-voice-list'\)/u)
  assert.match(gallery, /node\('h4', 'pa-voice-group-title'/u)
  assert.match(gallery, /node\('div', 'pa-vrow'\)/u)
  assert.match(gallery, /node\('span', 'pa-vrow-no'/u)
  assert.match(gallery, /node\('span', 'pa-vrow-title'/u)
  assert.match(gallery, /node\('span', 'pa-vrow-code'/u)
  assert.match(gallery, /button\('pa-vrow-play'\)/u)
  assert.match(gallery, /item\.dataset\.voiceFilter = chip\.id/u)
  assert.match(css, /\.pa-voice-filters\s*\{/u)
  assert.match(css, /\.pa-voice-grid\s*\{[^}]*repeat\(auto-fill,\s*minmax\(230px,\s*1fr\)\)/u)
  assert.match(css, /\.pa-vrow\s*\{/u)
  assert.match(css, /\.pa-vrow\.is-playing/u)
  assert.doesNotMatch(gallery, /pa-voice-cue|pa-voice-groups/u)
  assert.doesNotMatch(css, /\.pa-voice-cue|\.pa-voice-groups/u)
})

test('R18 封面:模型 id 由剧情键推导,渲染结果挂进行内槽位', () => {
  assert.match(js, /storyCoverModel\(story\.key\)/u)
  assert.match(js, /library\.live2d\?\.\[model\]/u)
  assert.match(js, /covers\(\)\.mount\(slot, slot\.dataset\.coverModel\)/u)
  assert.match(cover, /export class StoryCoverRenderer/u)
  assert.match(cover, /toDataURL\('image\/jpeg'/u)
  // 单个离屏舞台串行渲染,读完首帧就销毁模型,避免 WebGL 上下文与显存堆积。
  assert.match(cover, /this\.tail = task/u)
  assert.match(cover, /stage\.clearModel\(\)/u)
  assert.match(css, /\.pa-ep-cover\s*\{[^}]*aspect-ratio:\s*16\s*\/\s*9/u)
  assert.match(css, /\.pa-cover-stage\s*\{/u)
})

test('角色卡:四类资源压成一行状态点,缺口另占一行摘要', () => {
  assert.match(js, /rail\.dataset\.summary = /u)
  assert.match(js, /rail\.dataset\.summaryState = /u)
  assert.match(css, /\.pa-card-res\s*\{[^}]*grid-template-columns:\s*repeat\(4,/u)
  assert.match(css, /\.pa-card-res::after\s*\{[^}]*content:\s*attr\(data-summary\)/u)
})

test('剧情分页:页码夹取与切片边界', () => {
  assert.equal(STORY_CHAPTER_PAGE_SIZE, 6)
  assert.equal(STORY_EPISODE_PAGE_SIZE, 8)
  assert.equal(clampPage(0, 3), 1)
  assert.equal(clampPage(9, 3), 3)
  assert.equal(clampPage('2', 3), 2)
  assert.equal(clampPage(Number.NaN, 3), 1)
  assert.equal(clampPage(2, 0), 1)

  const data = pageSlice(Array.from({ length: 21 }, (_, index) => index), 3, 8)
  assert.deepEqual(data.items, [16, 17, 18, 19, 20])
  assert.equal(data.page, 3)
  assert.equal(data.totalPages, 3)
  assert.equal(data.start, 16)
  assert.equal(data.end, 21)
  assert.equal(data.total, 21)

  assert.deepEqual(pageSlice([], 5, 8), {
    items: [], page: 1, totalPages: 1, start: 0, end: 0, total: 0,
  })
  assert.equal(pageSlice(null, 1, 8).total, 0)
  assert.equal(pageSlice([1, 2], 1, 0).totalPages, 2)
})

test('剧情分页:固定 5 个页码槽位,首尾与当前页优先', () => {
  assert.deepEqual(paginationSlots(1, 4), [1, 2, 3, 4])
  assert.deepEqual(paginationSlots(2, 10), [1, 2, 3, PAGE_GAP, 10])
  assert.deepEqual(paginationSlots(5, 10), [1, PAGE_GAP, 5, PAGE_GAP, 10])
  assert.deepEqual(paginationSlots(9, 10), [1, PAGE_GAP, 8, 9, 10])
  assert.deepEqual(paginationSlots(99, 10), [1, PAGE_GAP, 8, 9, 10])
  assert.deepEqual(paginationSlots(1, 1), [1])
})

test('剧情分页:左右列表都挂分页容器,窄屏单集列表不再整段铺开', () => {
  assert.match(html, /id="paChapterPagination"[^>]*aria-label="剧情章节分页"/u)
  assert.match(html, /id="paStoryEpPagination"[^>]*aria-label="剧情单集分页"/u)
  assert.match(js, /renderPagination\(dom\.chapterPagination, data, moveChapterPage\)/u)
  assert.match(js, /renderPagination\(dom\.storyEpPagination, data, moveEpisodePage\)/u)
  assert.match(js, /storyState\.chapterPage/u)
  assert.match(js, /storyState\.episodePage/u)
  assert.match(css, /\.pa-pagination\s*\{/u)
  assert.match(css, /\.pa-chapter-pagination/u)
  assert.match(css, /\.pa-ep-pagination/u)
  assert.match(css, /\.pa-pagination\[hidden\]\s*\{\s*display:\s*none;\s*\}/u)
  assert.match(css, /\.pa-pagination button\s*\{[^}]*width:\s*27px/u)
  assert.match(css, /\.pa-story-main\s*\{[^}]*min-height:\s*0/u)
  assert.doesNotMatch(css, /\.pa-ep-list\s*\{\s*max-height:\s*none;\s*overflow:\s*visible;\s*\}/u)
})

test('角色剧情:右栏高度跟随播放器,单列时恢复内容高度', () => {
  assert.match(css, /\.pa-gallery-story\s*\{\s*align-items:\s*stretch;\s*\}/u)
  assert.match(css, /\.pa-gallery-story > \.pa-episodes\s*\{[^}]*contain:\s*size/u)
  assert.match(css, /\.pa-gallery-story > \.pa-episodes\s*\{[^}]*align-self:\s*auto;[^}]*max-height:\s*420px;[^}]*contain:\s*none/u)
})

test('插件设置:主机设置、汉化与封面遮罩共用一个本机弹窗', () => {
  assert.match(html, /id="paPluginSettingsSheet" role="dialog" aria-modal="true"/u)
  assert.match(html, /<h2 id="paPluginSettingsTitle">插件设置<\/h2>/u)
  assert.match(html, /主机设置保存在本机；插件与内容偏好保存在浏览器/u)
  assert.match(html, /aria-labelledby="paHostSettingsTitle"/u)
  assert.match(html, /aria-labelledby="paContentPreferencesTitle"/u)
  assert.match(html, /name="port" type="number" min="1" max="65535"/u)
  assert.match(html, /name="lanEnabled" type="checkbox"/u)
  assert.match(html, /name="lanAddress" type="text"/u)
  assert.match(html, /id="paSettingsSave" type="button">保存主机设置<\/button>/u)
  assert.equal([...html.matchAll(/id="paPluginSettingsSheet"/gu)].length, 1)
  assert.doesNotMatch(html, /paTranslationSheet|paTranslationScrim|paTranslationClose/u)
  assert.match(js, /fetch\('\/api\/settings', \{ cache: 'no-store', credentials: 'same-origin' \}\)/u)
  assert.match(js, /port,\s*lanEnabled: dom\.settingsLan\.checked,\s*lanAddress/u)
  assert.match(js, /applyR18Mask\(document\.documentElement, masked\)/u)
  assert.match(js, /主机设置尚未保存，确定放弃更改吗/u)
  assert.match(js, /setPluginSettingsControlsDisabled\(true\)/u)
  assert.match(js, /if \(layerState\.sheet && !closeLayer\(false\)\) return/u)
  assert.match(js, /select:not\(\[disabled\]\), textarea:not\(\[disabled\]\)/u)
  assert.match(html, /替换剧情标题、角色名与剧情正文/u)
  assert.match(css, /html:not\(\[data-remote="0"\]\) :is\(\.pa-update-host, #paBatchBtn, #paTasksBtn, #paToolsToggle, #paDetailDownloads\)/u)
  assert.doesNotMatch(css, /#paPluginSettingsBtn\s*\{\s*display:\s*none/u)
})

test('插件设置:读取期间锁定主机字段,只应用最新响应', async () => {
  const calls = []
  const pending = []
  const dom = {
    settingsPort: { value: '', disabled: false },
    settingsLan: { checked: false, disabled: false },
    settingsAddress: { value: '', disabled: false },
    settingsSave: { disabled: false },
    settingsHint: { textContent: '', dataset: {} },
    settingsLanUrl: { textContent: '' },
    pluginSettingsSheet: { hidden: false },
  }
  const context = {
    dom,
    pluginSettingsRequest: 0,
    savedPluginSettingsSnapshot: null,
    fetch: (url, options) => {
      calls.push({ url, options })
      return new Promise((resolve) => pending.push(resolve))
    },
    errorMessage: (error) => error.message,
  }
  const { loadPluginSettings } = extractLocalFunctions([
    'pluginSettingsSnapshot', 'setPluginSettingsControlsDisabled', 'setPluginSettingsHint',
    'renderLanUrl', 'loadPluginSettings',
  ], context)

  const first = loadPluginSettings()
  assert.equal(dom.settingsPort.disabled, true)
  assert.equal(dom.settingsLan.disabled, true)
  const second = loadPluginSettings()
  assert.equal(calls.length, 2)
  assert.equal(calls[0].url, '/api/settings')
  assert.equal(calls[0].options.cache, 'no-store')
  assert.equal(calls[0].options.credentials, 'same-origin')

  pending[0]({ ok: true, json: async () => ({ port: 1, lanEnabled: false, lanAddress: '0.0.0.0' }) })
  await first
  assert.equal(dom.settingsPort.value, '')
  assert.equal(dom.settingsPort.disabled, true)

  pending[1]({ ok: true, json: async () => ({ port: 10721, lanEnabled: true, lanAddress: '192.168.1.9' }) })
  await second
  assert.equal(dom.settingsPort.value, '10721')
  assert.equal(dom.settingsLan.checked, true)
  assert.equal(dom.settingsAddress.value, '192.168.1.9')
  assert.equal(dom.settingsSave.disabled, false)
  assert.match(dom.settingsLanUrl.textContent, /192\.168\.1\.9:10721/u)
  assert.equal(dom.settingsHint.textContent, '')

  const third = loadPluginSettings()
  dom.settingsHint.textContent = '已保存。'
  pending[2]({ ok: true, json: async () => ({ port: 10721, lanEnabled: true, lanAddress: '192.168.1.9' }) })
  await third
  assert.equal(dom.settingsHint.textContent, '已保存。')
})

test('切换汉化设置后按当前剧情 key 与 series 重载词表', async () => {
  const calls = []
  let refreshes = 0
  const storyPlayer = {
    currentStoryKey: () => 'hmr_10480100022',
    currentStorySeries: () => 'tavern',
    refreshTranslations: () => { refreshes += 1 },
  }
  const { loadCurrentNovelTranslations } = extractLocalFunctions(
    ['loadCurrentNovelTranslations'],
    {
      isLocal: true,
      translationState: { enabled: true, variant: 'hans' },
      storyPlayer,
      charPlayer: null,
      novelTranslations: {
        load: (story, variant) => {
          calls.push({ key: story.key, series: story.series, variant })
          return Promise.resolve({})
        },
      },
    },
  )

  loadCurrentNovelTranslations()
  await Promise.resolve()
  assert.equal(calls.length, 1)
  assert.equal(calls[0].key, 'hmr_10480100022')
  assert.equal(calls[0].series, 'tavern')
  assert.equal(calls[0].variant, 'hans')
  assert.equal(refreshes, 1)
})

test('单集标题最多两行,状态与操作列独立,R18 封面行沿用布局', () => {
  assert.match(css, /\.pa-ep-body > \.pa-ep-title\s*\{[^}]*-webkit-line-clamp:\s*2/u)
  assert.match(css, /\.pa-ep > \.pa-ep-state\s*\{[^}]*grid-column:\s*2;\s*grid-row:\s*2/u)
  assert.match(css, /\.pa-ep-row\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)\s+28px\s+28px/u)
  assert.match(css, /\.pa-story-main\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)\s+clamp\(250px,\s*20vw,\s*280px\)/u)
  assert.match(css, /\.pa-gallery-story\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)\s+clamp\(270px,\s*22vw,\s*320px\)/u)
  assert.match(css, /\.pa-ep-list > li\s*\{\s*width:\s*100%;\s*min-width:\s*0/u)
  assert.match(css, /\.pa-ep-row\s*\{[^}]*width:\s*100%/u)
  assert.match(css, /\.pa-ep\.has-cover\s*\{\s*grid-template-columns:\s*clamp\(64px,\s*6vw,\s*76px\)\s+minmax\(0,\s*1fr\);/u)
  assert.match(css, /@media\s*\(max-width:\s*639px\)[\s\S]*?\.pa-ep\s*\{[^}]*grid-template-columns:\s*30px\s+minmax\(0,\s*1fr\)/u)
  assert.match(css, /@media\s*\(max-width:\s*639px\)[\s\S]*?\.pa-ep\.has-cover\s*\{[^}]*grid-template-columns:\s*64px\s+minmax\(0,\s*1fr\)/u)
  assert.match(css, /\.pa-ep-cover\s*\{[^}]*width:\s*100%/u)
  assert.doesNotMatch(css, /\.pa-ep-body > \.pa-ep-title\s*\{[^}]*white-space:\s*nowrap/u)
})

test('汉化设置:标题、名称与正文只在显示层转换', () => {
  assert.match(js, /const TRANSLATION_ENABLED_KEY = 'dab-translation'/u)
  assert.match(js, /const TRANSLATION_VARIANT_KEY = 'dab-translation-variant'/u)
  assert.match(js, /const TRANSLATION_UPDATED_KEY = 'dab-translation-updated-at'/u)
  assert.match(js, /dom\.pluginSettingsBtn\.hidden = false/u)
  assert.match(js, /syncHostSettingsAvailability\(local\)/u)
  assert.match(js, /function displayStoryTitle\(title, key = ''\)/u)
  assert.match(js, /function chapterTitleResult\(chapter\)/u)
  assert.match(js, /loadStoryTitleOverrides\(undefined, root\)/u)
  assert.match(js, /void loadStoryTitleOverrideTable\(\)/u)
  assert.match(js, /const STORY_TITLE_FALLBACK_HELP = '官方剧情脚本没有提供标题/u)
  assert.match(js, /setStoryTitleMetadata\(nodes\.title, title \|\| \{ fallback: false \}\)/u)
  assert.match(js, /function displayCharacterName\(name\)/u)
  assert.match(js, /function displayNovelText\(text, storyKey\)/u)
  assert.match(js, /requestNovelTranslation\(current\.key,\s*current\.series\)/u)
  assert.match(js, /currentStoryKey: \(\) => story\?\.key \?\? ''/u)
  assert.match(js, /novelTranslations\.load\(\{ key, series \}, variant\)/u)
  assert.match(js, /translateStoryText: \(text\) => displayNovelText\(text, story\?\.key \|\| ''\)/u)
  assert.match(js, /translateStoryTitle: \(title\) => displayNovelTitle\(title, story\?\.key \|\| ''\)/u)
  assert.match(js, /translateName: displayCharacterName/u)
  assert.match(js, /displayCharacterName\(character\.name\)\)\.includes\(q\)/u)
  assert.match(js, /depthName: character\.name \|\| ''/u)
  assert.match(js, /nodes\.depth\.textContent = displayCharacterName\(context\.depthName \|\| ''\) \|\| context\.depth/u)
  assert.match(storyui, /player\.translateStoryText\?\.\(source\)/u)
  assert.match(html, /替换剧情标题、角色名与剧情正文/u)
  assert.match(html, /官方标题可能是占位符「タイトル」或空值/u)
  assert.match(html, /name="dab-translation" type="checkbox"/u)
  assert.match(html, /name="dab-translation-variant"/u)
  assert.match(css, /\.pa-translation-toggle span\s*\{[^}]*position:\s*relative/u)
  assert.match(js, /button\.dataset\.storyKey = String\(story\.key \|\| ''\)/u)
  assert.match(js, /download\.dataset\.storyTitle = titleResult\.text \|\| '本集剧情'/u)
  assert.match(js, /remove\.dataset\.storyTitle = titleResult\.text \|\| '本集剧情'/u)
  assert.match(js, /button\.dataset\.storyTitleFallback = String\(titleResult\.fallback\)/u)
  assert.match(js, /'剧情 · ' \+ \(chapter\.title \|\| '本章'\)/u)
  assert.match(js, /const name = character\.name \|\| '角色 ' \+ id/u)
})

test('手机端字幕收紧，播放器去掉上下边框，全屏只保留画面与浮层控件', () => {
  assert.match(css, /@media\s*\(max-width:\s*639px\),\s*\(max-height:\s*520px\)/u)
  const compact = css.slice(css.indexOf('@media (max-width: 639px), (max-height: 520px)'))
  assert.match(compact, /\.pa-dialogue\s*\{[^}]*padding:\s*6px 9px/u)
  assert.match(compact, /\.pa-dialogue\s*\{[^}]*background:\s*rgba\(10,\s*7,\s*24,\s*\.58\)/u)
  assert.match(compact, /\.pa-dialogue\s*\{[^}]*max-height:\s*42%/u)
  assert.match(compact, /\.pa-dialogue\s*\{[^}]*overflow-y:\s*auto/u)
  assert.match(compact, /\.pa-narration\s*\{[^}]*padding:\s*5px 8px/u)
  assert.match(compact, /\.pa-narration\s*\{[^}]*background:\s*rgba\(10,\s*7,\s*24,\s*\.52\)/u)
  assert.match(compact, /\.pa-narration\s*\{[^}]*max-height:\s*42%/u)
  assert.match(css, /\.pa-frame\s*\{[^}]*border:\s*0/u)
  assert.match(css, /\.pa-player\s*\{[^}]*border:\s*0/u)
  assert.match(css, /\.pa-player-top\s*\{[^}]*border-bottom:\s*0/u)
  assert.match(css, /\.pa-controls\s*\{[^}]*border-top:\s*0/u)
  assert.match(css, /\.pa-player-notice\s*\{[^}]*border-top:\s*0/u)
  assert.match(css, /\.pa-corner\s*\{\s*display:\s*none/u)
  assert.match(css, /\.pa-player\.is-fullscreen \.pa-player-top\s*\{\s*display:\s*none/u)
  assert.match(css, /\.pa-player\.is-fullscreen \.pa-controls\s*\{[^}]*position:\s*absolute[^}]*z-index:\s*12[^}]*border:\s*0/u)
  assert.match(css, /\.pa-player\.is-fullscreen \.pa-controls\s*\{[^}]*background:\s*rgba\(8,\s*5,\s*18,\s*\.86\)/u)
  assert.match(css, /\.pa-player\.is-fullscreen \.pa-controls\s*\{[^}]*backdrop-filter:\s*blur\(8px\)/u)
  assert.match(css, /@media\s*\(min-aspect-ratio:\s*16\s*\/\s*9\)[\s\S]{0,240}\.pa-player\.is-fullscreen \.pa-dialogue\s*\{\s*bottom:\s*64px/u, '全屏横向铺满时对白抬到控件条上方')
  assert.match(css, /\.pa-player\.is-fullscreen \.pa-narration\[data-position="bottom"\]\s*\{\s*bottom:\s*calc\(12% \+ 64px\)/u)
  assert.match(css, /\.pa-player\.is-fullscreen \.pa-player-stage[\s\S]{0,240}aspect-ratio:\s*16\s*\/\s*9/u)
  assert.match(css, /\.pa-player\.is-fullscreen \.pa-player-notice\s*\{[^}]*position:\s*absolute/u)
})

test('角色卡头像:图标失效时依次回退索引同名图标、合成图与索引头像,最后显示缺失占位', () => {
  const candidates = js.slice(js.indexOf('function rosterPortraitUrls('), js.indexOf('function setSwitchAvatar('))
  assert.match(candidates, /push\(assetUrl\(variant\?\.icon\)\)/u)
  assert.match(candidates, /indexedIconUrl\(library\.index, library\.assetBase, variant\.icon\)/u)
  assert.match(candidates, /push\(assetUrl\(variant\?\.image\)\)/u)
  assert.match(candidates, /characterPortraitUrl\(library\.index, library\.assetBase, character\.portrait_key\)/u)
  const card = js.slice(js.indexOf('function rosterCard('), js.indexOf('function rosterCard(') + 4000)
  assert.match(card, /const urls = rosterPortraitUrls\(character\)/u)
  assert.match(card, /image\.addEventListener\('error', \(\) => \{/u)
  assert.match(card, /image\.src = urls\[position\]/u)
  assert.match(card, /image\.replaceWith\(el\('span', 'pa-silhouette'\), el\('span', 'pa-portrait-tag', '立绘缺失'\)\)/u)
  const switcher = js.slice(js.indexOf('function setSwitchAvatar('), js.indexOf('function setSwitchAvatar(') + 2000)
  assert.match(switcher, /const urls = rosterPortraitUrls\(character\)/u)
  assert.match(switcher, /image\.src = urls\[position\]/u)
})
