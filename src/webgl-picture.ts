import { computeVideoLayout } from '@canvas-stream-player/player';
import type { CanvasSample, CanvasView, PictureRenderer } from '@canvas-stream-player/player';

const MAX_CANVAS_PIXELS = 8_294_400;
const vertex = 'attribute vec2 corner;uniform mat2 place;varying vec2 at;void main(){at=vec2(corner.x+.5,corner.y+.5);gl_Position=vec4(place*corner,0.,1.);}';
const fragment = 'precision mediump float;varying vec2 at;uniform sampler2D picture;void main(){gl_FragColor=vec4(texture2D(picture,at).rgb,1.);}';

/**
 * Where the picture goes, as the matrix that takes its corners (±½, y down) to clip space.
 * The same place as the engine's own renderer gives it.
 */
export function pictureMatrix(picture: { displayWidth: number; displayHeight: number }, width: number, height: number, view: CanvasView): [number, number, number, number] {
  const { drawWidth, drawHeight } = computeVideoLayout(picture.displayWidth, picture.displayHeight, width, height, view.rotationDegrees, view.aspectMode ?? 'fit');
  const turn = (view.rotationDegrees * Math.PI) / 180, cos = Math.round(Math.cos(turn)), sin = Math.round(Math.sin(turn));
  const x = 2 / width, y = -2 / height;
  return [cos * drawWidth * x, sin * drawWidth * y, -sin * drawHeight * x, cos * drawHeight * y];
}

type Drawing = { gl: WebGLRenderingContext; place: WebGLUniformLocation | null };

function prepare(gl: WebGLRenderingContext): Drawing {
  const program = gl.createProgram();
  for (const [type, source] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]] as const) {
    const shader = gl.createShader(type)!;
    gl.shaderSource(shader, source); gl.compileShader(shader); gl.attachShader(program, shader); gl.deleteShader(shader);
  }
  gl.bindAttribLocation(program, 0, 'corner'); gl.linkProgram(program); gl.useProgram(program);
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-.5, -.5, .5, -.5, -.5, .5, .5, .5]), gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
  gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
  for (const name of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_2D, name, gl.LINEAR);
  for (const name of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T]) gl.texParameteri(gl.TEXTURE_2D, name, gl.CLAMP_TO_EDGE);
  gl.clearColor(0, 0, 0, 1);
  return { gl, place: gl.getUniformLocation(program, 'place') };
}

/**
 * Draws the pictures of a video with WebGL. Safari converts each one with the processor before Canvas 2D
 * can draw it, and hands it to WebGL as it is: in a test with 1080p video that took a sixth of the energy.
 * The last picture stays in graphics memory for another rotation or aspect mode, so there is no copy per picture.
 */
class WebGlPicture implements PictureRenderer {
  private drawing: Drawing | null;
  private picture: { displayWidth: number; displayHeight: number } | null = null;
  private view: CanvasView = { rotationDegrees: 0, aspectMode: 'fit' };
  /** Whether WebGL takes the pictures of this title as they are; not known before the first one. */
  private takesFrames: boolean | undefined;
  private copy: HTMLCanvasElement | null = null;
  private readonly page: Document;

  constructor(private readonly canvas: HTMLCanvasElement, gl: WebGLRenderingContext) {
    this.page = canvas.ownerDocument;
    this.drawing = gl.isContextLost() ? null : prepare(gl);
    canvas.addEventListener('webglcontextlost', this.lost);
    canvas.addEventListener('webglcontextrestored', this.restored);
    this.page.addEventListener('visibilitychange', this.hidden);
  }

  drawSample(sample: CanvasSample, view: CanvasView): void {
    this.view = { rotationDegrees: view.rotationDegrees, aspectMode: view.aspectMode };
    this.picture = { displayWidth: sample.displayWidth, displayHeight: sample.displayHeight };
    if (!this.drawing) return;
    const { gl } = this.drawing, { frame } = sample;
    if (frame && this.takesFrames !== false) {
      this.dropCopy();
      try {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, frame);
        // Asking for errors makes the page wait for the graphics chip, so only the first picture is checked.
        if (this.takesFrames === undefined && !gl.isContextLost()) this.takesFrames = gl.getError() === gl.NO_ERROR;
      } catch { this.takesFrames = false; }
    }
    if (!frame || this.takesFrames === false) this.load(context => sample.draw(context, 0, 0, sample.displayWidth, sample.displayHeight));
    this.paint();
  }

  redrawPicture(view: CanvasView): void {
    this.view = { rotationDegrees: view.rotationDegrees, aspectMode: view.aspectMode };
    this.paint();
  }

  clearPicture(): void {
    this.picture = null; this.takesFrames = undefined; this.dropCopy();
    if (this.drawing) {
      const { gl } = this.drawing;
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      gl.clear(gl.COLOR_BUFFER_BIT);
    }
    if (this.canvas.isConnected) return;
    // The player has closed. A page may hold only a few of these contexts, and the browser frees one in its own time.
    this.page.removeEventListener('visibilitychange', this.hidden);
    this.canvas.removeEventListener('webglcontextlost', this.lost); this.canvas.removeEventListener('webglcontextrestored', this.restored);
    this.drawing?.gl.getExtension('WEBGL_lose_context')?.loseContext(); this.drawing = null;
  }

  private lost = (event: Event) => { event.preventDefault(); this.drawing = null; };
  private restored = () => {
    const gl = this.canvas.getContext('webgl'); if (!gl) return;
    this.drawing = prepare(gl); this.takesFrames = undefined;
    const { copy } = this;
    if (!this.picture || !copy) return;
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, copy); this.paint();
  };
  /** An iPhone may take the graphics memory of a page nobody sees. A paused picture has to be there again afterwards. */
  private hidden = () => {
    const { picture, drawing, view } = this; if (this.page.visibilityState !== 'hidden' || !picture || !drawing) return;
    this.copy ??= this.page.createElement('canvas');
    this.copy.width = picture.displayWidth; this.copy.height = picture.displayHeight;
    this.paint({ rotationDegrees: 0, aspectMode: 'fit' }, picture.displayWidth, picture.displayHeight);
    this.copy.getContext('2d', { alpha: false })?.drawImage(this.canvas, 0, 0);
    this.view = view; this.paint();
  };
  private dropCopy() { if (this.copy) { this.copy.width = this.copy.height = 0; this.copy = null; } }

  /** Hands WebGL a picture by way of Canvas 2D, as the engine's own renderer draws it. */
  private load(draw: (context: CanvasRenderingContext2D) => void) {
    const { gl } = this.drawing!, { picture } = this; if (!picture) return;
    this.copy ??= this.page.createElement('canvas');
    if (this.copy.width !== picture.displayWidth) this.copy.width = picture.displayWidth;
    if (this.copy.height !== picture.displayHeight) this.copy.height = picture.displayHeight;
    const context = this.copy.getContext('2d', { alpha: false }); if (!context) return;
    draw(context); gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, this.copy);
  }

  /** On the whole canvas, which follows its place on the page unless a size is given. */
  private paint(view = this.view, width?: number, height?: number) {
    const { drawing, picture, canvas } = this; if (!drawing || !picture) return;
    if (!width || !height) {
      const cssWidth = Math.max(1, canvas.clientWidth || picture.displayWidth), cssHeight = Math.max(1, canvas.clientHeight || picture.displayHeight);
      const scale = Math.min(Math.min(4, Math.max(1, globalThis.devicePixelRatio || 1)), Math.sqrt(MAX_CANVAS_PIXELS / (cssWidth * cssHeight)));
      width = Math.max(1, Math.round(cssWidth * scale)); height = Math.max(1, Math.round(cssHeight * scale));
    }
    if (canvas.width !== width || canvas.height !== height) { canvas.width = width; canvas.height = height; }
    const { gl, place } = drawing;
    gl.viewport(0, 0, width, height); gl.clear(gl.COLOR_BUFFER_BIT);
    gl.uniformMatrix2fv(place, false, pictureMatrix(picture, width, height, view));
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }
}

/** Undefined where the canvas cannot be drawn on with WebGL; the engine then uses Canvas 2D. */
export function createWebGlPicture(canvas: HTMLCanvasElement): PictureRenderer | undefined {
  const gl = canvas.getContext('webgl', { alpha: false, antialias: false, depth: false, stencil: false });
  return gl ? new WebGlPicture(canvas, gl) : undefined;
}
