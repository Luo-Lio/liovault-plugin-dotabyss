import assert from 'node:assert/strict'
import test from 'node:test'
import { CommandEngine } from '../../viewer/app/games/dotabyss/engine.js'
import { assetUrl, plainStoryText, prefersNativeWindow } from '../../viewer/app/games/dotabyss/player.js'

/**
 * 建一个可手动推进时钟的引擎；定时器与执行记录都在本地，不碰真实时间。
 * @param {object[]} commands - 命令流。
 * @returns {object} 引擎与控制柄。
 */
function harness(commands) {
  let time = 0
  let timerSeq = 0
  const timers = new Map()
  const log = []
  const lines = []
  const errors = []
  const adapter = {
    reset: () => log.push('reset'),
    stop: () => log.push('stop'),
    finish: () => log.push('finish'),
    reveal: () => false,
    stopVoice: () => log.push('stopVoice'),
    restoreAudio: () => log.push('restoreAudio'),
    execute: async (action, options = {}) => {
      log.push([action.op, Boolean(options.instant)])
    },
  }
  const engine = new CommandEngine({ version: 2, commands }, adapter, {
    now: () => time,
    setTimer: (callback, delay) => {
      const id = ++timerSeq
      timers.set(id, { callback, at: time + delay / 1000 })
      return id
    },
    clearTimer: (id) => timers.delete(id),
    onLine: (action, line) => lines.push(line),
    onEnd: () => log.push('end'),
    onError: (error) => errors.push(error),
  })

  /**
   * 推进虚拟时间，按到期顺序执行定时器并让出微任务。
   * @param {number} seconds - 秒数。
   * @returns {Promise<void>}
   */
  async function tick(seconds) {
    const target = time + seconds
    for (;;) {
      const due = [...timers.entries()]
        .filter(([, item]) => item.at <= target)
        .sort((left, right) => left[1].at - right[1].at)
      if (due.length === 0) break
      const [id, item] = due[0]
      timers.delete(id)
      time = Math.max(time, item.at)
      item.callback()
      await Promise.resolve()
      await Promise.resolve()
    }
    time = target
    await Promise.resolve()
    await Promise.resolve()
  }

  return { engine, log, lines, errors, tick }
}

/** @param {string} op - 命令名。 @param {string[]} args - 参数。 @param {object} [extra] - 附加字段。 @returns {object} 命令。 */
function command(op, args = [], extra = {}) {
  return { op, args, source: 0, ...extra }
}

test('引擎:从第一句开始,推进到下一句,再回看时重放舞台', async () => {
  const { engine, log, lines } = harness([
    command('bg', ['abg001'], { resource: 'assets/bg/a.png' }),
    command('message', ['甲', '第一句'], { dialogue: 0 }),
    command('message', ['乙', '第二句'], { dialogue: 1 }),
  ])
  await engine.start()
  assert.deepEqual(lines, [0])
  assert.equal(engine.line, 0)
  assert.equal(engine.waiting, true)

  await engine.next()
  assert.deepEqual(lines, [0, 1])
  assert.equal(engine.line, 1)

  await engine.previous()
  assert.equal(engine.line, 0)
  // 回看先重建：背景与第一句都以立即模式执行，不播动画。
  assert.deepEqual(log.filter((item) => Array.isArray(item)).slice(-2), [['bg', true], ['message', true]])
  assert.deepEqual(lines, [0, 1, 0])
})

test('引擎:回看重放结束后先恢复音频,再执行目标对白', async () => {
  const { engine, log } = harness([
    command('bgmplay', ['bgm', 'intro'], { audio: 'assets/bgm/intro.ogg' }),
    command('message', ['甲', '第一句'], { dialogue: 0 }),
    command('message', ['甲', '第二句'], { dialogue: 1 }),
  ])
  await engine.start()
  await engine.next()
  await engine.previous()
  const replay = log.slice(log.lastIndexOf('stop') + 1)
  assert.deepEqual(replay.slice(-3), [['bgmplay', true], 'restoreAudio', ['message', true]])
})

test('引擎:较新的 seek 代际会取消尚未完成 reset 的旧重放', async () => {
  const { engine, log, lines } = harness([
    command('bg', ['a'], { resource: 'assets/bg/a.png' }),
    command('message', ['甲', '第一句'], { dialogue: 0 }),
    command('message', ['甲', '第二句'], { dialogue: 1 }),
  ])
  await engine.start()
  await engine.next()
  const pendingResets = []
  engine.adapter.reset = () => new Promise((resolve) => pendingResets.push(resolve))
  const executionsBeforeSeek = log.filter(Array.isArray).length

  const obsolete = engine.seek(0)
  const current = engine.seek(1)
  assert.equal(pendingResets.length, 2)
  pendingResets[0]()
  await obsolete
  assert.equal(log.filter(Array.isArray).length, executionsBeforeSeek)

  pendingResets[1]()
  await current
  assert.equal(log.filter(Array.isArray).length, executionsBeforeSeek + 2)
  assert.deepEqual(lines, [0, 1, 1])
})

test('引擎:wait 按脚本时间阻塞,到点后继续到下一句', async () => {
  const { engine, lines, tick } = harness([
    command('message', ['甲', '第一句'], { dialogue: 0 }),
    command('wait', ['2']),
    command('message', ['甲', '第二句'], { dialogue: 1 }),
  ])
  await engine.start()
  assert.deepEqual(lines, [0])
  const pending = engine.next()
  assert.deepEqual(lines, [0])

  await tick(1.9)
  assert.deepEqual(lines, [0])
  await tick(0.2)
  await pending
  assert.deepEqual(lines, [0, 1])
})

test('引擎:labeljump 跳到标签之后,未知标签报错', async () => {
  const { engine, lines, errors } = harness([
    command('message', ['甲', '开头'], { dialogue: 0 }),
    command('labeljump', ['L1']),
    command('message', ['甲', '被跳过'], { dialogue: 1 }),
    { op: ':L1', args: [], source: 3, label: true },
    command('message', ['甲', '跳转后'], { dialogue: 2 }),
  ])
  await engine.start()
  await engine.next()
  assert.deepEqual(lines, [0, 2])
  assert.deepEqual(errors, [])

  const broken = harness([command('labeljump', ['nowhere'])])
  await broken.engine.start()
  assert.equal(broken.errors.length, 1)
  assert.match(broken.errors[0].message, /跳转目标不存在/u)
})

test('引擎:异步命令按延迟执行,推进对白不取消 CONT 模式', async () => {
  const { engine, log, lines, tick } = harness([
    command('message', ['甲', '第一句'], { dialogue: 0 }),
    command('seplay', ['tag', 'se1'], { async: true, delay: 0.5, skipMode: 'CONT', source: 1, audio: 'assets/se/a.wav' }),
    command('message', ['甲', '第二句'], { dialogue: 1 }),
  ])
  await engine.start()
  await engine.next()
  assert.deepEqual(lines, [0, 1])
  assert.equal(log.some((item) => Array.isArray(item) && item[0] === 'seplay'), false)
  await tick(0.5)
  assert.equal(log.some((item) => Array.isArray(item) && item[0] === 'seplay'), true)
})

test('引擎:waitorclick 期间点击只结束等待,不取消已排程的延迟淡入', async () => {
  const { engine, log, lines, tick } = harness([
    command('message', ['', '第一句'], { dialogue: 0 }),
    command('waitorclick', ['1']),
    command('fade', ['In', 'Black', '1'], { async: true, delay: 1, skipMode: 'STOP' }),
    command('waitorclick', ['5']),
    command('message', ['', '第二句'], { dialogue: 1 }),
  ])
  await engine.start()
  const toBlack = engine.next()
  await tick(1)
  // 第一个 waitorclick 到时后，淡入排在 1 秒后，引擎停在第二个 waitorclick。
  assert.equal(engine.clickWait, true)
  assert.equal(log.some((item) => Array.isArray(item) && item[0] === 'fade'), false)

  await engine.next()
  // 点击要立刻结束当前 waitorclick，但不能把无关的延迟演出一起作废。
  await tick(0.1)
  assert.deepEqual(lines, [0, 1])
  assert.equal(engine.clickWait, false)
  await tick(1)
  assert.equal(log.filter((item) => Array.isArray(item) && item[0] === 'fade').length, 1)
  await toBlack
})

test('引擎:快进把等待缩短到八分之一,恢复后保留脚本时间轴', async () => {
  const { engine, lines, tick } = harness([
    command('message', ['甲', '第一句'], { dialogue: 0 }),
    command('wait', ['8']),
    command('message', ['甲', '第二句'], { dialogue: 1 }),
  ])
  await engine.start()
  engine.setFastForward(true)
  const pending = engine.next()
  await tick(1.1)
  await pending
  assert.deepEqual(lines, [0, 1])
  engine.setFastForward(false)
  assert.ok(engine.time >= 7.9)
})

test('引擎:非 v2 程序直接拒绝', () => {
  assert.throws(() => new CommandEngine({ version: 1, events: [] }, {}), /命令流格式无效/u)
  assert.throws(() => new CommandEngine({ version: 2 }, {}), /命令流格式无效/u)
})

test('文本:排版标签转纯文本,换行与玩家名都还原', () => {
  assert.equal(plainStoryText('你好<br>再见'), '你好\n再见')
  assert.equal(plainStoryText('<size=48>标题</size>'), '标题')
  assert.equal(plainStoryText('<user>的回合'), '你的回合')
  assert.equal(plainStoryText('第一行\\n第二行'), '第一行\n第二行')
  assert.equal(plainStoryText(''), '')
  assert.equal(plainStoryText(null), '')
})

test('地址:代际相对路径按段编码,根地址有无尾斜杠都成立', () => {
  assert.equal(assetUrl('/lib/dotabyss', 'assets/bg/a b.png'), '/lib/dotabyss/assets/bg/a%20b.png')
  assert.equal(assetUrl('/lib/', 'stories/一.json'), '/lib/stories/%E4%B8%80.json')
})

test('原生对话框:窄屏让位给页面文本框,读不到宽度时按桌面处理', () => {
  assert.equal(prefersNativeWindow(320), false)
  assert.equal(prefersNativeWindow(639), false)
  assert.equal(prefersNativeWindow('375'), false)
  assert.equal(prefersNativeWindow(640), true)
  assert.equal(prefersNativeWindow(1440), true)
  assert.equal(prefersNativeWindow(undefined), true)
  assert.equal(prefersNativeWindow(Number.NaN), true)
})
