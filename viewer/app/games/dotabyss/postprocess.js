/**
 * DOTABYSS 动态 CG 的相机后处理：URP 泛光（Bloom）与色差。
 *
 * 参数来自模型的 ``materials.json``：原版把 Bloom 与 ChromaticAberration 挂在
 * 模型的 Volume 上，由 R18 相机叠加；导出器已经按体积权重算好最终值。播放层
 * 在这里按参考实现的多级降采样高斯重放：高亮提取 → 横纵模糊 → 逐级上采样合成
 * → 色差与线性转回。
 *
 * 场景在线性空间里合成：材质层先把贴图解码成线性（``uLinear``），场景目标留
 * 半浮点以保住超过 1.0 的高光，泛光阈值因此和原版一致，最后一遍才编码回 sRGB。
 * 不能再在这里二次解码，否则整块画面会压暗、色相偏红。
 *
 * @module viewer/app/games/dotabyss/postprocess
 */

/** sRGB 编码值转线性；与 URP 的设定换算一致。 */
export function srgbToLinear(value) {
  return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
}

/**
 * 校验并换算一份后处理设置。
 *
 * `bloom` 与 `chroma` 是显式开关：流畅模式把两者都关掉时，强度置 0，
 * {@link postProcessActive} 随之为 false，调用方不挂后处理通道。
 *
 * @param {object} data - ``materials.json`` 的 ``postProcessing`` 字段。
 * @param {{bloom?: boolean, chroma?: boolean}} [options] - 显式关闭泛光或色差。
 * @returns {{threshold: number, intensity: number, scatter: number, clamp: number,
 *   tint: number[], chroma: number, downscale: number, iterations: number, skip: number}}
 *   可直接交给 {@link DotabyssPostProcess} 的参数。
 * @throws {Error} 版本不符或参数不是非负有限数。
 */
export function postProcessSettings(data, { bloom = true, chroma = true } = {}) {
  if (data?.version !== 1 || data.colorSpace !== 'linear') {
    throw new Error('DOTABYSS 后处理数据无效。')
  }
  const source = data.bloom || {}
  const tint = (source.tint || [1, 1, 1]).map((value) => srgbToLinear(Number(value)))
  const luma = tint[0] * 0.2126 + tint[1] * 0.7152 + tint[2] * 0.0722
  const settings = {
    threshold: srgbToLinear(Number(source.threshold ?? 1)),
    intensity: bloom ? Number(source.intensity ?? 0) : 0,
    // URP 的 scatter 是「保留多少原图」，这里换成混合系数。
    scatter: 0.05 + 0.9 * Number(source.scatter ?? 0.7),
    clamp: Number(source.clamp ?? 65472),
    tint: luma > 0 ? tint.map((value) => value / luma) : [1, 1, 1],
    chroma: chroma ? Number(data.chromaticAberration ?? 0) * 0.05 : 0,
    downscale: Number(source.downscale) === 1 ? 4 : 2,
    iterations: Math.max(1, Math.min(6, Number(source.maxIterations ?? 6))),
    skip: Math.max(0, Number(source.skipIterations ?? 1)),
  }
  const numeric = [
    settings.threshold, settings.intensity, settings.scatter, settings.clamp,
    settings.chroma, settings.iterations, settings.skip, ...settings.tint,
  ]
  if (!numeric.every((value) => Number.isFinite(value) && value >= 0)) {
    throw new Error('DOTABYSS 后处理参数无效。')
  }
  return settings
}

/**
 * 这份设置会不会改变画面；都为 0 时整段跳过后期，省一次全屏重采样。
 * @param {object} settings - {@link postProcessSettings} 的结果。
 * @returns {boolean} 需要后处理时为 true。
 */
export function postProcessActive(settings) {
  return Boolean(settings) && (settings.intensity > 0 || settings.chroma > 0)
}

/** 全屏三角带的顶点着色器。 */
export const POST_VERTEX = `
attribute vec2 aPosition;
varying vec2 vUv;
void main(){vUv=aPosition*.5+.5;gl_Position=vec4(aPosition,0.,1.);}
`

/**
 * 后处理片元着色器。
 *
 * ``uPass``：0 高亮提取，1 横向模糊，2 纵向模糊，3 上采样合成，4 色差与输出。
 */
export const POST_FRAGMENT = `
precision highp float;
varying vec2 vUv;
uniform sampler2D uTexture;
uniform sampler2D uLow;
uniform vec2 uTexel;
uniform vec3 uTint;
uniform float uThreshold;
uniform float uClamp;
uniform float uScatter;
uniform float uIntensity;
uniform float uChroma;
uniform int uPass;

vec4 sampleAt(vec2 uv){return texture2D(uTexture,clamp(uv,uTexel*.5,1.-uTexel*.5));}
vec3 encode(vec3 c){return mix(c*12.92,1.055*pow(max(c,vec3(0.)),vec3(1./2.4))-.055,step(vec3(.0031308),c));}

void main(){
  vec4 source=sampleAt(vUv);
  if(uPass==0){
    // 场景已是线性、预乘 alpha；这里只做 URP 的软膝高亮提取。
    vec3 c=min(source.rgb,vec3(uClamp));
    float brightness=max(max(c.r,c.g),c.b);
    float knee=uThreshold*.5;
    float soft=clamp(brightness-uThreshold+knee,0.,2.*knee);
    soft=soft*soft/(4.*knee+.0001);
    gl_FragColor=vec4(max(c,vec3(0.))*max(brightness-uThreshold,soft)/max(brightness,.0001),1.);
  }else if(uPass==1){
    vec2 d=vec2(uTexel.x*2.,0.);
    vec3 c=source.rgb*.22702703;
    c+=(sampleAt(vUv-d).rgb+sampleAt(vUv+d).rgb)*.19459459;
    c+=(sampleAt(vUv-d*2.).rgb+sampleAt(vUv+d*2.).rgb)*.12162162;
    c+=(sampleAt(vUv-d*3.).rgb+sampleAt(vUv+d*3.).rgb)*.05405405;
    c+=(sampleAt(vUv-d*4.).rgb+sampleAt(vUv+d*4.).rgb)*.01621622;
    gl_FragColor=vec4(c,1.);
  }else if(uPass==2){
    vec2 d=vec2(0.,uTexel.y);
    vec3 c=source.rgb*.22702703;
    c+=(sampleAt(vUv-d*1.38461538).rgb+sampleAt(vUv+d*1.38461538).rgb)*.31621622;
    c+=(sampleAt(vUv-d*3.23076923).rgb+sampleAt(vUv+d*3.23076923).rgb)*.07027027;
    gl_FragColor=vec4(c,1.);
  }else if(uPass==3){
    gl_FragColor=vec4(mix(source.rgb,texture2D(uLow,vUv).rgb,uScatter),1.);
  }else{
    vec2 coords=2.*vUv-1.;
    vec2 delta=-coords*dot(coords,coords)*uChroma/3.;
    // 色差按通道错位：红取原样，绿、蓝各自偏移，每个通道只取一个分量。
    vec3 c=vec3(source.r,sampleAt(vUv+delta).g,sampleAt(vUv+2.*delta).b);
    c+=texture2D(uLow,vUv).rgb*uIntensity*uTint;
    // 输出是画布：线性转回 sRGB，再恢复预乘 alpha。
    float alpha=clamp(source.a,0.,1.);
    gl_FragColor=vec4(encode(c/max(alpha,.00001))*alpha,alpha);
  }
}
`

/** 后处理用到的 uniform 名。 */
const UNIFORMS = [
  'uTexture', 'uLow', 'uTexel', 'uTint', 'uThreshold', 'uClamp', 'uScatter',
  'uIntensity', 'uChroma', 'uPass',
]

/**
 * 一段动态 CG 的后处理通道。
 *
 * 与渲染器共用同一个 WebGL 上下文，尺寸随视口变化自动重建缓冲。
 */
export class DotabyssPostProcess {
  /**
   * @param {object} settings - {@link postProcessSettings} 的结果。
   */
  constructor(settings) {
    this.settings = settings
    this.targets = []
    this.gl = null
    this.program = null
    this.uniforms = null
    this.vertices = null
    this.hdr = false
    this.scene = null
    this.levels = []
  }

  /**
   * 准备着色器与全屏三角带；上下文没变时直接复用。
   * @param {WebGLRenderingContext|WebGL2RenderingContext} gl - 渲染上下文。
   * @returns {void}
   */
  prepare(gl) {
    if (this.gl === gl && this.program) return
    this.destroy()
    this.gl = gl
    const compile = (type, source) => {
      const shader = gl.createShader(type)
      gl.shaderSource(shader, source)
      gl.compileShader(shader)
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
        const message = gl.getShaderInfoLog(shader)
        gl.deleteShader(shader)
        throw new Error('DOTABYSS 后处理编译失败：' + message)
      }
      return shader
    }
    const shaders = []
    let program = null
    try {
      shaders.push(compile(gl.VERTEX_SHADER, POST_VERTEX))
      shaders.push(compile(gl.FRAGMENT_SHADER, POST_FRAGMENT))
      program = gl.createProgram()
      for (const shader of shaders) gl.attachShader(program, shader)
      gl.bindAttribLocation(program, 0, 'aPosition')
      gl.linkProgram(program)
      if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
        throw new Error(gl.getProgramInfoLog(program))
      }
      this.program = program
    } catch (error) {
      if (program) gl.deleteProgram(program)
      throw error
    } finally {
      for (const shader of shaders) gl.deleteShader(shader)
    }
    this.uniforms = Object.fromEntries(
      UNIFORMS.map((name) => [name, gl.getUniformLocation(this.program, name)]),
    )
    this.vertices = gl.createBuffer()
    gl.bindBuffer(gl.ARRAY_BUFFER, this.vertices)
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW)
    // 半浮点缓冲能把泛光的高亮留住；不支持时退回 8 位，只是高光更容易截断。
    this.hdr = Boolean(
      gl.RGBA16F && gl.HALF_FLOAT
      && (gl.getExtension('EXT_color_buffer_float') || gl.getExtension('EXT_color_buffer_half_float')),
    )
  }

  /**
   * 建一个离屏渲染目标。
   *
   * 场景目标也用半浮点：材质层写进来的是线性光，泛光阈值 1.0 对应「超过白点」，
   * 只有保住 1.0 以上的数值，泛光才会像原版那样只吃高光。马赛克层用
   * ``glCopyTexSubImage2D`` 抓场景，抓屏纹理由材质渲染器按同一格式创建。
   *
   * @param {number} width - 像素宽。
   * @param {number} height - 像素高。
   * @param {boolean} [hdr] - 是否用半浮点格式；缺省跟随上下文能力。
   * @returns {{width: number, height: number, texture: object, framebuffer: object}} 目标。
   */
  target(width, height, hdr = this.hdr) {
    const gl = this.gl
    const texture = gl.createTexture()
    const framebuffer = gl.createFramebuffer()
    const target = { width, height, texture, framebuffer }
    this.targets.push(target)
    gl.bindTexture(gl.TEXTURE_2D, texture)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    const internal = hdr && this.hdr ? gl.RGBA16F : (gl.RGBA8 ?? gl.RGBA)
    const type = hdr && this.hdr ? gl.HALF_FLOAT : gl.UNSIGNED_BYTE
    gl.texImage2D(gl.TEXTURE_2D, 0, internal, width, height, 0, gl.RGBA, type, null)
    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer)
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0)
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
      throw new Error('DOTABYSS 后处理缓冲区不可用。')
    }
    return target
  }

  /**
   * 按视口尺寸重建缓冲链。
   * @param {number} width - 视口宽（设备像素）。
   * @param {number} height - 视口高（设备像素）。
   * @returns {void}
   */
  resize(width, height) {
    if (this.scene?.width === width && this.scene?.height === height) return
    this.releaseTargets()
    this.scene = this.target(width, height)
    this.levels = []
    if (!(this.settings.intensity > 0)) return
    let w = Math.max(1, Math.floor(width / this.settings.downscale))
    let h = Math.max(1, Math.floor(height / this.settings.downscale))
    const count = Math.max(
      1,
      Math.min(this.settings.iterations, Math.floor(Math.log2(Math.max(w, h))) - 1 - this.settings.skip),
    )
    for (let index = 0; index < count; index += 1) {
      this.levels.push({
        down: this.target(w, h),
        temporary: index ? this.target(w, h) : null,
        up: index < count - 1 ? this.target(w, h) : null,
      })
      w = Math.max(1, w >> 1)
      h = Math.max(1, h >> 1)
    }
  }

  /**
   * 跑一个全屏 pass。
   * @param {number} mode - 通道号。
   * @param {object} input - 输入目标。
   * @param {object|null} output - 输出目标；``null`` 表示画布。
   * @param {object} [low] - 泛光低分辨率输入。
   * @param {number[]} [viewport] - 输出视口。
   * @returns {void}
   */
  pass(mode, input, output, low = input, viewport = null) {
    const gl = this.gl
    const uniforms = this.uniforms
    const settings = this.settings
    gl.bindFramebuffer(gl.FRAMEBUFFER, output?.framebuffer ?? null)
    gl.viewport(...(viewport || [0, 0, output.width, output.height]))
    gl.disable(gl.DEPTH_TEST)
    gl.disable(gl.STENCIL_TEST)
    gl.disable(gl.SCISSOR_TEST)
    gl.disable(gl.CULL_FACE)
    gl.colorMask(true, true, true, true)
    if (mode === 4) {
      gl.enable(gl.BLEND)
      gl.blendEquation(gl.FUNC_ADD)
      gl.blendFuncSeparate(gl.ONE, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
    } else {
      gl.disable(gl.BLEND)
    }
    gl.useProgram(this.program)
    gl.bindBuffer(gl.ARRAY_BUFFER, this.vertices)
    gl.enableVertexAttribArray(0)
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0)
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, input.texture)
    gl.activeTexture(gl.TEXTURE1)
    gl.bindTexture(gl.TEXTURE_2D, low.texture)
    gl.uniform1i(uniforms.uTexture, 0)
    gl.uniform1i(uniforms.uLow, 1)
    gl.uniform2fv(uniforms.uTexel, [1 / input.width, 1 / input.height])
    gl.uniform3fv(uniforms.uTint, settings.tint)
    gl.uniform1f(uniforms.uThreshold, settings.threshold)
    gl.uniform1f(uniforms.uClamp, settings.clamp)
    gl.uniform1f(uniforms.uScatter, settings.scatter)
    gl.uniform1f(uniforms.uIntensity, settings.intensity)
    gl.uniform1f(uniforms.uChroma, settings.chroma)
    gl.uniform1i(uniforms.uPass, mode)
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
    gl.useProgram(null)
  }

  /**
   * 把 ``draw`` 画进离屏目标，再叠加泛光与色差输出到原目标。
   * @param {object} renderer - Pixi 渲染器。
   * @param {() => void} draw - 真正画场景的回调。
   * @returns {void}
   */
  render(renderer, draw) {
    const gl = renderer.gl
    const framebuffer = gl.getParameter(gl.FRAMEBUFFER_BINDING)
    const viewport = Array.from(gl.getParameter(gl.VIEWPORT))
    try {
      this.prepare(gl)
      this.resize(viewport[2], viewport[3])
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.scene.framebuffer)
      gl.viewport(0, 0, this.scene.width, this.scene.height)
      gl.clearColor(0, 0, 0, 0)
      gl.clear(gl.COLOR_BUFFER_BIT)
      draw()
      let bloom = this.scene
      if (this.levels.length) {
        this.pass(0, this.scene, this.levels[0].down)
        for (let index = 1; index < this.levels.length; index += 1) {
          const level = this.levels[index]
          this.pass(1, this.levels[index - 1].down, level.temporary)
          this.pass(2, level.temporary, level.down)
        }
        bloom = this.levels.at(-1).down
        for (let index = this.levels.length - 2; index >= 0; index -= 1) {
          this.pass(3, this.levels[index].down, this.levels[index].up, bloom)
          bloom = this.levels[index].up
        }
      }
      this.pass(4, this.scene, { framebuffer }, bloom, viewport)
    } finally {
      gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer)
      gl.viewport(viewport[0], viewport[1], viewport[2], viewport[3])
      // 原生 GL 调用绕过了 Pixi 的状态缓存，交还前逐项重置，否则下一帧的
      // 混合/程序状态会沿用后处理的设置。
      renderer.batch?.reset?.()
      renderer.geometry?.reset?.()
      renderer.shader?.reset?.()
      renderer.state?.reset?.()
      renderer.texture?.reset?.()
    }
  }

  /** @returns {void} 释放所有离屏缓冲。 */
  releaseTargets() {
    if (!this.gl) return
    for (const target of this.targets) {
      this.gl.deleteFramebuffer(target.framebuffer)
      this.gl.deleteTexture(target.texture)
    }
    this.targets = []
    this.scene = null
    this.levels = []
  }

  /** @returns {void} 释放全部 GPU 资源。 */
  destroy() {
    this.releaseTargets()
    if (this.gl) {
      if (this.program) this.gl.deleteProgram(this.program)
      if (this.vertices) this.gl.deleteBuffer(this.vertices)
    }
    this.gl = null
    this.program = null
    this.vertices = null
    this.uniforms = null
  }
}
