import assert from 'node:assert/strict'
import test from 'node:test'

import { CommandEngine } from '../../viewer/app/games/dotabyss/engine.js'
import { StoryScene } from '../../viewer/app/games/dotabyss/scene.js'

/** 最小 DOM 节点：只实现舞台层用到的属性与方法。 */
class FakeElement {
  /** @param {string} tag - 标签名。 */
  constructor(tag) {
    this.tagName = tag
    this.style = {}
    this.dataset = {}
    this.className = ''
    this.hidden = false
    this.isConnected = true
    this.parent = null
    this.children = []
    this.classes = []
    this.srcAssignments = []
    this._src = ''
    this.decodeImpl = null
    this.decode = () => this.decodeImpl ? this.decodeImpl(this) : Promise.resolve()
    Object.defineProperty(this, 'src', {
      get: () => this._src,
      set: (value) => {
        this._src = value
        this.srcAssignments.push(value)
      },
    })
    this.classList = {
      /** @param {string} name - 类名。 @returns {void} */
      add: (name) => {
        this.classes.push(name)
        this.className = `${this.className} ${name}`.trim()
      },
    }
  }

  /** @param {...FakeElement} nodes - 子节点。 @returns {void} */
  append(...nodes) {
    for (const node of nodes) {
      node.parent = this
      this.children.push(node)
    }
  }

  /** @param {...FakeElement} nodes - 子节点。 @returns {void} */
  prepend(...nodes) {
    for (const node of nodes) {
      node.parent = this
      this.children.unshift(node)
    }
  }

  /** @param {...FakeElement} nodes - 新子节点。 @returns {void} */
  replaceChildren(...nodes) {
    for (const child of this.children) child.isConnected = false
    this.children = []
    this.append(...nodes)
  }

  /** @param {FakeElement} node - 替换当前节点。 @returns {void} */
  replaceWith(node) {
    if (!this.parent) return
    const index = this.parent.children.indexOf(this)
    node.parent = this.parent
    node.isConnected = true
    this.parent.children[index] = node
    this.parent = null
    this.isConnected = false
  }

  /** @returns {void} */
  remove() {
    if (!this.parent) return
    this.parent.children = this.parent.children.filter((item) => item !== this)
    this.parent = null
    this.isConnected = false
  }

  /** @param {string} name - 属性名。 @returns {void} */
  removeAttribute(name) {
    if (name === 'src') this.src = ''
  }

  /** @returns {object} 固定矩形。 */
  getBoundingClientRect() {
    return { width: 1920, height: 1080 }
  }

  /** @param {string} tag - 标签名。 @returns {FakeElement} 副本。 */
  cloneNode() {
    const clone = new FakeElement(this.tagName)
    clone.decodeImpl = this.decodeImpl
    clone.src = this.src
    clone.hidden = this.hidden
    clone.style = { ...this.style }
    return clone
  }
}

/** @returns {object} 只够舞台层使用的播放器替身。 */
function harness() {
  const stage = new FakeElement('div')
  stage.ownerDocument = { createElement: (tag) => new FakeElement(tag) }
  const back = new FakeElement('img')
  const camera = new FakeElement('div')
  stage.append(back, camera)
  const player = {
    stage,
    back,
    camera,
    window: null,
    story: { actors: {}, program: { dot_stage: false } },
    animations: new Set(),
    token: 0,
    sceneBase: '/scene',
    asset: (path) => path,
    spineReady: () => true,
    mountSpine: () => ({ booted: Promise.resolve(), play: () => true, destroy() {} }),
    fetchJson: async () => { throw new Error('测试不读取文档') },
    portraitScene: async () => ({ layers: [] }),
    /** @param {FakeElement} element - 目标。 @param {object} properties - 样式。 @returns {Promise<void>} */
    animate: async (element, properties) => { Object.assign(element.style, properties) },
  }
  const scene = new StoryScene(player)
  return { scene, player, camera, back, stage }
}

/** 向舞台塞一个已经载入的立绘，绕过图片与分层文档。 @returns {object} 角色。 */
function actor(scene, id = 'chara_1') {
  const record = {
    el: new FakeElement('div'),
    body: new FakeElement('div'),
    x: 100,
    y: 50,
    scale: 1,
    scaleX: 1,
    scaleY: 1,
    facing: 1,
    rotation: 0,
    offsetX: 0,
    offsetY: 0,
    face: 'Normal',
    closed: false,
    pose: 0,
    layers: [],
    anchors: {},
  }
  scene.root.append(record.el)
  scene.actors.set(id, record)
  return record
}

/** @param {StoryScene} scene - 舞台。 @param {string} op - 命令。 @param {string[]} args - 参数。 @returns {Promise<boolean>} */
function run(scene, op, args) {
  return scene.execute({ op, args, source: 0 })
}

/** @returns {{promise: Promise<void>, resolve: () => void, reject: (error: Error) => void}} */
function deferred() {
  let resolve
  let reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

test('seek 集成:复用演员并只重置一次,未重放的演员在提交时清理', async () => {
  const { scene, player } = harness()
  player.story.actors.chara_1 = { file: '/body.png', scene: '/portrait.json' }
  player.story.actors.chara_hidden = { file: '/body.png', scene: '/portrait.json' }
  player.portraitScene = async () => ({
    layers: [
      { file: '/body.png', active: true, name: 'Pose/Body' },
      { file: '/normal.png', active: true, name: 'Pose/FaceContent/Normal' },
      { file: '/happy.png', active: true, name: 'Pose/FaceContent/Happy' },
    ],
  })
  const commands = [
    { op: 'bg', args: [], resource: '/bg.png', source: 0 },
    { op: 'message', args: ['甲', '第一句'], dialogue: 0, source: 1 },
    { op: 'charaload', args: ['chara_1'], source: 2 },
    { op: 'charaface', args: ['chara_1', 'FaceHappy'], source: 3 },
    { op: 'charaload', args: ['chara_hidden'], hidden: true, source: 4 },
    { op: 'message', args: ['甲', '第二句'], dialogue: 1, source: 5 },
  ]
  const resets = []
  const stops = []
  const engine = new CommandEngine({ version: 2, commands }, {
    reset: (options) => {
      resets.push(options)
      player.token += 1
      scene.reset(options)
      if (!options?.keepBackground) {
        player.back.hidden = true
        player.back.removeAttribute('src')
      }
    },
    stop: () => {
      stops.push('stop')
      scene.reset()
    },
    finishSeek: () => scene.finishSeek(),
    restoreAudio: () => {},
    reveal: () => false,
    execute: (action, options) => action.dialogue === undefined ? scene.execute(action, options) : true,
  })

  await engine.start()
  assert.equal(scene.actors.has('chara_1'), false)
  await engine.next()
  const retainedActor = scene.actors.get('chara_1')
  const retainedHiddenActor = scene.actors.get('chara_hidden')
  const retainedRoot = retainedActor.el
  let viewersDestroyed = 0
  retainedActor.viewer = { setPaused() {}, destroy: () => { viewersDestroyed += 1 } }
  retainedHiddenActor.viewer = { setPaused() {}, destroy: () => { viewersDestroyed += 1 } }
  assert.equal(retainedActor.el.hidden, true)
  assert.equal(scene.actors.get('chara_1').layers.find((layer) => layer.file === '/happy.png').el.hidden, false)

  const resetCount = resets.length
  const stopCount = stops.length
  await engine.seek(1)
  assert.equal(resets.length, resetCount + 1)
  assert.equal(resets.at(-1).keepActors, true)
  assert.equal(resets.at(-1).keepBackground, true)
  assert.equal(stops.length, stopCount)
  assert.equal(viewersDestroyed, 0)
  assert.strictEqual(scene.actors.get('chara_1').el, retainedRoot)
  assert.equal(scene.actors.get('chara_1').el.hidden, false)
  assert.equal(scene.actors.get('chara_1').el.style.opacity, '1')
  assert.equal(scene.actors.get('chara_hidden').el.hidden, true)
  assert.equal(scene.actors.get('chara_1').layers.find((layer) => layer.file === '/happy.png').el.hidden, false)
  assert.equal(scene.actors.get('chara_1').layers.find((layer) => layer.file === '/normal.png').el.hidden, true)
  assert.equal(scene.actors.get('chara_hidden').el.style.opacity, '0')
  assert.equal(player.back.src, '/bg.png')

  await engine.seek(0)
  assert.equal(scene.actors.has('chara_1'), false)
  assert.equal(scene.actors.has('chara_hidden'), false)
  assert.equal(retainedRoot.isConnected, false)
  assert.equal(viewersDestroyed, 2)
})

test('seek 复用演员当前图层解码失败时保持隐藏并暂停 viewer', async () => {
  const { scene, player } = harness()
  player.story.actors.chara_1 = { file: '/broken.png', scene: '/portrait.json' }
  player.portraitScene = async () => ({
    layers: [
      { file: '/broken.png', active: true, name: 'Pose/Body' },
      { file: '/normal.png', active: true, name: 'Pose/FaceContent/Normal' },
    ],
  })
  player.stage.ownerDocument.createElement = (tag) => {
    const image = new FakeElement(tag)
    if (tag === 'img') {
      image.decodeImpl = (element) => element.src === '/broken.png'
        ? Promise.reject(new Error('图片解码失败'))
        : Promise.resolve()
    }
    return image
  }

  const record = await scene.actor('chara_1')
  let paused = false
  record.viewer = { setPaused: (value) => { paused = value } }
  scene.reset({ keepActors: true })
  await run(scene, 'charaload', ['chara_1'])

  assert.equal(record.el.hidden, true)
  assert.equal(record.el.style.opacity, '0')
  assert.equal(paused, true)
})

test('场景:副图解码完成后再替换,迟到的背景不能覆盖更新资源', async () => {
  const { scene, player } = harness()
  const slowImage = deferred()
  player.stage.ownerDocument.createElement = (tag) => {
    const image = new FakeElement(tag)
    if (tag === 'img') image.decodeImpl = (element) => element.src === '/slow.png' ? slowImage.promise : Promise.resolve()
    return image
  }

  const first = await scene.image('slot', '/first.png')
  const pendingImage = scene.image('slot', '/slow.png')
  assert.strictEqual(scene.images.get('slot').el, first)
  assert.equal(first.isConnected, true)
  slowImage.resolve()
  const second = await pendingImage
  assert.strictEqual(scene.images.get('slot').el, second)
  assert.equal(first.isConnected, false)

  const slowBackground = deferred()
  player.back.decodeImpl = (element) => element.src === '/old-bg.png' ? slowBackground.promise : Promise.resolve()
  const pendingBackground = scene.setBackground('/old-bg.png')
  await scene.setBackground('/new-bg.png')
  slowBackground.resolve()
  await pendingBackground
  assert.equal(player.back.src, '/new-bg.png')
})

test('场景:角色表情解码后再切换,失败的图层保留当前画面', async () => {
  const { scene, player } = harness()
  const happyDecode = deferred()
  player.story.actors.chara_face = { file: '/body.png', scene: '/portrait.json' }
  player.portraitScene = async () => ({
    layers: [
      { file: '/body.png', active: true, name: 'Pose/Body' },
      { file: '/normal.png', active: true, name: 'Pose/FaceContent/Normal' },
      { file: '/happy.png', active: true, name: 'Pose/FaceContent/Happy' },
      { file: '/sad.png', active: true, name: 'Pose/FaceContent/Sad' },
    ],
  })
  player.stage.ownerDocument.createElement = (tag) => {
    const image = new FakeElement(tag)
    if (tag === 'img') {
      image.decodeImpl = (element) => {
        if (element.src === '/happy.png') return happyDecode.promise
        if (element.src === '/sad.png') return Promise.reject(new Error('图片解码失败'))
        return Promise.resolve()
      }
    }
    return image
  }

  const record = await scene.actor('chara_face')
  await run(scene, 'charashow', ['chara_face', '0'])
  const normal = record.layers.find((layer) => layer.file === '/normal.png').el
  const happy = record.layers.find((layer) => layer.file === '/happy.png').el
  const switchFace = run(scene, 'charaface', ['chara_face', 'FaceHappy'])
  assert.equal(normal.hidden, false)
  assert.equal(happy.hidden, true)
  await run(scene, 'charaface', ['chara_face', 'FaceNormal'])
  happyDecode.resolve()
  await switchFace
  assert.equal(normal.hidden, false)
  assert.equal(happy.hidden, true)

  await run(scene, 'charaface', ['chara_face', 'FaceHappy'])
  assert.equal(normal.hidden, true)
  assert.equal(happy.hidden, false)

  await run(scene, 'charaface', ['chara_face', 'FaceSad'])
  assert.equal(happy.hidden, false)
  assert.equal(record.layers.find((layer) => layer.file === '/sad.png').el.hidden, true)
})

test('场景:dotcamerazoom 与 dotcameramove 更新同一个相机状态', async () => {
  const { scene, camera } = harness()

  assert.equal(await run(scene, 'dotcamerazoom', ['1.3', '0', 'Set']), true)
  assert.match(camera.style.transform, /scale\(1\.3\)/u)

  await run(scene, 'dotcameramove', ['15', '0', 'LinearTarget', '0', 'OnlyX'])
  assert.match(camera.style.transform, /translate\(calc\(15 \* var\(--dotabyss-unit\)\)/u)
  assert.doesNotMatch(camera.style.transform, /translate\(calc\(15 [^)]*\), calc\(-0/u)

  await run(scene, 'dotcameramove', ['0', '200', 'LinearTarget', '0', 'OnlyY'])
  // OnlyY 保留上次的 x=15，只改 y。
  assert.match(camera.style.transform, /translate\(calc\(15 \* var\(--dotabyss-unit\)\), calc\(-200/u)
})

test('场景:分层立绘的阴影挂到 Body 而不是最底层图层', async () => {
  const { scene, player } = harness()
  player.story.actors.chara_1 = { file: '/body.png', scene: '/scene.json' }
  player.portraitScene = async () => ({
    width: 100,
    height: 200,
    layers: [
      { file: '/back.png', x: 0, y: 0, width: 10, height: 10, active: true, name: 'Pose/BackContent/BackContent01' },
      { file: '/body.png', x: 0, y: 0, width: 10, height: 10, active: true, name: 'Pose/Body' },
      { file: '/front.png', x: 0, y: 0, width: 10, height: 10, active: true, name: 'Pose/FrontContent/Pose01' },
    ],
  })

  const record = await scene.actor('chara_1')

  const base = record.layers.filter((layer) => layer.el.classes.includes('dotabyss-actor-base'))
  assert.deepEqual(base.map((layer) => layer.name), ['Pose/Body'])
})

test('场景:载入时预载表情层,Body 与 BackContent 登台后惰性载入', async () => {
  const { scene, player } = harness()
  player.story.actors.chara_1 = { file: '/body.png', scene: '/scene.json' }
  player.portraitScene = async () => ({
    layers: [
      { file: '/back.png', active: true, name: 'StandZoomPos/Pose/BackContent/BackContent01' },
      { file: '/body.png', active: true, name: 'StandZoomPos/Pose/Body' },
      { file: '/normal.png', active: true, name: 'StandZoomPos/Pose/Body/FaceContent/Normal' },
      { file: '/normal-closed.png', active: true, name: 'StandZoomPos/Pose/Body/FaceContent/Normal/Closed' },
      { file: '/happy.png', active: true, name: 'StandZoomPos/Pose/Body/FaceContent/Happy' },
      { file: '/happy-closed.png', active: true, name: 'StandZoomPos/Pose/Body/FaceContent/Happy/Closed' },
      { file: '/pose1-body.png', active: true, name: 'StandZoomPos/Pose1/Body' },
      { file: '/pose1-normal.png', active: true, name: 'StandZoomPos/Pose1/Body/FaceContent/Normal' },
      { file: '/pose1-happy.png', active: true, name: 'StandZoomPos/Pose1/Body/FaceContent/Happy' },
    ],
  })

  const record = await scene.actor('chara_1')
  const byName = (name) => record.layers.find((layer) => layer.name === name)
  const body = byName('StandZoomPos/Pose/Body')
  const back = byName('StandZoomPos/Pose/BackContent/BackContent01')
  const normal = byName('StandZoomPos/Pose/Body/FaceContent/Normal')
  const normalClosed = byName('StandZoomPos/Pose/Body/FaceContent/Normal/Closed')
  const happy = byName('StandZoomPos/Pose/Body/FaceContent/Happy')
  const happyClosed = byName('StandZoomPos/Pose/Body/FaceContent/Happy/Closed')
  const pose1Body = byName('StandZoomPos/Pose1/Body')
  const pose1Normal = byName('StandZoomPos/Pose1/Body/FaceContent/Normal')
  const pose1Happy = byName('StandZoomPos/Pose1/Body/FaceContent/Happy')

  assert.equal(record.el.hidden, true)
  assert.equal(body.file, '/body.png')
  // 表情层在载入时就预载（隐藏的 img 照样发请求），Body/BackContent 仍惰性。
  for (const layer of [normal, normalClosed, happy, happyClosed, pose1Normal, pose1Happy]) {
    assert.equal(layer.el.src, layer.file)
  }
  for (const layer of [body, back, pose1Body]) {
    assert.equal(layer.el.src, '')
  }

  await run(scene, 'charashow', ['chara_1', '0'])
  assert.equal(body.el.src, '/body.png')
  assert.equal(back.el.src, '/back.png')
  assert.equal(normal.el.src, '/normal.png')
  assert.equal(normalClosed.el.src, '/normal-closed.png')
  assert.equal(happy.el.src, '/happy.png')
  assert.equal(happyClosed.el.src, '/happy-closed.png')
  assert.equal(pose1Body.el.src, '')

  await run(scene, 'charaface', ['chara_1', 'FaceHappy'])
  assert.equal(normal.el.hidden, true)
  assert.equal(happy.el.src, '/happy.png')
  assert.equal(happyClosed.el.src, '/happy-closed.png')

  await run(scene, 'charaface', ['chara_1', 'EyeClosed'])
  assert.equal(happy.el.hidden, true)
  assert.equal(happyClosed.el.hidden, false)
  assert.equal(happyClosed.el.src, '/happy-closed.png')
  assert.equal(normalClosed.el.src, '/normal-closed.png')

  await run(scene, 'charapose', ['chara_1', '2'])
  assert.equal(pose1Body.el.src, '/pose1-body.png')
  assert.equal(pose1Happy.el.src, '/pose1-happy.png')
  assert.equal(pose1Normal.el.src, '/pose1-normal.png')

  const happyWrites = happy.el.srcAssignments.length
  scene.ensureLayerLoaded(happy)
  scene.ensureLayerLoaded(happy)
  assert.equal(happy.el.srcAssignments.length, happyWrites)
})

test('场景:未登台角色只预载表情层,Body 与姿势图层不载入', async () => {
  const { scene, player } = harness()
  player.story.actors.chara_waiting = { file: '/body.png', scene: '/scene.json' }
  player.portraitScene = async () => ({
    layers: [
      { file: '/body.png', active: true, name: 'StandZoomPos/Pose/Body' },
      { file: '/happy.png', active: true, name: 'StandZoomPos/Pose/Body/FaceContent/Happy' },
      { file: '/pose1.png', active: true, name: 'StandZoomPos/Pose1/Body' },
    ],
  })

  const record = await scene.actor('chara_waiting')
  await run(scene, 'charaface', ['chara_waiting', 'FaceHappy'])
  await run(scene, 'charapose', ['chara_waiting', '2'])

  assert.equal(record.el.hidden, true)
  assert.equal(record.layers[0].el.src, '')
  // 表情层是例外：载入时已预载，未登台也一样。
  assert.equal(record.layers[1].el.src, '/happy.png')
  assert.equal(record.layers[2].el.src, '')
})

test('标题覆盖层:标题词典更新或关闭时按原始指令重画', async () => {
  const { scene, player } = harness()
  let enabled = true
  const painted = []
  player.translateStoryTitle = (text) => enabled && text === '原始标题' ? '译文标题' : text
  player.paintNativeText = (_element, text) => painted.push(text)

  await run(scene, 'title', ['原始标题'])
  assert.equal(painted.at(-1), '译文标题')
  enabled = false
  scene.refreshTranslation()
  assert.equal(painted.at(-1), '原始标题')
})

test('场景:其他角色显示入口同步载入当前图层', async () => {
  const { scene, player } = harness()
  const spec = { file: '/body.png', scene: '/scene.json' }
  player.story.actors = {
    chara_objectshow: spec,
    chara_alpha: spec,
    chara_explicit: spec,
  }
  player.portraitScene = async () => ({
    layers: [
      { file: '/body.png', active: true, name: 'StandZoomPos/Pose/Body' },
      { file: '/normal.png', active: true, name: 'StandZoomPos/Pose/Body/FaceContent/Normal' },
    ],
  })
  const currentFace = (record) => record.layers.find((layer) => layer.file === '/normal.png')

  const objectActor = await scene.actor('chara_objectshow')
  await run(scene, 'objectshow', ['chara_objectshow', '0'])
  assert.equal(currentFace(objectActor).el.src, '/normal.png')

  const alphaActor = await scene.actor('chara_alpha')
  await run(scene, 'charashowalpha', ['chara_alpha', '0.5', '0'])
  assert.equal(currentFace(alphaActor).el.src, '/normal.png')

  const explicitActor = await scene.actor('chara_explicit')
  await scene.execute({ op: 'charaload', args: ['chara_explicit'], hidden: false })
  assert.equal(currentFace(explicitActor).el.src, '/normal.png')
})

test('场景:dotcameralensmove 按视口比例换算成纵向位移', async () => {
  const { scene, camera } = harness()

  await run(scene, 'dotcameralensmove', ['-0.25', 'LinearTarget', '0'])

  // -0.25 × 1080 = -270；cameraTransform 的纵向取反把它写成 +270 的位移。
  assert.match(camera.style.transform, /calc\(270 \* var\(--dotabyss-unit\)\)/u)
  assert.doesNotMatch(camera.style.transform, /calc\(-270 \* var\(--dotabyss-unit\)\)/u)
})

test('场景:dotcamerainit 复位相机', async () => {
  const { scene, camera } = harness()

  await run(scene, 'dotcamerazoom', ['2', '0'])
  await run(scene, 'dotcamerainit', ['0', '0', '1'])

  assert.match(camera.style.transform, /scale\(1\)/u)
  assert.doesNotMatch(camera.style.transform, /scale\(2\)/u)
})

test('场景:objectdirect 翻转朝向，objectdelete 移除角色', async () => {
  const { scene } = harness()
  const record = actor(scene)

  await run(scene, 'objectdirect', ['chara_1', 'LEFT'])
  assert.equal(record.facing, -1)
  assert.match(record.el.style.transform, /scale\(-1, 1\)/u)

  await run(scene, 'objectdirect', ['chara_1', 'RIGHT'])
  assert.equal(record.facing, 1)

  await run(scene, 'objectdelete', ['chara_1'])
  assert.equal(scene.actors.has('chara_1'), false)
  assert.equal(record.el.isConnected, false)
})

test('场景:objectshow 与 objecthide 切换像素舞台物件显隐', async () => {
  const { scene } = harness()
  const record = actor(scene)
  record.el.hidden = true

  assert.equal(await run(scene, 'objectshow', ['chara_1', '0']), true)
  assert.equal(record.el.hidden, false)
  assert.equal(record.el.style.opacity, '1')

  assert.equal(await run(scene, 'objecthide', ['chara_1', '0']), true)
  assert.equal(record.el.hidden, true)
  assert.equal(record.el.style.opacity, '0')

  // 槽位不存在也按已处理返回，不落到运行时的未实现计数。
  assert.equal(await run(scene, 'objectshow', ['missing', '0']), true)
})

test('场景:dotcharacolor 按 RGB 最大值近似角色染色', async () => {
  const { scene } = harness()
  const record = actor(scene)

  await run(scene, 'dotcharacolor', ['chara_1', '0', '0', '0', '0'])
  assert.equal(record.body.style.filter, 'brightness(0)')

  await run(scene, 'dotcharacolor', ['chara_1', '0', '255', '255', '255'])
  assert.equal(record.body.style.filter, 'brightness(1)')
})

test('场景:objectemo 与 charaemo 一样挂情绪图', async () => {
  const { scene } = harness()
  const record = actor(scene)

  const handled = await scene.execute({
    op: 'objectemo',
    args: ['chara_1', 'Anger'],
    resource: '/emo.png',
    source: 0,
  })

  assert.equal(handled, true)
  const host = record.body.children.find((child) => child.className === 'dotabyss-emotion')
  assert.ok(host)
  assert.equal(host.children[0].src, '/emo.png')
})

test('场景:dotscale、objectrotate、dotarcmove 与 setval 组合到角色变换', async () => {
  const { scene } = harness()
  const record = actor(scene)

  await run(scene, 'dotscale', ['chara_1', '0', '1.2', '1.3', 'set'])
  assert.match(record.el.style.transform, /scale\(1\.2, 1\.3\)/u)

  await run(scene, 'objectrotate', ['chara_1', '0', '45', 'LinearTarget'])
  assert.match(record.el.style.transform, /rotate\(45deg\)/u)

  // 像素剧情的异步写法归一后是 dotobjectrotate，行为与 objectrotate 相同。
  await run(scene, 'dotobjectrotate', ['chara_1', '0', '90', 'LinearTarget'])
  assert.match(record.el.style.transform, /rotate\(90deg\)/u)

  await run(scene, 'dotarcmove', ['chara_1', '0', 'XY', '-2', '1', '0', 'Linear'])
  assert.match(record.el.style.transform, /translate\(calc\(-192 \* var\(--dotabyss-unit\)\), calc\(-96/u)

  // setval 直接改舞台单位坐标，覆盖上一条位移。
  await run(scene, 'setval', ['chara_1.x', '4'])
  assert.match(record.el.style.transform, /translate\(calc\(384 \* var\(--dotabyss-unit\)\)/u)
})

test('场景:dotbgblur 只模糊背景与副图层，dotbgshow/delete 记录层状态', async () => {
  const { scene, back, player } = harness()

  await run(scene, 'dotbgshow', ['bg_0', '0'])
  await run(scene, 'dotbgshow', ['bg_1', '-1'])
  assert.deepEqual([...scene.dotLayers], ['bg_0', 'bg_1'])

  await run(scene, 'dotbgdelete', ['bg_0'])
  assert.deepEqual([...scene.dotLayers], ['bg_1'])

  await run(scene, 'dotbgblur', ['0.5', '0'])
  assert.equal(back.style.filter, 'blur(8px)')
  assert.equal(scene.imagesRoot.style.filter, 'blur(8px)')
  assert.equal(player.camera.style.filter, undefined)

  await run(scene, 'dotbgblur', ['0', '0'])
  assert.equal(back.style.filter, 'none')
})

test('场景:objectmotion / balloonload / l2dlipsyncmode 显式处理但不改画面', async () => {
  const { scene } = harness()
  const record = actor(scene)
  const before = JSON.stringify(record.el.style)

  assert.equal(await run(scene, 'objectmotion', ['chara_1', 'C_Wait', '0', '1']), true)
  assert.equal(await run(scene, 'balloonload', []), true)
  assert.equal(await run(scene, 'l2dlipsyncmode', ['multi']), true)
  assert.equal(JSON.stringify(record.el.style), before)
})

test('场景:charamove 的 EaseOut/Linear 是相对位移,Set 与 Target 是绝对目标', async () => {
  const { scene } = harness()
  const record = actor(scene)

  // 原始舞台坐标按 1920/3072 换算到设计稿：400 -> 250，相对步进同样换算。
  await run(scene, 'charamove', ['chara_1', 'Set', 'X', '400', '0'])
  assert.equal(record.x, 250)

  await run(scene, 'charamove', ['chara_1', 'EaseOut', 'X', '-20', '0.8'])
  assert.equal(record.x, 237.5)

  await run(scene, 'charamove', ['chara_1', 'Linear', 'Y', '-100', '0.5'])
  assert.equal(record.y, -12.5)

  await run(scene, 'charamove', ['chara_1', 'LinearTarget', 'X', '0', '0.5'])
  assert.equal(record.x, 0)

  await run(scene, 'charamove', ['chara_1', 'EaseOutTarget', 'X', '-300', '0.3'])
  assert.equal(record.x, -187.5)
})

test('场景:jump 按高度与时长做垂直跳跃，不是零位移震屏', async () => {
  const { scene } = harness()
  const record = actor(scene)
  const calls = []
  record.el.animate = (frames, options) => {
    calls.push({ frames, options })
    return { finished: Promise.resolve(), cancel() {} }
  }

  assert.equal(await run(scene, 'jump', ['CHARA', 'chara_1', '30', '0.25', '1', 'off', '0', 'CONT']), true)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].options.duration, 250)
  // 峰值向上偏移约 30px，最后一帧回到原位。
  const peak = Math.max(...calls[0].frames.map((frame) => -Number(frame.translate.split(' ')[1].replace('px', ''))))
  assert.ok(Math.abs(peak - 30) < 1, `peak ${peak}`)
  assert.equal(calls[0].frames.at(-1).translate, '0 0')

  // 负高度向下，次数让整段里出现多个来回。
  await run(scene, 'jump', ['CHARA', 'chara_1', '-20', '0.5', '2', 'off', '0', 'CONT'])
  assert.equal(calls[1].options.duration, 500)
  assert.ok(calls[1].frames.some((frame) => frame.translate.startsWith('0 20')))
})

test('场景:shakeall 的第 5 个参数是时长,不是次数', async () => {
  const { scene, camera } = harness()
  const calls = []
  camera.animate = (frames, options) => {
    calls.push({ frames, options })
    return { finished: Promise.resolve(), cancel() {} }
  }

  assert.equal(await run(scene, 'shakeall', ['40', '40', '0', '20', '0.25', 'off', '0']), true)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].options.duration, 250)
})

test('场景:cameramove 的 Add/Linear 是相对位移,Set 与 Target 是绝对目标', async () => {
  const { scene } = harness()

  await run(scene, 'cameramove', ['Set', 'X', '100', '0'])
  assert.equal(scene.cameraState.x, 100)

  await run(scene, 'cameramove', ['Linear', 'X', '50', '0.5'])
  assert.equal(scene.cameraState.x, 150)

  await run(scene, 'cameramove', ['EaseInTarget', 'X', '-200', '0.5'])
  assert.equal(scene.cameraState.x, -200)

  await run(scene, 'cameramove', ['Set', 'Y', '-300', '0'])
  assert.equal(scene.cameraState.y, -300)
})

test('场景:分层立绘按 1920/3072 换算到设计稿', async () => {
  const { scene, player } = harness()
  player.story.actors.chara_1 = { file: '/body.png', scene: '/scene.json' }
  player.portraitScene = async () => ({
    width: 3072,
    height: 1728,
    layers: [
      { file: '/body.png', x: -1000, y: 200, width: 1600, height: 1800, active: true, name: 'Pose/Body' },
    ],
  })

  const record = await scene.actor('chara_1')
  const [body] = record.layers
  assert.equal(body.x, -625)
  assert.equal(body.y, 125)
  assert.equal(body.width, 1000)
  assert.equal(body.height, 1125)
  assert.equal(body.el.style.width, 'calc(1000 * var(--dotabyss-unit))')
  assert.equal(body.el.style.left, 'calc(-625 * var(--dotabyss-unit))')
})

test('场景:charaMask 按窗口裁图层而不是 0 尺寸的 body', async () => {
  const { scene } = harness()
  const record = actor(scene)
  const layerEl = new FakeElement('img')
  record.layers.push({
    el: layerEl, x: -300, y: -400, width: 600, height: 800, name: 'Pose/Body', file: '/body.png',
  })

  await run(scene, 'charamask', ['chara_1', '450', '0'])
  // 左右两量是锚点两侧的可见范围(乘 0.625 后左限 281.25),0 表示该侧不限:
  // 图层 [-300, 300] 只有左侧超出 18.75,右侧整段保留。
  assert.match(layerEl.style.clipPath, /inset\(0 calc\(0 \* var\(--dotabyss-unit\)\) 0 calc\(18\.75 \* var\(--dotabyss-unit\)\)\)/u)
  assert.equal(record.body.style.clipPath, undefined)

  await run(scene, 'charamask', ['chara_1', '0', '450'])
  assert.match(layerEl.style.clipPath, /inset\(0 calc\(18\.75 \* var\(--dotabyss-unit\)\) 0 calc\(0 \* var\(--dotabyss-unit\)\)\)/u)

  await run(scene, 'charamask', ['chara_1', '1536', '1536'])
  assert.equal(layerEl.style.clipPath, '')

  // 0,0 是全开重置,不能当成窗口宽 0 全关。
  await run(scene, 'charamask', ['chara_1', '450', '1536'])
  assert.notEqual(layerEl.style.clipPath, '')
  await run(scene, 'charamask', ['chara_1', '0', '0'])
  assert.equal(layerEl.style.clipPath, '')

  // 离场后重新登台时遮罩复位:隐藏清除旧窗口,重登为全开重叠站位。
  await run(scene, 'charamask', ['chara_1', '450', '0'])
  assert.notEqual(layerEl.style.clipPath, '')
  await run(scene, 'charahide', ['chara_1', '0'])
  assert.equal(layerEl.style.clipPath, '')
})

test('场景:charaload 挂载 Spine,reset 与 objectdelete 都销毁 viewer', async () => {
  const { scene, player } = harness()
  player.story.actors.chara_spine = {
    id: '300101000',
    name: 'Spine 角色',
    spine: {
      skel: 'assets/actor.skel',
      atlas: 'assets/actor.atlas',
      images: ['assets/SpineSD.png'],
    },
  }
  const mounts = []
  const destroyed = []
  player.mountSpine = (options) => {
    mounts.push(options)
    return {
      booted: Promise.resolve(),
      play: () => true,
      destroy: () => destroyed.push(options.container),
    }
  }

  await run(scene, 'charaload', ['chara_spine'])
  const mountedActor = scene.actors.get('chara_spine')
  assert.ok(mountedActor.viewer)
  assert.equal(mounts.length, 1)
  assert.equal(mounts[0].skelUrl, 'assets/actor.skel')
  assert.equal(mounts[0].atlasUrl, 'assets/actor.atlas')
  assert.deepEqual(mounts[0].imageUrls, ['assets/SpineSD.png'])
  assert.deepEqual(mounts[0].prefer, ['C_Wait', 'wait', 'idle', 'stand', 'N_talk'])
  assert.equal(mounts[0].fit, 'contain')
  assert.equal(mounts[0].paused, false)
  assert.equal(mountedActor.body.children[0].className, 'dotabyss-actor-spine')
  assert.equal(mountedActor.body.children[0].style.width, 'calc(839.97 * var(--dotabyss-unit))')
  assert.equal(mountedActor.body.children[0].style.height, 'calc(900 * var(--dotabyss-unit))')
  assert.equal(mountedActor.body.children[0].style.left, 'calc(-419.985 * var(--dotabyss-unit))')

  scene.reset()
  assert.equal(destroyed.length, 1)
  assert.equal(mountedActor.viewer, null)

  await run(scene, 'charaload', ['chara_spine'])
  const deletedActor = scene.actors.get('chara_spine')
  await run(scene, 'objectdelete', ['chara_spine'])
  assert.equal(destroyed.length, 2)
  assert.equal(deletedActor.viewer, null)
})

test('场景:Spine runtime 不可用时不抛错且不尝试挂载', async () => {
  const { scene, player } = harness()
  player.story.actors.chara_spine = {
    id: '300101000',
    name: 'Spine 角色',
    spine: { skel: 'a.skel', atlas: 'a.atlas', images: ['a.png'] },
  }
  player.spineReady = () => false
  let mounts = 0
  player.mountSpine = () => { mounts += 1 }

  await assert.doesNotReject(run(scene, 'charaload', ['chara_spine']))
  assert.equal(mounts, 0)
  assert.equal(scene.actors.get('chara_spine').viewer, null)
})

test('场景:Spine 挂载异常回退到图片,初始化期间删除会销毁迟到 viewer', async () => {
  const { scene, player } = harness()
  player.story.actors.chara_fallback = {
    id: '300101000',
    name: '静态回退角色',
    file: 'assets/fallback.png',
    spine: { skel: 'a.skel', atlas: 'a.atlas', images: ['a.png'] },
  }
  player.mountSpine = () => { throw new Error('挂载失败') }

  await assert.doesNotReject(run(scene, 'charaload', ['chara_fallback']))
  const fallbackActor = scene.actors.get('chara_fallback')
  assert.equal(fallbackActor.viewer, null)
  assert.equal(fallbackActor.layers.length, 1)
  assert.equal(fallbackActor.layers[0].el.src, '')
  await run(scene, 'charashow', ['chara_fallback', '0'])
  assert.equal(fallbackActor.layers[0].el.src, 'assets/fallback.png')

  player.story.actors.chara_async_fallback = {
    id: '300101002',
    name: '异步失败角色',
    file: 'assets/async-fallback.png',
    spine: { skel: 'c.skel', atlas: 'c.atlas', images: ['c.png'] },
  }
  player.mountSpine = () => ({
    booted: Promise.reject(new Error('骨架读取失败')),
    destroy() {},
  })
  await run(scene, 'charaload', ['chara_async_fallback'])
  await new Promise((resolve) => setImmediate(resolve))
  const asyncFallback = scene.actors.get('chara_async_fallback')
  assert.equal(asyncFallback.viewer, null)
  assert.equal(asyncFallback.layers[0].el.src, '')
  await run(scene, 'charashow', ['chara_async_fallback', '0'])
  assert.equal(asyncFallback.layers[0].el.src, 'assets/async-fallback.png')

  let resolveBoot
  let destroyed = 0
  player.story.actors.chara_late = {
    id: '300101001',
    name: '迟到角色',
    spine: { skel: 'b.skel', atlas: 'b.atlas', images: ['b.png'] },
  }
  player.mountSpine = () => ({
    booted: new Promise((resolve) => { resolveBoot = resolve }),
    destroy: () => { destroyed += 1 },
  })
  await run(scene, 'charaload', ['chara_late'])
  await run(scene, 'objectdelete', ['chara_late'])
  resolveBoot()
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(destroyed, 1)
  assert.equal(scene.actors.has('chara_late'), false)
})

test('场景:Spine 动作命令按 N_ 前缀决定是否循环', async () => {
  const { scene, player } = harness()
  player.story.actors.chara_spine = {
    id: '300101000',
    name: 'Spine 角色',
    spine: { skel: 'a.skel', atlas: 'a.atlas', images: ['a.png'] },
  }
  const played = []
  let resolveBoot
  player.mountSpine = () => ({
    booted: new Promise((resolve) => { resolveBoot = resolve }),
    play: (...args) => played.push(args),
    destroy() {},
  })

  await run(scene, 'charaload', ['chara_spine'])
  resolveBoot()
  await Promise.resolve()
  await Promise.resolve()
  await run(scene, 'objectmotion', ['chara_spine', 'C_Wait'])
  await run(scene, 'objectskilltrigger', ['chara_spine', 'N_Yes'])
  await run(scene, 'dotobjectskilltrigger', ['chara_spine', 'Skill01'])
  assert.deepEqual(played, [['C_Wait', true], ['N_Yes', false], ['Skill01', true]])
})

test('场景:dotprefabshow / dotprefabdelete 对不存在的槽位不报错', async () => {
  const { scene } = harness()

  assert.equal(await run(scene, 'dotprefabshow', ['missing', 'CONT', '0']), true)
  assert.equal(await run(scene, 'dotprefabdelete', ['missing']), true)
  assert.equal(await run(scene, 'dotprefabmovethrow', ['missing', '0.5', 'chara_1']), true)
})
