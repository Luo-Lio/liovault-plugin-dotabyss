/**
 * DOTABYSS 原版剧情菜单与弹窗。
 *
 * 参考实现把菜单、记录、跳过与设置都做成 Unity 预制体，按钮位置与贴图在
 * `window.json` 的 `menu` / `Popup_NovelLog` / `Popup_NovelSkip` / `options`
 * 视图里。这一层按同一套节点路径绑定事件：自动、跳过、记录、设置、隐藏界面，
 * 以及菜单的展开收起。缺失的视图不会被伪造，入口保持不可用。
 *
 * 行为移植自参考实现的 ``story-ui.ts``。
 *
 * @module viewer/app/games/dotabyss/storyui
 */

import { GlyphPainter, NativeView, layoutText } from './nativeui.js'

/** 设置面板的内容根；节点路径与导出的 `options` 视图一一对应。 */
const ROOT = 'Box/Contents'
const SOUND_ROOT = ROOT + '/ViewGroup/Sounds'
const TEXT_ROOT = ROOT + '/ViewGroup/Texts'
/** 设置项存储键；与参考实现同名，切回参考播放器时仍能读到同一份偏好。 */
const STORAGE_KEY = 'dotabyss-story-options-v1'

/**
 * 找当前对白之后下一个段落的第一句；缺少段落或对白时回退到章节末尾逻辑。
 * @param {object|null} program - 当前剧情程序。
 * @param {number} line - 当前引擎对白序号。
 * @returns {number|null} 下一段第一句的对白序号。
 */
export function nextSegmentDialogue(program, line) {
  const commands = Array.isArray(program?.commands) ? program.commands : []
  if (!Number.isInteger(line) || line < 0) return null
  const current = commands.findIndex((action) => action?.dialogue === line)
  if (current < 0) return null
  const segment = commands.findIndex((action, index) => index > current && action?.op === 'segment')
  if (segment < 0) return null
  for (let index = segment + 1; index < commands.length; index += 1) {
    const dialogue = commands[index]?.dialogue
    if (dialogue !== undefined) return Number.isInteger(dialogue) ? dialogue : null
  }
  return null
}

/** @returns {object} 一份默认设置。 */
function defaults() {
  return {
    speed: 1,
    transparency: 50,
    mute: false,
    levels: { bgm: 50, se: 50, voice: 50, bgv: 50 },
    muted: {},
  }
}

/** @param {string} tag - 标签名。@param {string} className - 类名。@returns {HTMLElement} 新元素。 */
function element(tag, className) {
  const node = document.createElement(tag)
  node.className = className
  return node
}

/**
 * 原版剧情界面。
 */
export class StoryUi {
  /**
   * @param {object} player - 播放器实例；需要 `stage`、`asset`、`audio`、`engine`。
   * @param {object} doc - `parseWindow` 的白名单文档。
   */
  constructor(player, doc) {
    this.player = player
    this.doc = doc
    // 与播放层共用一支画笔：字体遮罩只载一次，标题与窗口同时重画。
    this.painter = player.painter ?? new GlyphPainter((path) => player.asset(path), doc.fonts)
    player.painter = this.painter
    this.options = { asset: (path) => player.asset(path), fonts: doc.fonts, painter: this.painter }
    this.views = []
    this.menuOpen = false
    this.modal = null
    this.config = defaults()
    this.savedOptions = null
    this.optionView = null
    this.optionInputs = {}
    this.lastText = null
    this.base = this.painter.fontFor(null)
    try {
      const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? 'null')
      if (saved) {
        this.config = { ...this.config, ...saved, levels: { ...this.config.levels, ...saved.levels } }
      }
    } catch {
      // 偏好读不出来就用默认值：设置面板本身仍然可用。
    }
    this.menuHost = element('div', 'dotabyss-native-menu')
    player.stage.append(this.menuHost)
    this.menu = this.view(this.menuHost, 'menu')
    this.bindMenu()
    this.setAuto(false)
    this.toggleMenu(false)
    this.applyConfig()
    this.onKey = (event) => this.handleKey(event)
    player.stage.ownerDocument.addEventListener('keydown', this.onKey)
  }

  /**
   * 建一个视图；文档里没有这一屏时返回 null。
   * @param {HTMLElement} host - 承载元素。
   * @param {string} name - 视图名。
   * @returns {NativeView|null} 视图。
   */
  view(host, name) {
    const rows = this.doc.views?.[name]
    if (!rows?.length) return null
    const view = new NativeView(host, rows, {
      ...this.options,
      width: this.doc.frame.width,
      height: this.doc.frame.height,
      className: 'dotabyss-native-view',
    })
    this.views.push(view)
    return view
  }

  /**
   * 绑定菜单按钮；单个别名缺失不影响其它按钮。
   * @returns {void}
   */
  bindMenu() {
    if (!this.menu) return
    const bind = (path, label, action) => {
      try {
        this.menu.bind(path, label, action)
      } catch {
        // 导出少节点时保持贴图可见但不可点，不把整块菜单打掉。
      }
    }
    bind('Auto/Button_AutoStart', '自动播放', () => this.player.setAuto(true))
    bind('Auto/Button_AutoStop', '停止自动播放', () => this.player.setAuto(false))
    bind('Skip/Button_Skip', '跳过剧情', () => this.openSkip())
    bind('Menu/Button_MenuOpen', '展开剧情菜单', () => this.toggleMenu(true))
    bind('Menu/Button_MenuClose', '收起剧情菜单', () => this.toggleMenu(false))
    bind('SubMenu/Option/Button_Option', '播放设置', () => this.openOptions())
    bind('SubMenu/Log/Button_Log', '对白记录', () => this.openLog())
    bind('SubMenu/Invisible/Button_Invisible', '隐藏界面', () => this.toggleUi())
  }

  /**
   * 同步自动播放按钮，不反向改动播放器状态。
   * @returns {void}
   */
  syncAuto() {
    if (!this.menu) return
    const value = Boolean(this.player.auto)
    this.menu.show('Auto/Button_AutoStart', !value)
    this.menu.show('Auto/Button_AutoStop', value)
    for (const path of ['Auto/Button_AutoStart', 'Auto/Button_AutoStop']) {
      this.menu.get(path)?.setAttribute('aria-pressed', String(value))
    }
  }

  /**
   * 兼容参考实现的命名：由菜单触发的自动播放开关。
   * @param {boolean} value - 是否自动。
   * @returns {void}
   */
  setAuto(value) {
    this.player.setAuto(value)
    this.syncAuto()
  }

  /**
   * 展开或收起二级菜单。
   * @param {boolean} value - 是否展开。
   * @returns {void}
   */
  toggleMenu(value) {
    this.menuOpen = Boolean(value)
    if (!this.menu) return
    this.menu.show('SubMenu', this.menuOpen)
    this.menu.show('Menu/Button_MenuOpen', !this.menuOpen)
    this.menu.show('Menu/Button_MenuClose', this.menuOpen)
    this.menu.get(this.menuOpen ? 'Menu/Button_MenuClose' : 'Menu/Button_MenuOpen')
      ?.setAttribute('aria-expanded', String(this.menuOpen))
  }

  /**
   * 隐藏或恢复界面（舞台类由 CSS 控制，页面外壳也一起淡出）。
   * @returns {void}
   */
  toggleUi() {
    this.setUiVisible(!this.player.uiVisible)
  }

  /**
   * 按脚本或菜单切换界面显隐。
   * @param {boolean} value - 是否显示界面。
   * @returns {void}
   */
  setUiVisible(value) {
    this.player.uiVisible = Boolean(value)
    this.player.stage.classList.toggle('dotabyss-ui-hidden', !this.player.uiVisible)
  }

  /**
   * 应用设置：音量、逐字速度与对话框透明度。
   * @returns {void}
   */
  applyConfig() {
    for (const kind of ['voice', 'bgv', 'bgm', 'se']) {
      const muted = this.config.mute || this.config.muted[kind]
      this.player.audio.level(kind, muted ? 0 : Math.max(0, Math.min(100, this.config.levels[kind])) / 100)
    }
    this.player.textInterval = [75, 40, 20, 0][this.config.speed] ?? 40
    const alpha = 1 - this.config.transparency / 100
    this.player.window?.setOpacity(alpha)
  }

  /**
   * 打开一个弹窗。
   * @param {string} name - 视图名。
   * @param {string} label - 对话框无障碍名称。
   * @returns {NativeView|null} 弹窗视图；缺视图时返回 null。
   */
  popup(name, label) {
    this.player.hold?.stop()
    this.closeModal(false)
    const host = element('div', 'dotabyss-native-popup')
    host.setAttribute('role', 'dialog')
    host.setAttribute('aria-modal', 'true')
    host.setAttribute('aria-label', label)
    this.player.stage.append(host)
    const view = this.view(host, name)
    if (!view) {
      host.remove()
      return null
    }
    this.modal = { name, host, view, children: [] }
    try {
      view.bind('Box/Popup_Close', '关闭窗口', () => this.closeModal(false)).focus({ preventScroll: true })
    } catch {
      // 部分预制体没有 Popup_Close；Escape 仍可关闭。
    }
    return view
  }

  /**
   * 关闭弹窗。
   * @param {boolean} [commit=false] - 是否保留设置改动。
   * @returns {void}
   */
  closeModal(commit = false) {
    if (!this.modal) return
    this.player.audio.stop('log-voice')
    if (this.modal.name === 'options' && !commit && this.savedOptions) {
      this.config = this.savedOptions
      this.applyConfig()
    }
    for (const view of this.modal.children) view.destroy()
    this.modal.view.destroy()
    const disposed = new Set([this.modal.view, ...this.modal.children])
    this.views = this.views.filter((view) => !disposed.has(view))
    this.modal.host.remove()
    this.modal = null
    this.savedOptions = null
    this.optionView = null
    this.player.hold?.start()
    this.player.stage.focus?.({ preventScroll: true })
  }

  /**
   * 键盘：Escape 关弹窗/菜单，Tab 在弹窗内循环。
   * @param {KeyboardEvent} event - 键盘事件。
   * @returns {void}
   */
  handleKey(event) {
    if (event.key === 'Escape' && this.modal) {
      event.preventDefault()
      event.stopPropagation()
      this.closeModal(false)
      return
    }
    if (event.key === 'Escape' && this.menuOpen) {
      event.preventDefault()
      event.stopPropagation()
      this.toggleMenu(false)
      return
    }
    if (event.key !== 'Tab' || !this.modal) return
    const controls = [...this.modal.host.querySelectorAll('[tabindex="0"], input')]
      .filter((node) => !node.closest('[hidden]') && node.getAttribute('aria-disabled') !== 'true')
    const first = controls[0]
    const last = controls[controls.length - 1]
    if (!controls.length) return
    const outside = !this.modal.host.contains(document.activeElement)
    if ((event.shiftKey && (document.activeElement === first || outside)) ||
        (!event.shiftKey && (document.activeElement === last || outside))) {
      event.preventDefault()
      ;(event.shiftKey ? last : first).focus()
    }
  }

  /**
   * 设置弹窗：页签、音量、文字速度与透明度。
   * @returns {void}
   */
  openOptions() {
    const view = this.popup('options', '播放设置')
    if (!view) {
      this.player.noteUiNotice?.('这一代没有导出播放设置面板')
      return
    }
    this.savedOptions = structuredClone(this.config)
    this.optionView = view
    this.optionInputs = {}
    // 战斗页签不适用于剧情播放器，参考实现同样隐藏 1、5 两页签。
    for (const index of [1, 5]) view.show(ROOT + '/TabGroup/Tab' + index, false)
    ;[2, 3, 4].forEach((index, slot) => {
      const path = ROOT + '/TabGroup/Tab' + index
      view.show(path)
      const row = view.nodes.get(view.resolve(path))?.row
      if (row) Object.assign(row, { anchor: [0, 1, 0, 1], position: [153, -60 - slot * 120] })
    })
    view.layout()
    for (const index of [2, 3, 4]) {
      const path = ROOT + '/TabGroup/Tab' + index
      view.show(path + '/Button_Tab')
      view.show(path + '/Selected_Tab', false)
      const label = index === 2 ? '战斗设置不可用于剧情播放器' : index === 3 ? '声音设置' : '文字设置'
      let button = null
      try {
        button = view.bind(path + '/Button_Tab', label, () => this.optionTab(index === 4 ? 'Texts' : 'Sounds'))
      } catch {
        continue
      }
      if (index === 2) {
        button.setAttribute('aria-disabled', 'true')
        button.tabIndex = -1
      }
    }
    for (const [name, kind] of [['BGM', 'bgm'], ['SE', 'se'], ['Voice', 'voice'], ['BGV', 'bgv']]) {
      const path = SOUND_ROOT + '/' + name
      const sliderPath = path + '/Builtin_Slider'
      const slider = view.get(sliderPath)
      if (!slider) continue
      const input = element('input', 'dotabyss-native-range')
      input.type = 'range'
      input.min = '0'
      input.max = '100'
      input.setAttribute('aria-label', name + '音量')
      slider.append(input)
      this.optionInputs[kind] = input
      input.addEventListener('input', () => {
        this.config.levels[kind] = Number(input.value)
        this.config.muted[kind] = false
        this.applyConfig()
        this.refreshOptions()
      })
      this.safeBind(view, path + '/Button_Sound', name + '静音', () => {
        this.config.muted[kind] = !this.config.muted[kind]
        this.applyConfig()
        this.refreshOptions()
      })
    }
    this.safeBind(view, SOUND_ROOT + '/AllMute/Builtin_Toggle', '全部静音', () => {
      this.config.mute = !this.config.mute
      this.applyConfig()
      this.refreshOptions()
    })
    ;['Speed0_Slow', 'Speed1_Normal', 'Speed2_High', 'Speed3_Skip'].forEach((name, index) => {
      this.safeBind(view, TEXT_ROOT + '/Speed/Select/' + name, ['慢速', '普通速度', '快速', '立即显示'][index], () => {
        this.config.speed = index
        this.applyConfig()
        this.refreshOptions()
      })
    })
    for (const value of [0, 50, 100]) {
      this.safeBind(view, TEXT_ROOT + '/Transparency/Select/Transparency_' + value, '窗口透明度 ' + value + '%', () => {
        this.config.transparency = value
        this.applyConfig()
        this.refreshOptions()
      })
    }
    this.safeBind(view, ROOT + '/Button_OptionReset', '恢复默认设置', () => {
      this.config = defaults()
      this.applyConfig()
      this.refreshOptions()
    })
    this.safeBind(view, ROOT + '/ButtonSet2/Button_Cancel', '取消设置', () => this.closeModal(false))
    this.safeBind(view, ROOT + '/ButtonSet2/Button_Confirm', '保存设置', () => {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(this.config))
      this.closeModal(true)
    })
    this.optionTab('Sounds')
    this.refreshOptions()
  }

  /**
   * 绑定控件；节点缺失时静默跳过。
   * @param {NativeView} view - 视图。
   * @param {string} path - 节点路径。
   * @param {string} label - 无障碍名称。
   * @param {Function} action - 回调。
   * @returns {HTMLElement|null} 按钮。
   */
  safeBind(view, path, label, action) {
    try {
      return view.bind(path, label, action)
    } catch {
      return null
    }
  }

  /**
   * 切换设置页签。
   * @param {string} tab - `Sounds` 或 `Texts`。
   * @returns {void}
   */
  optionTab(tab) {
    const view = this.optionView
    if (!view) return
    for (const name of ['Sounds', 'Texts', 'Battles', 'Window', 'Other']) {
      view.show(ROOT + '/ViewGroup/' + name, name === tab)
    }
    for (const [index, name] of [[2, 'Battles'], [3, 'Sounds'], [4, 'Texts']]) {
      const path = ROOT + '/TabGroup/Tab' + index
      view.show(path + '/Selected_Tab', name === tab)
      view.show(path + '/Button_Tab', name !== tab)
    }
  }

  /** @returns {void} 把设置值写回面板。 */
  refreshOptions() {
    const view = this.optionView
    if (!view) return
    for (const [name, kind] of [['BGM', 'bgm'], ['SE', 'se'], ['Voice', 'voice'], ['BGV', 'bgv']]) {
      const path = SOUND_ROOT + '/' + name
      const value = this.config.levels[kind]
      if (this.optionInputs[kind]) this.optionInputs[kind].value = String(value)
      view.setText(path + '/Value', value + '%')
      const fill = view.get(path + '/Builtin_Slider/Bar/Volume')
      if (fill) Object.assign(fill.style, { left: '0', top: '0', width: value + '%', height: '100%' })
      const handle = view.nodes.get(view.resolve(path + '/Builtin_Slider/Bar/HandleArea/Handle'))
      if (handle) Object.assign(handle.el.style, { left: value + '%', top: '0', height: '100%', transform: 'translateX(-50%)' })
      const muted = Boolean(this.config.muted[kind]) || this.config.mute
      view.show(path + '/Button_Sound/RootUI/Base/Active/On', !muted)
      view.show(path + '/Button_Sound/RootUI/Base/Active/Off', muted)
    }
    const toggle = SOUND_ROOT + '/AllMute/Builtin_Toggle/RootUI'
    view.show(toggle + '/L/On', this.config.mute)
    view.show(toggle + '/R/On', !this.config.mute)
    view.get(SOUND_ROOT + '/AllMute/Builtin_Toggle')?.setAttribute('aria-pressed', String(this.config.mute))
    ;['Speed0_Slow', 'Speed1_Normal', 'Speed2_High', 'Speed3_Skip'].forEach((name, index) => {
      this.radio(view, TEXT_ROOT + '/Speed/Select/' + name, index === this.config.speed)
    })
    for (const value of [0, 50, 100]) {
      this.radio(view, TEXT_ROOT + '/Transparency/Select/Transparency_' + value, value === this.config.transparency)
    }
    view.setOpacity(TEXT_ROOT + '/Transparency/Sample/WindowSample/Box', 1 - this.config.transparency / 100)
  }

  /**
   * 切换一组单选按钮的选中态。
   * @param {NativeView} view - 视图。
   * @param {string} path - 控件路径。
   * @param {boolean} on - 是否选中。
   * @returns {void}
   */
  radio(view, path, on) {
    view.show(path + '/RootUI/Parts/On', on)
    view.show(path + '/RootUI/Parts/Off', !on)
    view.get(path)?.setAttribute('aria-pressed', String(on))
  }

  /** @returns {void} 跳过确认弹窗。 */
  openSkip() {
    const view = this.popup('Popup_NovelSkip', '跳过剧情')
    if (!view) return
    const player = this.player
    const program = player?.program
    const engine = player?.engine
    const title = player?.story?.title
    if (title) {
      view.setText('Box/TextTitle', title)
      view.setText('Box/Contents/Box/Scenario/Text', title)
    }
    if (Number.isInteger(engine?.line) && Number.isInteger(program?.dialogue) && program.dialogue > 0) {
      const current = Math.max(1, Math.min(program.dialogue, engine.line + 1))
      view.setText('Box/Contents/Text', `第 ${current} 句 / 共 ${program.dialogue} 句`)
      view.setText('Box/Contents/TextNote', nextSegmentDialogue(program, engine.line) === null
        ? '确认后跳到本章末尾。'
        : '确认后跳到下一段。')
    }
    this.safeBind(view, 'Box/Contents/Popup_ButtonSet2/Button_Cancel', '继续播放', () => this.closeModal(true))
    this.safeBind(view, 'Box/Contents/Popup_ButtonSet2/Button_Confirm', '跳过本章剧情', async () => {
      this.closeModal(true)
      if (!program || !engine || typeof engine.seek !== 'function') return
      player.setAuto?.(false)
      const segmentTarget = nextSegmentDialogue(program, engine.line)
      if (segmentTarget !== null) {
        await engine.seek(segmentTarget)
        return
      }
      const target = Math.max(0, (program.dialogue ?? 1) - 1)
      await engine.seek(target)
      player.reveal?.()
      await engine.next?.()
    })
  }

  /** @returns {void} 已打开的对白记录按当前词典重建气泡。 */
  refreshTranslations() {
    if (this.modal?.name === 'Popup_NovelLog') this.openLog()
  }

  /** @returns {void} 对白记录。 */
  openLog() {
    const player = this.player
    if (!player.engine) return
    const view = this.popup('Popup_NovelLog', '对白记录')
    if (!view) return
    const path = 'Box/Contents/Scroll View/Viewport/Content'
    const list = view.get(path)
    if (!list) return
    list.replaceChildren()
    list.classList.add('dotabyss-native-log-list')
    Object.assign(list.style, { top: '0', left: '0', height: '100%', width: '100%', overflowY: 'auto', overflowX: 'hidden' })
    view.show('Box/Contents/Scroll View/Scrollbar', false)
    const font = this.base || { size: 36, glyphs: {} }
    const viewport = view.nodes.get(view.resolve('Box/Contents/Scroll View/Viewport'))
    const rowWidth = (viewport?.rect?.width ?? 1600) - 24
    const rect = (target, nodePath, x, y, width, height) => {
      const node = target.nodes.get(target.resolve(nodePath))
      if (node) Object.assign(node.row, { anchor: [0, 1, 0, 1], pivot: [0, 1], position: [x, -y], size: [width, height] })
    }
    const line = player.engine.line
    const commands = player.program?.commands ?? []
    for (const action of commands.filter((item) => item.dialogue !== undefined && item.dialogue <= line)) {
      const source = String(action.text ?? '').replace(/<br\s*\/?\s*>/gi, '\n').replace(/<[^>]+>/g, '').replace(/\\n/g, '\n')
      const translated = player.translateStoryText?.(source)
      const text = String(translated ?? source)
      const user = /<user>|<player>/i.test(action.speaker ?? '')
      const type = !action.speaker ? 'NarrationBalloon' : user ? 'UserBalloon' : 'CharaBalloon'
      const host = element('div', 'dotabyss-log-line')
      const layout = layoutText(text, font, { size: 36, width: 1352, lineHeight: 58 })
      const textWidth = Math.max(160, Math.ceil(layout.width))
      const textHeight = Math.ceil(layout.height)
      const boxHeight = textHeight + 40
      const height = Math.max(type === 'CharaBalloon' ? 204 : 76, boxHeight + (type === 'CharaBalloon' ? 49 : 0))
      Object.assign(host.style, {
        width: `calc(${rowWidth} * var(--dotabyss-unit))`,
        height: `calc(${height} * var(--dotabyss-unit))`,
        position: 'relative',
      })
      list.append(host)
      const rows = (this.doc.views[type] ?? []).map((row) => ({
        ...row,
        anchor: [...row.anchor],
        position: [...row.position],
        size: [...row.size],
      }))
      if (!rows.length) continue
      rows[0] = { ...rows[0], anchor: [0, 0, 1, 1], position: [0, 0], size: [0, 0], pivot: [0.5, 0.5] }
      const bubble = new NativeView(host, rows, {
        ...this.options,
        width: rowWidth,
        height,
        className: 'dotabyss-native-view',
      })
      this.views.push(bubble)
      this.modal.children.push(bubble)
      if (type === 'NarrationBalloon') {
        rect(bubble, 'Box', (rowWidth - 1392) / 2, 0, 1392, boxHeight)
        rect(bubble, 'Box/Text', 20, 20, 1352, textHeight)
        bubble.layout()
        bubble.setText('Box/Text', text, { lineHeight: 58 })
      } else if (type === 'UserBalloon') {
        rect(bubble, 'UserBalloon', rowWidth - textWidth - 98, 0, textWidth + 98, boxHeight)
        rect(bubble, 'UserBalloon/Box', 0, 0, textWidth + 40, boxHeight)
        rect(bubble, 'UserBalloon/Box/Text', 20, 20, textWidth, textHeight)
        rect(bubble, 'UserBalloon/Tail', textWidth + 34, (boxHeight - 24) / 2, 24, 24)
        bubble.layout()
        bubble.setText('UserBalloon/Box/Text', text, { lineHeight: 58 })
      } else {
        const actor = player.story.actors?.[action.actor]
        const icon = actor?.icon || player.story.icons?.[action.speaker]
        const speaker = typeof player.translateName === 'function'
          ? player.translateName(action.speaker ?? '')
          : action.speaker ?? ''
        if (icon) bubble.setImage('Thumbnail_Chara_SS/Waiting/RootUI/Fade/Base/SpriteCharaIcon', icon)
        const main = 'Serif/MainBalloon/Button'
        const mainWidth = textWidth + 116
        rect(bubble, 'Serif', 192.5, 0.5, rowWidth - 192.5, height - 0.5)
        rect(bubble, 'Serif/Name', 0.5, 0, rowWidth - 193, 42)
        rect(bubble, 'Serif/MainBalloon', 0.5, 48, mainWidth, boxHeight)
        rect(bubble, main, 4, 0, mainWidth - 4, boxHeight)
        rect(bubble, main + '/Box', 20, 0, textWidth + 60, boxHeight)
        rect(bubble, main + '/Box/Text', 20, 20, textWidth, textHeight)
        rect(bubble, main + '/Sound', mainWidth - 40, (boxHeight - 82) / 2, 36, 82)
        bubble.layout()
        bubble.setText('Serif/Name/TextName', String(speaker))
        bubble.setText(main + '/Box/Text', text, { lineHeight: 58 })
        const voice = action.voice
        bubble.show(main + '/Sound', Boolean(voice))
        if (voice) {
          bubble.bind(main + '/Sound/Button_Sound', '重听配音', () => {
            player.audio.play('log-voice', voice, { kind: 'voice' })
          })
        }
      }
      host.tabIndex = 0
      host.setAttribute('role', 'button')
      host.setAttribute('aria-label', '回到这句对白')
      const replay = () => {
        this.closeModal(true)
        void player.engine.seek(action.dialogue)
      }
      host.addEventListener('click', replay)
      host.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') {
          event.stopPropagation()
          replay()
        }
      })
    }
    list.scrollTop = list.scrollHeight
  }

  /** @returns {void} 卸载菜单与弹窗。 */
  destroy() {
    this.closeModal(true)
    this.player.stage.ownerDocument.removeEventListener('keydown', this.onKey)
    for (const view of this.views) view.destroy()
    this.views = []
    this.menu = null
    this.menuHost.remove()
  }
}
