/**
 * DOTABYSS 指令检查器的纯函数：把命令流压成侧栏可用的行，并换算跳转目标。
 *
 * 页面只负责 DOM 与事件；行摘要、当前行判定与 `engine.seek()` 的目标换算都在
 * 这里，便于 Node 测试。
 *
 * `engine.seek(line)` 的参数是**对白序号**（`action.dialogue`，从 0 开始），
 * 不是命令数组下标。点侧栏某一行时，先找该行本身或其后最近的对白命令，再把
 * 它的 `dialogue` 交给引擎；没有后续对白时返回 null，由页面提示无法定位。
 *
 * @module viewer/app/core/dotabyss-debug
 */

/** 文本预览的默认字符上限。 */
export const PREVIEW_LIMIT = 72
/** 侧栏默认最多列出的命令数；超出的章节只提示，不把几千个按钮塞进 DOM。 */
export const MAX_ROWS = 2000

/**
 * 把脚本正文压成单行预览。
 * @param {unknown} value - 原始文本（可能带排版标签）。
 * @param {number} [limit] - 字符上限（按码点计）。
 * @returns {string} 空白折叠后的预览；超长时以省略号结尾。
 */
export function previewText(value, limit = PREVIEW_LIMIT) {
  const flat = String(value ?? '')
    .replace(/<user>/giu, '你')
    .replace(/<br\s*\/?\s*>/giu, ' ')
    .replace(/<[^<>]{1,64}>/gu, '')
    .replace(/\\n/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
  const parsed = Number(limit)
  const max = Number.isFinite(parsed) ? Math.max(0, Math.floor(parsed)) : PREVIEW_LIMIT
  const chars = [...flat]
  return chars.length <= max ? flat : chars.slice(0, max).join('') + '…'
}

/**
 * 把命令流压成侧栏行。
 * @param {unknown} commands - `program.commands`。
 * @param {{limit?: number, max?: number}} [options] - 预览上限与行数上限。
 * @returns {{rows: object[], total: number, truncated: boolean}} 摘要。
 */
export function debugSummary(commands, { limit = PREVIEW_LIMIT, max = MAX_ROWS } = {}) {
  if (!Array.isArray(commands)) return { rows: [], total: 0, truncated: false }
  const total = commands.length
  const parsed = Number(max)
  const cap = Number.isFinite(parsed) ? Math.max(0, Math.floor(parsed)) : total
  const count = Math.min(total, cap)
  const rows = []
  for (let index = 0; index < count; index += 1) {
    const action = commands[index] ?? {}
    const dialogue = Number.isInteger(action.dialogue) ? action.dialogue : null
    const rawSpeaker = String(action.speaker ?? '')
    const args = Array.isArray(action.args) ? action.args : []
    // 对白取正文；其余命令把参数拼成一行，标签只显示 op，避免预览空着。
    const text = dialogue !== null ? action.text : (action.label ? '' : args.join(' '))
    rows.push({
      index,
      op: String(action.op ?? ''),
      line: Number.isInteger(action.source) ? action.source + 1 : index + 1,
      speaker: rawSpeaker === '<user>' ? '你' : rawSpeaker,
      preview: previewText(text, limit),
      dialogue,
      label: Boolean(action.label),
    })
  }
  return { rows, total, truncated: count < total }
}

/**
 * 当前对白对应的命令下标。
 * @param {unknown} commands - `program.commands`。
 * @param {number} line - `engine.line`（对白序号）。
 * @returns {number} 命令下标；尚未开始或找不到时为 -1。
 */
export function currentDebugIndex(commands, line) {
  if (!Array.isArray(commands) || !Number.isInteger(line) || line < 0) return -1
  return commands.findIndex((action) => action?.dialogue === line)
}

/**
 * 把被点击的命令行换算成 `engine.seek()` 的目标对白序号。
 * @param {unknown} commands - `program.commands`。
 * @param {number} index - 被点击的命令下标。
 * @returns {number|null} 对白序号；该行之后没有对白时为 null。
 */
export function seekTargetFor(commands, index) {
  if (!Array.isArray(commands) || !Number.isInteger(index) || index < 0 || index >= commands.length) {
    return null
  }
  for (let at = index; at < commands.length; at += 1) {
    const dialogue = commands[at]?.dialogue
    if (Number.isInteger(dialogue)) return dialogue
  }
  return null
}
