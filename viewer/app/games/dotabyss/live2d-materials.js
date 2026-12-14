/**
 * DOTABYSS 动态 CG 的材质渲染。
 *
 * Cubism 自带的混合只认识 MOC 里的混合标志，而游戏在材质表里另外指定了 Unity
 * 材质：普通层是 ``Live2DUnlit``，遮罩层是 ``Live2DMosaicV2``（取样屏幕做像素化）。
 * 这一层接管 ``pixi-live2d-display`` 内部渲染器的 ``drawMesh``/``doDrawModel``，
 * 按导出的 ``materials.json`` 逐层用同一套 GLSL 画，才能让马赛克与发光层和原版
 * 一致；只靠默认混合会把遮罩画成实色块，或者干脆把遮罩关掉。
 *
 * 着色器与后处理参数照游戏内置的着色器实现翻译，参数全部来自模型自己的材质表，
 * 不使用全局模糊预设。有后处理时贴图解码到线性空间，泛光在线性空间里算完再统一
 * 编码回 sRGB；没有后处理时保持 sRGB，避免整块画面变暗。
 *
 * 复杂度：每帧对每个绘制对象调用一次 ``draw``，时间 O(绘制对象数)，空间
 * O(顶点/索引缓冲 + 一张场景快照纹理)。
 */

/** 顶点着色器：只做 MVP 变换，并把裁剪坐标传给片元着色器做遮罩。 */
export const VERTEX_SHADER = `
attribute vec2 aPosition;
attribute vec2 aUv;
uniform mat4 uMatrix;
uniform mat4 uClipMatrix;
varying vec2 vUv;
varying vec4 vClip;
void main(){
  vec4 position=vec4(aPosition,0.0,1.0);
  gl_Position=uMatrix*position;
  vClip=uClipMatrix*position;
  vUv=vec2(aUv.x,1.0-aUv.y);
}`

/** 片元着色器：Unity 的 Unlit / MosaicV2 两种材质，外加裁剪与遮罩通道。 */
export const FRAGMENT_SHADER = `
precision highp float;
varying vec2 vUv;
varying vec4 vClip;
uniform sampler2D uTexture;
uniform sampler2D uMask;
uniform sampler2D uScene;
uniform vec4 uTint;
uniform vec4 uModelColor;
uniform vec3 uMultiply;
uniform vec3 uScreen;
uniform vec3 uEmission;
uniform vec4 uMaskChannel;
uniform vec4 uMaskBounds;
uniform vec4 uViewport;
uniform vec2 uOffset;
uniform float uSize;
uniform bool uMasked;
uniform bool uInverted;
uniform bool uMosaic;
uniform bool uMaskPass;
uniform bool uLinear;
vec3 decodeSrgb(vec3 c){return mix(c/12.92,pow((c+.055)/1.055,vec3(2.4)),step(vec3(.04045),c));}
void main(){
  vec4 tex=texture2D(uTexture,vUv);
  if(uMaskPass){
    vec2 position=vClip.xy/vClip.w;
    vec2 inside=step(uMaskBounds.xy,position)*step(position,uMaskBounds.zw);
    gl_FragColor=uMaskChannel*tex.a*inside.x*inside.y;
    return;
  }
  // Pixi 上传的是预乘 alpha 的 PNG，Unity 着色器从直通 RGB 起步。
  tex.rgb=tex.a>0.00001?tex.rgb/tex.a:vec3(0.0);
  if(uLinear)tex.rgb=decodeSrgb(tex.rgb);
  float mask=1.0;
  if(uMasked){
    mask=dot(vec4(1.0)-texture2D(uMask,vClip.xy/vClip.w),uMaskChannel);
    if(uInverted)mask=1.0-mask;
  }
  vec4 result;
  if(uMosaic){
    vec3 rgb=tex.rgb*uMultiply;
    rgb=(rgb+uScreen-rgb*uScreen)*uTint.rgb;
    float alpha=tex.a*uTint.a;
    vec4 coverage=vec4(rgb*alpha,alpha)*mask*uModelColor.a;
    // 红色图集网格只标记覆盖范围，不参与上色。
    if(coverage.r>0.0)coverage=coverage.aaaa;
    vec2 uv=(gl_FragCoord.xy-uViewport.xy)/uViewport.zw;
    uv=floor(uv*1000.0/uSize)*uSize/1000.0+uOffset;
    result=coverage*texture2D(uScene,uv);
  }else{
    vec4 tinted=tex*uTint;
    vec3 rgb=tinted.rgb*uMultiply;
    rgb=(rgb+uScreen-rgb*uScreen)*uTint.rgb;
    float alpha=(2.0*tinted.a-tinted.a*tinted.a)*uTint.a;
    vec4 color=vec4(rgb*alpha,alpha)*mask*uModelColor.a;
    // 原版材质对柔和特效再乘一次 alpha。
    result=vec4((color.rgb+uEmission)*color.a,color.a*color.a);
  }
  result.rgb*=uModelColor.rgb;
  gl_FragColor=result;
}`

/** 4×4 单位矩阵；没有裁剪缓冲时传给 ``uClipMatrix``。 */
const IDENTITY = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1])
/** 材质混合因子名到 WebGL 常量的序号；与 Unity 的 BlendMode 枚举一致。 */
const BLEND_MODES = [
  'ZERO', 'ONE', 'DST_COLOR', 'SRC_COLOR', 'ONE_MINUS_DST_COLOR', 'SRC_ALPHA',
  'ONE_MINUS_SRC_COLOR', 'DST_ALPHA', 'ONE_MINUS_DST_ALPHA', 'SRC_ALPHA_SATURATE',
  'ONE_MINUS_SRC_ALPHA',
]
/** 马赛克块的下限；0 会让着色器里的除法失去意义。 */
const MIN_MOSAIC_SIZE = 0.01

/**
 * 按缩放系数取实际的马赛克块大小。
 *
 * 着色器按 ``1000 / size`` 取每轴的块数，所以系数越小块数越多、画面越细。
 * 参数缺失或非法时回落到材质原值（缺省 10）与不缩放。
 *
 * @param {unknown} size - 材质表里的原始块大小。
 * @param {unknown} [scale=1] - 缩放系数，1 为原样，0.5 为弱码。
 * @returns {number} 传给 ``uSize`` 的正数。
 */
export function scaledMosaicSize(size, scale = 1) {
  const base = Number(size)
  const factor = Number(scale)
  const safeBase = Number.isFinite(base) && base > 0 ? base : 10
  const safeFactor = Number.isFinite(factor) && factor > 0 ? factor : 1
  return Math.max(MIN_MOSAIC_SIZE, safeBase * safeFactor)
}
/** 参与绑定的 uniform 名；顺序与着色器声明一致。 */
const UNIFORMS = [
  'uMatrix', 'uClipMatrix', 'uTexture', 'uMask', 'uScene', 'uTint', 'uModelColor',
  'uMultiply', 'uScreen', 'uEmission', 'uMaskChannel', 'uMaskBounds', 'uViewport',
  'uOffset', 'uSize', 'uMasked', 'uInverted', 'uMosaic', 'uMaskPass', 'uLinear',
]

/** @param {{R: number, G: number, B: number, A: number}} value - Unity 颜色。 @returns {number[]} RGBA。 */
const rgba = (value) => [value.R, value.G, value.B, value.A]


/**
 * 按材质队列重排绘制顺序。
 *
 * @param {number[]} orders - Cubism 给出的绘制顺序。
 * @param {object[]} profiles - 每个绘制对象的材质配置（含 ``queue``）。
 * @returns {Int32Array} 每个绘制对象的新档位。
 */
export function orderedDrawables(orders, profiles) {
  const sorted = Array.from(orders, (_, index) => index)
    .sort((left, right) => (profiles[left].queue - profiles[right].queue) || (orders[left] - orders[right]))
  const ranks = new Int32Array(orders.length)
  sorted.forEach((index, rank) => { ranks[index] = rank })
  return ranks
}

/**
 * 校验材质表并把每个绘制对象展开成渲染配置。
 *
 * @param {object} data - ``materials.json`` 文档。
 * @param {number} count - 绘制对象数量。
 * @param {(index: number) => unknown} drawableId - 取绘制对象 id。
 * @returns {object[]} 每个绘制对象的配置。
 * @throws {Error} 材质缺项或参数越界时抛出，提示重新整理动态 CG。
 */
export function buildProfiles(data, count, drawableId) {
  if (data?.version !== 1 || !data.materials || !data.drawables) {
    throw new Error('DOTABYSS 材质数据无效，请重新整理动态 CG。')
  }
  // 导出器按预制体层级路径登记绘制对象，Cubism 侧只认末段名字（`ArtMesh10`），
  // 与 `shadedDrawables` 用的是同一套对应规则。
  const table = new Map()
  for (const [path, entry] of Object.entries(data.drawables)) {
    table.set(String(path).split('/').pop(), entry)
  }
  const profiles = []
  for (let index = 0; index < count; index += 1) {
    const entry = table.get(String(drawableId(index)))
    // 老格式的值就是材质键；新格式是 `{material, ...}`，两种都认。
    const key = typeof entry === 'string' ? entry : entry?.material
    const material = key ? data.materials[key] : null
    const blend = material?.blend
    const shader = material?.shader
    if (
      !material || !['unlit', 'mosaic', 'effect'].includes(shader)
      || !Number.isFinite(material.queue)
      || !Array.isArray(blend) || blend.length !== 4
      || blend.some((value) => !Number.isInteger(value) || value < 0 || value >= BLEND_MODES.length)
    ) {
      throw new Error('DOTABYSS 图层材质不完整。')
    }
    const source = material.mosaic ?? material
    const mosaic = { size: source.size, offset: source.offset }
    if (shader === 'mosaic' && (!(mosaic.size > 0)
      || !Array.isArray(mosaic.offset) || mosaic.offset.length !== 2
      || mosaic.offset.some((value) => !Number.isFinite(value)))) {
      throw new Error('DOTABYSS 马赛克参数不完整。')
    }
    profiles.push({
      queue: material.queue,
      blend,
      cull: material.cull,
      emission: material.emission,
      mosaic: shader === 'mosaic' ? mosaic : null,
      // 每层原始颜色：半透明的发光层丢掉这个 alpha 会按全强度叠加，画面泛白。
      color: optionalColor(entry?.color, 4),
      multiply: optionalColor(entry?.multiply, 3),
      screen: optionalColor(entry?.screen, 3),
    })
  }
  return profiles
}

/**
 * 读一个可选的颜色数组；形状不对就当导出器没给，回落到 Cubism 每帧的值。
 *
 * @param {unknown} value - 材质表里的颜色数组。
 * @param {number} length - 期望的分量数（RGBA 为 4，RGB 为 3）。
 * @returns {number[]|null} 合法时返回副本，否则 null。
 */
function optionalColor(value, length) {
  if (!Array.isArray(value) || value.length !== length) return null
  if (!value.every((item) => Number.isFinite(item))) return null
  return value.slice()
}

/**
 * DOTABYSS 材质渲染器：接管 Cubism 内部渲染器，按材质表逐层作画。
 */
export class DotabyssMaterialRenderer {
  /**
   * @param {object} internal - ``Live2DModel.internalModel``。
   * @param {object} data - ``materials.json`` 文档。
   * @param {{linear?: boolean, mosaicScale?: number}} [options] - ``linear`` 为真时把贴图解码到线性空间，
   *   交给后处理在线性空间泛光、最后统一编码回 sRGB；没有后处理时必须保持 sRGB，
   *   否则画面会整体变暗。``mosaicScale`` 缩放马赛克块大小，1 为原样，0.5 为弱码。
   * @throws {Error} 材质表缺项或 WebGL 上下文不可用时抛出。
   */
  constructor(internal, data, { linear = false, mosaicScale = 1 } = {}) {
    if (!internal?.renderer || !internal?.coreModel) throw new Error('DOTABYSS 渲染器上下文不完整。')
    this.internal = internal
    this.renderer = internal.renderer
    this.core = internal.coreModel
    this.linear = Boolean(linear)
    this.mosaicScale = mosaicScale
    this.hdr = false
    this.meshes = new WeakMap()
    this.profiles = buildProfiles(data, this.core.getDrawableCount(), (index) => this.core.getDrawableId(index))
    this.gl = null
    this.program = null
    this.uniforms = null
    this.buffers = null
    this.blends = null
    this.viewport = null
    this.scene = null
    this.sceneWidth = 0
    this.sceneHeight = 0
    this.captured = false
    this.original = null
    this.install()
  }

  /**
   * 更新马赛克缩放；下一帧绘制立即生效，不重建渲染器。
   * @param {number} scale - 缩放系数，1 为原样，0.5 为弱码。
   * @returns {void}
   */
  setMosaicScale(scale) {
    this.mosaicScale = scale
  }

  /** @returns {void} 把钩子挂到 Cubism 内部渲染器上。 */
  install() {
    const { renderer, core, internal } = this
    // Unity 的马赛克遮罩图集是 2048 见方、按 256 切块；Web 默认 256 会把所有
    // 眼/口遮罩挤进同一块。
    renderer.setClippingMaskBufferSize?.(1024)
    this.original = {
      drawMesh: renderer.drawMesh,
      doDrawModel: renderer.doDrawModel,
      orders: core.getDrawableRenderOrders,
      context: internal.updateWebGLContext,
    }
    if (this.original.context) {
      internal.updateWebGLContext = (...args) => {
        this.release()
        return this.original.context.apply(internal, args)
      }
    }
    core.getDrawableRenderOrders = () => orderedDrawables(
      this.original.orders.call(core),
      this.profiles,
    )
    renderer.doDrawModel = () => {
      this.captured = false
      if (!renderer.gl) return this.original.doDrawModel.call(renderer)
      this.prepare(renderer.gl)
      const gl = this.gl
      const active = gl.getParameter(gl.ACTIVE_TEXTURE)
      gl.activeTexture(gl.TEXTURE2)
      const texture = gl.getParameter(gl.TEXTURE_BINDING_2D)
      gl.activeTexture(active)
      try {
        return this.original.doDrawModel.call(renderer)
      } finally {
        gl.activeTexture(gl.TEXTURE2)
        gl.bindTexture(gl.TEXTURE_2D, texture)
        gl.activeTexture(active)
      }
    }
    renderer.drawMesh = (...args) => {
      const profile = this.meshes.get(args[3])
      if (!profile) throw new Error('DOTABYSS 图层材质绑定丢失。')
      const mask = renderer.getClippingContextBufferForMask()
      try {
        this.draw(profile, args, mask)
      } finally {
        renderer.setClippingContextBufferForDraw(null)
        renderer.setClippingContextBufferForMask(null)
      }
    }
    for (const index of this.profiles.keys()) {
      this.meshes.set(this.core.getDrawableVertexIndices(index), this.profiles[index])
    }
  }

  /**
   * 编译着色器并准备缓冲；GL 上下文变化时重建。
   *
   * @param {WebGLRenderingContext} gl - 当前上下文。
   * @returns {void}
   */
  prepare(gl) {
    if (this.gl === gl && this.program) return
    this.release()
    this.gl = gl
    // 有后处理时场景是线性半浮点目标，马赛克层抓屏的纹理格式必须与之一致，
    // 否则 ``copyTexSubImage2D`` 每帧报错、马赛克拿到旧画面。
    this.hdr = this.linear && Boolean(
      gl.RGBA16F && gl.HALF_FLOAT
      && (gl.getExtension('EXT_color_buffer_float') || gl.getExtension('EXT_color_buffer_half_float')),
    )
    const compile = (type, source) => {
      const shader = gl.createShader(type)
      gl.shaderSource(shader, source)
      gl.compileShader(shader)
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
        const message = gl.getShaderInfoLog(shader)
        gl.deleteShader(shader)
        throw new Error('DOTABYSS 材质编译失败：' + message)
      }
      return shader
    }
    const shaders = []
    let program = null
    try {
      shaders.push(compile(gl.VERTEX_SHADER, VERTEX_SHADER))
      shaders.push(compile(gl.FRAGMENT_SHADER, FRAGMENT_SHADER))
      program = gl.createProgram()
      shaders.forEach((shader) => gl.attachShader(program, shader))
      gl.bindAttribLocation(program, 0, 'aPosition')
      gl.bindAttribLocation(program, 1, 'aUv')
      gl.linkProgram(program)
      if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
        throw new Error('DOTABYSS 材质链接失败：' + gl.getProgramInfoLog(program))
      }
      this.program = program
    } catch (error) {
      if (program) gl.deleteProgram(program)
      throw error
    } finally {
      shaders.forEach((shader) => gl.deleteShader(shader))
    }
    this.uniforms = Object.fromEntries(
      UNIFORMS.map((name) => [name, gl.getUniformLocation(this.program, name)]),
    )
    this.buffers = {
      vertex: gl.createBuffer(),
      uv: gl.createBuffer(),
      index: gl.createBuffer(),
    }
    this.blends = BLEND_MODES.map((name) => gl[name])
  }

  /** @returns {void} 在第一批马赛克层之前截一张场景快照。 */
  capture() {
    if (this.captured) return
    const gl = this.gl
    this.viewport = Array.from(gl.getParameter(gl.VIEWPORT))
    const [x, y, width, height] = this.viewport
    gl.activeTexture(gl.TEXTURE2)
    if (!this.scene) {
      this.scene = gl.createTexture()
      gl.bindTexture(gl.TEXTURE_2D, this.scene)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    }
    gl.bindTexture(gl.TEXTURE_2D, this.scene)
    if (this.sceneWidth !== width || this.sceneHeight !== height) {
      const hdr = this.hdr
      gl.texImage2D(
        gl.TEXTURE_2D, 0, hdr ? gl.RGBA16F : gl.RGBA, width, height, 0,
        gl.RGBA, hdr ? gl.HALF_FLOAT : gl.UNSIGNED_BYTE, null,
      )
      this.sceneWidth = width
      this.sceneHeight = height
    }
    // 另开一张纹理快照，避免从当前渲染目标自身采样。
    gl.copyTexSubImage2D(gl.TEXTURE_2D, 0, 0, 0, x, y, width, height)
    this.captured = true
  }

  /**
   * 画一个绘制对象。
   *
   * @param {object} profile - 材质配置。
   * @param {any[]} args - Cubism 传入的 ``drawMesh`` 参数。
   * @param {object|null} mask - 裁剪遮罩上下文；画遮罩时为非空。
   * @returns {void}
   */
  draw(profile, args, mask = null) {
    const [textureNo, indexCount, , indices, vertices, uvs, multiply, screen, opacity, , inverted] = args
    // 0 档是去码：直接不画马赛克层，底层场景原样保留。
    if (!mask && profile.mosaic && this.mosaicScale === 0) return
    const gl = this.renderer.gl
    this.prepare(gl)
    if (!mask && profile.mosaic) this.capture()
    const u = this.uniforms
    const renderer = this.renderer
    const clip = renderer.getClippingContextBufferForDraw()
    gl.useProgram(this.program)
    for (const [name, location, data] of [['vertex', 0, vertices], ['uv', 1, uvs]]) {
      gl.bindBuffer(gl.ARRAY_BUFFER, this.buffers[name])
      gl.bufferData(gl.ARRAY_BUFFER, data, gl.DYNAMIC_DRAW)
      gl.enableVertexAttribArray(location)
      gl.vertexAttribPointer(location, 2, gl.FLOAT, false, 0, 0)
    }
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.buffers.index)
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.DYNAMIC_DRAW)
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, renderer._textures[textureNo])
    gl.uniform1i(u.uTexture, 0)
    gl.activeTexture(gl.TEXTURE1)
    if (clip && !mask) {
      const manager = clip.getClippingManager()
      gl.bindTexture(gl.TEXTURE_2D, manager.getColorBuffer()[clip._bufferIndex])
      gl.uniformMatrix4fv(u.uClipMatrix, false, clip._matrixForDraw.getArray())
      gl.uniform4fv(u.uMaskChannel, rgba(manager.getChannelFlagAsColor(clip._layoutChannelNo)))
    } else {
      gl.bindTexture(gl.TEXTURE_2D, renderer._textures[textureNo])
      gl.uniformMatrix4fv(u.uClipMatrix, false, IDENTITY)
      gl.uniform4fv(u.uMaskChannel, [0, 0, 0, 0])
    }
    gl.uniform1i(u.uMask, 1)
    gl.activeTexture(gl.TEXTURE2)
    gl.bindTexture(gl.TEXTURE_2D, this.scene || renderer._textures[textureNo])
    gl.uniform1i(u.uScene, 2)
    gl.uniformMatrix4fv(u.uMatrix, false, (mask ? mask._matrixForMask : renderer.getMvpMatrix()).getArray())
    if (mask) {
      const rect = mask._layoutBounds
      gl.uniformMatrix4fv(u.uClipMatrix, false, mask._matrixForMask.getArray())
      gl.uniform4fv(u.uMaskChannel, rgba(mask.getClippingManager().getChannelFlagAsColor(mask._layoutChannelNo)))
      gl.uniform4fv(u.uMaskBounds, [rect.x * 2 - 1, rect.y * 2 - 1, (rect.x + rect.width) * 2 - 1, (rect.y + rect.height) * 2 - 1])
    } else {
      gl.uniform4fv(u.uMaskBounds, [-1, -1, 1, 1])
    }
    gl.uniform4fv(u.uTint, profile.color
      ? [profile.color[0], profile.color[1], profile.color[2], profile.color[3] * opacity]
      : [1, 1, 1, opacity])
    gl.uniform4fv(u.uModelColor, rgba(renderer.getModelColor()))
    gl.uniform3fv(u.uMultiply, profile.multiply ?? rgba(multiply).slice(0, 3))
    gl.uniform3fv(u.uScreen, profile.screen ?? rgba(screen).slice(0, 3))
    gl.uniform3fv(u.uEmission, profile.emission || [0, 0, 0])
    gl.uniform1i(u.uLinear, this.linear ? 1 : 0)
    gl.uniform1i(u.uMaskPass, mask ? 1 : 0)
    gl.uniform1i(u.uMasked, clip && !mask ? 1 : 0)
    gl.uniform1i(u.uInverted, inverted ? 1 : 0)
    gl.uniform1i(u.uMosaic, profile.mosaic && !mask ? 1 : 0)
    gl.uniform4fv(u.uViewport, this.viewport || [0, 0, 1, 1])
    gl.uniform2fv(u.uOffset, profile.mosaic?.offset || [0, 0])
    gl.uniform1f(u.uSize, scaledMosaicSize(profile.mosaic?.size || 10, this.mosaicScale))
    const previousCull = profile.cull ? gl.getParameter(gl.CULL_FACE_MODE) : null
    if (profile.cull) {
      gl.enable(gl.CULL_FACE)
      renderer._updateFrontFaceByMatrix(renderer.getMvpMatrix())
      gl.cullFace(profile.cull === 1 ? gl.FRONT : gl.BACK)
    } else {
      gl.disable(gl.CULL_FACE)
    }
    const equations = mask
      ? [gl.getParameter(gl.BLEND_EQUATION_RGB), gl.getParameter(gl.BLEND_EQUATION_ALPHA)]
      : null
    try {
      if (mask) {
        // 保持 SDK 的白色清屏与反向纹理约定：逐次减去 alpha 正好等于 Unity
        // 的加性遮罩结果 1 - clamp(sum(alpha))。
        gl.blendEquation(gl.FUNC_REVERSE_SUBTRACT)
        gl.blendFuncSeparate(gl.ONE, gl.ONE, gl.ONE, gl.ONE)
      } else {
        gl.blendFuncSeparate(...profile.blend.map((value) => this.blends[value]))
      }
      gl.drawElements(gl.TRIANGLES, indexCount, gl.UNSIGNED_SHORT, 0)
    } finally {
      if (equations) gl.blendEquationSeparate(...equations)
      if (previousCull !== null) gl.cullFace(previousCull)
      gl.useProgram(null)
    }
  }

  /**
   * 切换线性合成开关。
   *
   * 后处理运行中失败时退回 sRGB：同时丢掉按半浮点建好的场景快照，下一帧按
   * 新的格式重建，避免抓屏纹理与帧缓冲格式不一致。
   *
   * @param {boolean} linear - 是否解码到线性。
   * @returns {void}
   */
  setLinear(linear) {
    if (this.linear === Boolean(linear)) return
    this.linear = Boolean(linear)
    this.hdr = false
    const gl = this.gl
    if (gl && this.scene) gl.deleteTexture(this.scene)
    this.scene = null
    this.sceneWidth = 0
    this.sceneHeight = 0
  }

  /** @returns {void} 释放着色器、缓冲与场景快照。 */
  release() {
    const gl = this.gl
    if (gl) {
      if (this.program) gl.deleteProgram(this.program)
      if (this.scene) gl.deleteTexture(this.scene)
      for (const buffer of Object.values(this.buffers || {})) gl.deleteBuffer(buffer)
    }
    this.gl = null
    this.program = null
    this.scene = null
    this.buffers = null
    this.sceneWidth = 0
    this.sceneHeight = 0
    this.captured = false
    this.hdr = false
  }

  /** @returns {void} 卸下钩子并释放资源。 */
  destroy() {
    if (this.original) {
      this.renderer.drawMesh = this.original.drawMesh
      this.renderer.doDrawModel = this.original.doDrawModel
      this.core.getDrawableRenderOrders = this.original.orders
      if (this.original.context) this.internal.updateWebGLContext = this.original.context
    }
    this.release()
    this.original = null
  }
}
