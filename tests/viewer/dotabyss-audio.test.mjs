import assert from 'node:assert/strict'
import test from 'node:test'
import { StoryAudio } from '../../viewer/app/games/dotabyss/audio.js'

/** @returns {object} 可触发 ended 事件的伪音频元素。 */
function fakeAudio() {
  const handlers = new Map()
  return {
    src: '',
    loop: false,
    preload: '',
    volume: 0,
    paused: true,
    ended: false,
    currentTime: 0,
    play() {
      this.paused = false
      this.ended = false
      return Promise.resolve()
    },
    pause() {
      this.paused = true
    },
    removeAttribute(name) {
      if (name === 'src') this.src = ''
    },
    addEventListener(name, handler) {
      handlers.set(name, handler)
    },
    removeEventListener(name, handler) {
      if (handlers.get(name) === handler) handlers.delete(name)
    },
    emit(name) {
      this.ended = name === 'ended'
      handlers.get(name)?.()
    },
  }
}

/** @returns {{audio: StoryAudio, created: object[]}} 建音频测试夹具。 */
function harness() {
  const created = []
  const audio = new StoryAudio({
    createAudio: () => {
      const value = fakeAudio()
      created.push(value)
      return value
    },
    now: () => 0,
    setTimer: () => 1,
    clearTimer: () => {},
  })
  return { audio, created }
}

/** @param {number} actual - 实际值。 @param {number} expected - 期望值。 */
function assertClose(actual, expected) {
  assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} 不接近期望值 ${expected}`)
}

test('语音播放时压低全部背景语音,结束后恢复原音量', async () => {
  const { audio } = harness()
  const bgv = audio.play('bgv-a', 'bgv-a.ogg', { kind: 'bgv', volume: 0.8 })
  const secondBgv = audio.play('bgv-b', 'bgv-b.ogg', { kind: 'bgv', volume: 0.4 })
  const firstVoice = audio.play('voice', 'voice-a.ogg', { kind: 'voice' })
  assertClose(bgv.audio.volume, 0.28)
  assertClose(secondBgv.audio.volume, 0.14)

  audio.level('bgv', 0.5)
  assertClose(bgv.audio.volume, 0.14)
  assertClose(secondBgv.audio.volume, 0.07)
  await audio.fade('bgv-a', 0.4)
  assertClose(bgv.audio.volume, 0.07)
  assertClose(secondBgv.audio.volume, 0.07)

  const secondVoice = audio.play('voice', 'voice-b.ogg', { kind: 'voice' })
  firstVoice.onEnded()
  assertClose(bgv.audio.volume, 0.07)
  assertClose(secondBgv.audio.volume, 0.07)
  secondVoice.audio.emit('ended')
  assertClose(bgv.audio.volume, 0.2)
  assertClose(secondBgv.audio.volume, 0.2)
})

test('语音通道接上分析器后按波形响度给出 0 到 1 的口型值', async () => {
  let connected = 0
  const analyser = {
    fftSize: 0,
    smoothingTimeConstant: 0,
    connect() {},
    disconnect() {},
    getByteTimeDomainData(samples) {
      samples.fill(160)
    },
  }
  const context = {
    destination: {},
    createMediaElementSource: () => ({
      connect() {
        connected += 1
      },
      disconnect() {},
    }),
    createAnalyser: () => analyser,
    resume: () => Promise.resolve(),
  }
  const audio = new StoryAudio({
    createAudio: () => fakeAudio(),
    createAudioContext: () => context,
    now: () => 0,
    setTimer: () => 1,
    clearTimer: () => {},
  })

  assert.equal(audio.voiceLevel(), 0)
  audio.play('voice', 'voice.ogg', { kind: 'voice' })
  // 波形偏离中点 0.25，扣掉底噪后约为 0.96。
  assert.ok(Math.abs(audio.voiceLevel() - 0.96) < 1e-9)
  assert.ok(connected >= 1)

  await audio.stop('voice')
  assert.equal(audio.voiceLevel(), 0)
})

test('停止 voice 与替换通道都会解除对应 duck', async () => {
  const { audio } = harness()
  const bgv = audio.play('bgv', 'bgv.ogg', { kind: 'bgv', volume: 0.6 })
  audio.play('voice', 'voice.ogg', { kind: 'voice' })
  assertClose(bgv.audio.volume, 0.21)
  await audio.stop('voice')
  assertClose(bgv.audio.volume, 0.6)
})
