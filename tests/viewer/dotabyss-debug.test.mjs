import assert from 'node:assert/strict'
import test from 'node:test'
import {
  currentDebugIndex,
  debugSummary,
  previewText,
  seekTargetFor,
} from '../../viewer/app/games/dotabyss/dotabyss-debug.js'

/**
 * 造一条命令。
 * @param {string} op - 命令名。
 * @param {string[]} [args] - 参数。
 * @param {object} [extra] - 附加字段。
 * @returns {object} 命令。
 */
function command(op, args = [], extra = {}) {
  return { op, args, source: 0, ...extra }
}

/** @returns {object[]} 一段覆盖对白、等待、标签与用户名的命令流。 */
function commands() {
  return [
    command('bg', ['abg001'], { source: 0, resource: 'assets/bg/a.png' }),
    command('message', ['甲', '<size=32>第一句</size>'], {
      source: 1, dialogue: 0, speaker: '甲', text: '<size=32>第一句</size>',
    }),
    command('wait', ['1.2'], { source: 2 }),
    command('message', ['<user>', '第二句<br>换行'], {
      source: 3, dialogue: 1, speaker: '<user>', text: '第二句<br>换行',
    }),
    command(':L1', [], { source: 4, label: true }),
  ]
}

test('摘要:按命令流生成下标、行号、说话人与预览', () => {
  const summary = debugSummary(commands())
  assert.equal(summary.total, 5)
  assert.equal(summary.truncated, false)
  assert.deepEqual(summary.rows[0], {
    index: 0,
    op: 'bg',
    line: 1,
    speaker: '',
    preview: 'abg001',
    dialogue: null,
    label: false,
  })
  assert.equal(summary.rows[1].line, 2)
  assert.equal(summary.rows[1].speaker, '甲')
  assert.equal(summary.rows[1].preview, '第一句')
  assert.equal(summary.rows[1].dialogue, 0)
  // 玩家名统一成「你」，换行在预览里折叠成空格。
  assert.equal(summary.rows[3].speaker, '你')
  assert.equal(summary.rows[3].preview, '第二句 换行')
  // 标签命令没有正文，预览为空，但 op 保留。
  assert.equal(summary.rows[4].op, ':L1')
  assert.equal(summary.rows[4].preview, '')
  assert.equal(summary.rows[4].label, true)
})

test('摘要:空命令表与非法输入返回空结构', () => {
  for (const value of [null, undefined, [], {}, 'x', 42]) {
    const summary = debugSummary(value)
    assert.deepEqual(summary, { rows: [], total: 0, truncated: false }, String(value))
  }
})

test('摘要:超过行数上限时截断并标记', () => {
  const summary = debugSummary(commands(), { max: 2 })
  assert.equal(summary.rows.length, 2)
  assert.equal(summary.total, 5)
  assert.equal(summary.truncated, true)

  const none = debugSummary(commands(), { max: 0 })
  assert.equal(none.rows.length, 0)
  assert.equal(none.truncated, true)

  const all = debugSummary(commands(), { max: 99 })
  assert.equal(all.rows.length, 5)
  assert.equal(all.truncated, false)
})

test('摘要:预览上限可调，长文本截到指定字符数', () => {
  const summary = debugSummary([
    command('message', ['甲', '一二三四五六'], { dialogue: 0, speaker: '甲', text: '一二三四五六' }),
  ], { limit: 3 })
  assert.equal(summary.rows[0].preview, '一二三…')
})

test('预览:折叠空白、还原标签与换行', () => {
  assert.equal(previewText('  a\n\tb  '), 'a b')
  assert.equal(previewText('你好<br>世界'), '你好 世界')
  assert.equal(previewText('<size=48>标题</size>'), '标题')
  assert.equal(previewText('<user>的回合'), '你的回合')
  assert.equal(previewText('第一行\\n第二行'), '第一行 第二行')
  assert.equal(previewText(''), '')
  assert.equal(previewText(null), '')
  assert.equal(previewText(undefined), '')
})

test('预览:按码点截断，边界与零上限都稳定', () => {
  const long = '字'.repeat(80)
  const cut = previewText(long)
  assert.equal([...cut].length, 73)
  assert.equal(cut.endsWith('…'), true)
  assert.equal(previewText('字'.repeat(3), 3), '字'.repeat(3))
  assert.equal(previewText('字', 0), '…')
  assert.equal(previewText('', 0), '')
  // 代理对按一个字符计数，不把 emoji 劈成半个。
  assert.equal(previewText('😀'.repeat(10), 2), '😀😀…')
})

test('当前行:按对白序号找命令下标', () => {
  const list = commands()
  assert.equal(currentDebugIndex(list, 0), 1)
  assert.equal(currentDebugIndex(list, 1), 3)
  assert.equal(currentDebugIndex(list, -1), -1)
  assert.equal(currentDebugIndex(list, 2), -1)
  assert.equal(currentDebugIndex(list, 1.5), -1)
  assert.equal(currentDebugIndex(null, 0), -1)
})

test('跳转:点击任意行换算成下一条对白序号', () => {
  const list = commands()
  // 背景行之后的第一句是 dialogue 0。
  assert.equal(seekTargetFor(list, 0), 0)
  // 对白行落到自己。
  assert.equal(seekTargetFor(list, 1), 0)
  // 等待行落到下一句 dialogue 1。
  assert.equal(seekTargetFor(list, 2), 1)
  assert.equal(seekTargetFor(list, 3), 1)
  // 末尾只有标签，没有后续对白。
  assert.equal(seekTargetFor(list, 4), null)
  // 越界与非法输入。
  assert.equal(seekTargetFor(list, 5), null)
  assert.equal(seekTargetFor(list, -1), null)
  assert.equal(seekTargetFor(list, 1.5), null)
  assert.equal(seekTargetFor(null, 0), null)
  assert.equal(seekTargetFor([], 0), null)
})
