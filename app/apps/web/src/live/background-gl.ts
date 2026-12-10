/*
 * The WebGL drawing of a camera background (#1742, C-92): blur or a picture behind the person, from the segmenter's mask.
 *
 * Derived from @livekit/track-processors 0.9.0, src/webgl/ (index.ts, utils.ts and the shader programs),
 * https://github.com/livekit/track-processors-js, Copyright the authors of livekit/track-processors-js,
 * licensed under the Apache License, Version 2.0 (http://www.apache.org/licenses/LICENSE-2.0; NOTICE at the repository root).
 * Changed for Flux: it runs in the background worker on an OffscreenCanvas; only the paths Flux uses are kept (an alpha
 * confidence mask, a Gaussian blur or a picture, no temporal smoothing, no binary mask); the canvas is resized only when a
 * frame's size changes; names and comments are Flux's.
 */

/** The segmentation mask is a few hundred pixels across: its buffers stay near this longest edge. */
const MASK_EDGE = 640;
/** The background is blurred at a quarter of the frame's size: the same look for a fraction of the work. */
const DOWNSAMPLE = 4;
/** The mask is blurred just enough to round off the steps of its upscaling; a wider blur would show as a halo. */
const MASK_BLUR = 4;
const GAUSSIAN_MAX_RADIUS = 16;
const GAUSSIAN_MAX_TAPS = 1 + Math.ceil(GAUSSIAN_MAX_RADIUS / 2);

const vertex = `#version 300 es
in vec2 position;
out vec2 texCoords;
void main() {
  texCoords = (position + 1.0) / 2.0;
  texCoords.y = 1.0 - texCoords.y;
  gl_Position = vec4(position, 0, 1.0);
}`;

/** The same quad, not flipped: for passes that read a texture drawn by this pipeline. */
const vertexFlat = vertex.replace('texCoords.y = 1.0 - texCoords.y;', '');

const composite = `#version 300 es
precision mediump float;
in vec2 texCoords;
uniform sampler2D background;
uniform sampler2D frame;
uniform sampler2D mask;
uniform bool maskIsBackground;
out vec4 fragColor;
void main() {
  vec4 frameTex = texture(frame, texCoords);
  vec4 bgTex = texture(background, texCoords);
  float maskVal = texture(mask, texCoords).r;
  float alpha = maskIsBackground ? 1.0 - maskVal : maskVal;
  fragColor = mix(bgTex, vec4(frameTex.rgb, 1.0), alpha);
}`;

const gaussian = `#version 300 es
precision mediump float;
const int MAX_TAPS = ${GAUSSIAN_MAX_TAPS};
in vec2 texCoords;
uniform sampler2D u_texture;
uniform vec2 u_texelSize;
uniform vec2 u_direction;
uniform float u_weights[MAX_TAPS];
uniform float u_offsets[MAX_TAPS];
uniform int u_tapCount;
out vec4 fragColor;
void main() {
  vec3 result = texture(u_texture, texCoords).rgb * u_weights[0];
  for (int i = 1; i < MAX_TAPS; ++i) {
    if (i >= u_tapCount) break;
    vec2 offset = u_direction * u_texelSize * u_offsets[i];
    result += (texture(u_texture, texCoords + offset).rgb + texture(u_texture, texCoords - offset).rgb) * u_weights[i];
  }
  fragColor = vec4(result, 1.0);
}`;

const box = `#version 300 es
precision mediump float;
in vec2 texCoords;
uniform sampler2D u_texture;
uniform vec2 u_texelSize;
uniform vec2 u_direction;
uniform float u_radius;
out vec4 fragColor;
void main() {
  vec3 sum = vec3(0.0);
  float count = 0.0;
  const int MAX_RADIUS = 16;
  int radius = int(min(float(MAX_RADIUS), u_radius));
  for (int i = -MAX_RADIUS; i <= MAX_RADIUS; ++i) {
    if (abs(i) > radius) continue;
    sum += texture(u_texture, texCoords + u_direction * u_texelSize * float(i)).rgb;
    count += 1.0;
  }
  fragColor = vec4(sum / count, 1.0);
}`;

const copy = `#version 300 es
precision mediump float;
in vec2 texCoords;
uniform sampler2D u_texture;
out vec4 fragColor;
void main() { fragColor = texture(u_texture, texCoords); }`;

/** The one-sided Gaussian kernel for a radius (used as sigma), neighbouring taps merged so one linear fetch reads two texels. */
function kernel(radius: number) {
  const sigma = radius;
  const reach = Math.min(GAUSSIAN_MAX_RADIUS, Math.ceil(radius));
  const at = (offset: number) => Math.exp(-(offset * offset) / (2 * sigma * sigma));
  const weights = new Float32Array(GAUSSIAN_MAX_TAPS);
  const offsets = new Float32Array(GAUSSIAN_MAX_TAPS);
  weights[0] = at(0);
  let total = weights[0];
  let taps = 1;
  for (let i = 1; i <= reach; i += 2) {
    const w1 = at(i);
    const w2 = i + 1 <= reach ? at(i + 1) : 0;
    weights[taps] = w1 + w2;
    offsets[taps] = (i * w1 + (i + 1) * w2) / (w1 + w2);
    total += 2 * (w1 + w2);
    taps += 1;
  }
  for (let i = 0; i < taps; i++) weights[i] = weights[i]! / total;
  return { weights, offsets, taps };
}

/** What to draw behind the person: a blur of the room, or a picture already decoded. */
export type Scene = { blur: number } | { picture: ImageBitmap };

export function setupGl(canvas: OffscreenCanvas) {
  const context = canvas.getContext('webgl2', { antialias: false, premultipliedAlpha: true });
  if (!context) throw new Error('WebGL 2 is not available in the worker.');
  const gl: WebGL2RenderingContext = context;
  gl.disable(gl.BLEND);

  const shader = (type: number, source: string) => {
    const made = gl.createShader(type)!;
    gl.shaderSource(made, source);
    gl.compileShader(made);
    if (!gl.getShaderParameter(made, gl.COMPILE_STATUS)) throw new Error(`Shader compile failed: ${gl.getShaderInfoLog(made)}`);
    return made;
  };
  const program = (fragment: string, flat = false) => {
    const made = gl.createProgram()!;
    gl.attachShader(made, shader(gl.VERTEX_SHADER, flat ? vertexFlat : vertex));
    gl.attachShader(made, shader(gl.FRAGMENT_SHADER, fragment));
    gl.linkProgram(made);
    if (!gl.getProgramParameter(made, gl.LINK_STATUS)) throw new Error(`Program link failed: ${gl.getProgramInfoLog(made)}`);
    return made;
  };
  const texture = () => {
    const made = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, made);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    return made;
  };
  const resize = (target: WebGLTexture, width: number, height: number) => {
    gl.bindTexture(gl.TEXTURE_2D, target);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
  };
  const framebuffer = (target: WebGLTexture) => {
    const made = gl.createFramebuffer()!;
    gl.bindFramebuffer(gl.FRAMEBUFFER, made);
    resize(target, 1, 1);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, target, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return made;
  };

  const quad = gl.createBuffer()!;
  gl.bindBuffer(gl.ARRAY_BUFFER, quad);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, -1, 1, 1, 1, -1, -1, 1, 1, 1, -1]), gl.STATIC_DRAW);

  const compositeProgram = program(composite);
  const gaussianProgram = program(gaussian, true);
  const boxProgram = program(box, true);
  const copyProgram = program(copy, true);
  const uniform = (made: WebGLProgram, name: string) => gl.getUniformLocation(made, name);

  const frameTexture = texture();
  const pictureTexture = texture();
  // The background at a quarter size: the copy, then the two blur passes.
  const small = [texture(), texture(), texture()] as const;
  const smallBuffers = small.map(framebuffer);
  // The mask: the first blur pass, then the final mask.
  const mask = [texture(), texture()] as const;
  const maskBuffers = mask.map(framebuffer);

  let width = 0;
  let height = 0;
  let maskWidth = 1;
  let maskHeight = 1;
  let maskIsBackground = false;
  let scene: Scene | null = null;
  let pictureFor: ImageBitmap | null = null;
  let kernelFor = 0;

  const draw = (made: WebGLProgram, target: WebGLFramebuffer | null, w: number, h: number) => {
    gl.useProgram(made);
    gl.bindFramebuffer(gl.FRAMEBUFFER, target);
    gl.viewport(0, 0, w, h);
    gl.bindBuffer(gl.ARRAY_BUFFER, quad);
    const position = gl.getAttribLocation(made, 'position');
    gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0);
    gl.enableVertexAttribArray(position);
    gl.drawArrays(gl.TRIANGLES, 0, 6);
  };
  const bind = (unit: number, target: WebGLTexture, made: WebGLProgram, name: string) => {
    gl.useProgram(made);
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, target);
    gl.uniform1i(uniform(made, name), unit);
  };
  /** Two passes, horizontal then vertical, from `source` through `via` into `into`. */
  const blur = (made: WebGLProgram, source: WebGLTexture, via: [WebGLTexture, WebGLFramebuffer], into: WebGLFramebuffer, w: number, h: number) => {
    gl.useProgram(made);
    gl.uniform2f(uniform(made, 'u_texelSize'), 1 / w, 1 / h);
    bind(0, source, made, 'u_texture');
    gl.uniform2f(uniform(made, 'u_direction'), 1, 0);
    draw(made, via[1], w, h);
    bind(0, via[0], made, 'u_texture');
    gl.uniform2f(uniform(made, 'u_direction'), 0, 1);
    draw(made, into, w, h);
  };

  /** Sizes every buffer for a frame of this size; nothing happens while it stays the same. */
  function size(w: number, h: number) {
    if (w === width && h === height) return;
    width = w; height = h;
    canvas.width = w; canvas.height = h;
    for (const target of small) resize(target, Math.max(1, Math.floor(w / DOWNSAMPLE)), Math.max(1, Math.floor(h / DOWNSAMPLE)));
    const factor = Math.max(1, Math.round(Math.max(w, h) / MASK_EDGE));
    maskWidth = Math.max(1, Math.round(w / factor));
    maskHeight = Math.max(1, Math.round(h / factor));
    for (const target of mask) resize(target, maskWidth, maskHeight);
    pictureFor = null;
  }

  /** The picture cropped to cover the frame, uploaded once per picture and size. */
  async function cover(picture: ImageBitmap) {
    const aspect = width / height;
    let sw = picture.width; let sh = picture.height;
    if (picture.width / picture.height > aspect) sw = Math.round(picture.height * aspect); else sh = Math.round(picture.width / aspect);
    const cropped = await createImageBitmap(picture, Math.round((picture.width - sw) / 2), Math.round((picture.height - sh) / 2), sw, sh,
      { resizeWidth: width, resizeHeight: height, resizeQuality: 'medium' });
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, pictureTexture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, cropped);
    cropped.close();
  }

  return {
    /** What goes behind the person from the next frame on. A picture is cropped for the current size before it shows. */
    async setScene(next: Scene) {
      if ('picture' in next && width > 0) { await cover(next.picture); pictureFor = next.picture; }
      scene = next;
    },
    /** Uploads the frame and sizes the buffers; call before `mask` and `render`. */
    begin(frame: VideoFrame) {
      size(frame.displayWidth, frame.displayHeight);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, frameTexture);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, frame);
    },
    /** Takes the segmenter's confidence mask (a texture of this context), softened. */
    mask(source: WebGLTexture, isBackground: boolean) {
      maskIsBackground = isBackground;
      gl.useProgram(boxProgram);
      gl.uniform1f(uniform(boxProgram, 'u_radius'), Math.max(1, Math.round(MASK_BLUR / Math.max(1, Math.round(Math.max(width, height) / MASK_EDGE)))));
      blur(boxProgram, source, [mask[0], maskBuffers[0]!], maskBuffers[1]!, maskWidth, maskHeight);
    },
    /** Draws the frame over its background onto the canvas (a picture is cropped again first when the frame's size changed). */
    async render(): Promise<void> {
      if (!scene) return;
      let background: WebGLTexture;
      if ('blur' in scene) {
        const w = Math.max(1, Math.floor(width / DOWNSAMPLE)); const h = Math.max(1, Math.floor(height / DOWNSAMPLE));
        bind(0, frameTexture, copyProgram, 'u_texture');
        draw(copyProgram, smallBuffers[0]!, w, h);
        const radius = Math.max(1, Math.floor(scene.blur / DOWNSAMPLE));
        gl.useProgram(gaussianProgram);
        if (kernelFor !== radius) {
          const k = kernel(radius);
          gl.uniform1fv(uniform(gaussianProgram, 'u_weights'), k.weights);
          gl.uniform1fv(uniform(gaussianProgram, 'u_offsets'), k.offsets);
          gl.uniform1i(uniform(gaussianProgram, 'u_tapCount'), k.taps);
          kernelFor = radius;
        }
        blur(gaussianProgram, small[0], [small[1], smallBuffers[1]!], smallBuffers[2]!, w, h);
        background = small[2];
      } else {
        if (pictureFor !== scene.picture) { await cover(scene.picture); pictureFor = scene.picture; }
        background = pictureTexture;
      }
      gl.useProgram(compositeProgram);
      bind(0, background, compositeProgram, 'background');
      bind(1, frameTexture, compositeProgram, 'frame');
      bind(2, mask[1], compositeProgram, 'mask');
      gl.uniform1i(uniform(compositeProgram, 'maskIsBackground'), maskIsBackground ? 1 : 0);
      gl.clearColor(1, 1, 1, 1);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, width, height);
      gl.clear(gl.COLOR_BUFFER_BIT);
      // The segmenter draws in this context too and can leave its own blend state.
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
      gl.enable(gl.BLEND);
      draw(compositeProgram, null, width, height);
      gl.disable(gl.BLEND);
    },
    /** Frees the context: the segmenter that shares it must be closed first. */
    release() {
      gl.getExtension('WEBGL_lose_context')?.loseContext();
    },
  };
}
