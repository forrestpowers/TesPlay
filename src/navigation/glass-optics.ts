import { covers, intersects, overscan, shifted } from './glass-region';
import type { Capture } from './glass-region';
import { GlassScene } from './glass-scene';
import type { GlassPatch } from './glass-scene';
import { glassFragment, glassVertex } from './glass-shaders';

const colors = ['#ffffff', '#ffb084'] as const;
/** How long after the last scroll step the page counts as at rest. */
const SETTLE_MS = 150;
/** Style changes inside the bar that run over several frames without touching the document. */
const restyles = ['transitionrun', 'transitionend', 'transitioncancel', 'animationstart', 'animationend'] as const;
type IconCache = Map<string, HTMLImageElement>;

const pending = new WeakMap<IconCache, Set<string>>();
/** Rasterize each button icon in both colors. Icons already cached or loading are skipped, so buttons added later (Movies and Series appear once connections load) are picked up. */
function loadIcons(svgs: Iterable<SVGSVGElement>, cache: IconCache) {
  const loading = pending.get(cache) ?? new Set<string>(); pending.set(cache, loading);
  return Promise.all([...svgs].flatMap(svg => colors.map(color => new Promise<void>(resolve => {
    const key = svg.outerHTML + color;
    if (cache.has(key) || loading.has(key)) return resolve();
    loading.add(key);
    const clone = svg.cloneNode(true) as SVGSVGElement;
    clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg'); clone.setAttribute('width', '48'); clone.setAttribute('height', '48');
    clone.removeAttribute('class'); clone.setAttribute('style', `color:${color};fill:none;stroke:${color}`);
    const image = new Image();
    image.onload = () => { loading.delete(key); cache.set(key, image); resolve(); };
    image.onerror = () => resolve(); // Stays in `loading`, so a broken icon is not retried on every paint.
    image.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(new XMLSerializer().serializeToString(clone));
  }))));
}

class GlassSurface {
  private canvas = document.createElement('canvas');
  private gl: WebGLRenderingContext;
  private program: WebGLProgram;
  private buffer: WebGLBuffer;
  private sceneTexture: WebGLTexture;
  private iconsTexture: WebGLTexture;
  private uniforms: Record<string, WebGLUniformLocation | null> = {};
  private ui = document.createElement('canvas');
  private valid = true;
  private drawn = false;
  get live() { return this.valid; }

  constructor(private element: HTMLElement, private root: HTMLElement, private lens: boolean, private icons: IconCache, private missing: (svg: SVGSVGElement) => void) {
    this.canvas.className = 'glass-optics'; this.canvas.setAttribute('aria-hidden', 'true');
    const gl = this.canvas.getContext('webgl', { alpha: true, premultipliedAlpha: false, antialias: true });
    if (!gl) throw new Error('Optical backdrop is unavailable'); this.gl = gl;
    const compile = (type: number, source: string) => {
      const shader = gl.createShader(type); if (!shader) throw new Error('No shader');
      gl.shaderSource(shader, source); gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) { gl.deleteShader(shader); throw new Error('No optical shader'); }
      return shader;
    };
    const program = gl.createProgram(), buffer = gl.createBuffer(); if (!program || !buffer) throw new Error('No optical program');
    this.program = program; this.buffer = buffer;
    const vertex = compile(gl.VERTEX_SHADER, glassVertex), fragment = compile(gl.FRAGMENT_SHADER, glassFragment);
    gl.attachShader(program, vertex); gl.attachShader(program, fragment); gl.linkProgram(program); gl.deleteShader(vertex); gl.deleteShader(fragment);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error('No optical program');
    gl.useProgram(program); gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]), gl.STATIC_DRAW);
    const position = gl.getAttribLocation(program, 'aPosition'); gl.enableVertexAttribArray(position); gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0);
    ['uScene', 'uIcons', 'uResolution', 'uSize', 'uOrigin', 'uDocument', 'uScale', 'uIconsOrigin', 'uIconsSize', 'uDpr', 'uLens', 'uLift'].forEach(name => { this.uniforms[name] = gl.getUniformLocation(program, name); });
    const texture = (unit: number) => {
      const value = gl.createTexture(); if (!value) throw new Error('No optical texture');
      gl.activeTexture(gl.TEXTURE0 + unit); gl.bindTexture(gl.TEXTURE_2D, value);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE); return value;
    };
    this.sceneTexture = texture(0); this.iconsTexture = texture(1); this.ui.width = this.ui.height = 1;
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, this.ui);
    this.canvas.addEventListener('webglcontextlost', this.lost); element.prepend(this.canvas);
  }
  private lost = (event: Event) => { event.preventDefault(); this.valid = false; this.element.dataset.optics = 'fallback'; this.canvas.hidden = true; };

  upload(patch: GlassPatch) {
    if (!this.valid) return; const gl = this.gl;
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, this.sceneTexture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, patch.canvas);
    if (this.element.dataset.optics !== 'ready') this.element.dataset.optics = 'ready';
  }
  private drawIcons(rect: DOMRect) {
    const w = Math.max(1, Math.ceil(rect.width * 2)), h = Math.max(1, Math.ceil(rect.height * 2));
    if (this.ui.width !== w || this.ui.height !== h) { this.ui.width = w; this.ui.height = h; }
    const ctx = this.ui.getContext('2d'); if (!ctx) return;
    ctx.setTransform(2, 0, 0, 2, 0, 0); ctx.clearRect(0, 0, rect.width, rect.height);
    this.root.querySelectorAll<HTMLButtonElement>('button').forEach(button => {
      const svg = button.querySelector('svg'); if (!svg || button.closest('[inert]') || getComputedStyle(button).visibility === 'hidden') return;
      const active = button.dataset.glassPreview !== undefined ? button.dataset.glassPreview === 'true' : button.dataset.navigationKey === this.root.dataset.glassCurrent;
      const color = active ? colors[1] : colors[0], icon = this.icons.get(svg.outerHTML + color), r = svg.getBoundingClientRect();
      if (icon) ctx.drawImage(icon, r.left - rect.left, r.top - rect.top, r.width, r.height); else this.missing(svg);
      const label = button.querySelector<HTMLElement>('.navigation-label');
      if (label) {
        const lr = label.getBoundingClientRect(), style = getComputedStyle(label);
        ctx.fillStyle = color; ctx.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.fillText(label.textContent || '', lr.left - rect.left + lr.width / 2, lr.top - rect.top + lr.height / 2 + .3);
      }
    });
    const gl = this.gl; gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, this.iconsTexture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, this.ui);
  }
  /** `icons` is false when only the page behind moved: the buttons drawn last time still stand. */
  paint(patch: GlassPatch, icons: boolean) {
    if (!this.valid || this.element.hidden) return;
    const r = this.element.getBoundingClientRect(), bar = this.root.getBoundingClientRect();
    const actions = this.root.querySelector<HTMLElement>('.navigation-actions');
    const extra = actions && !actions.inert ? actions.getBoundingClientRect() : bar;
    const root = new DOMRect(Math.min(bar.left, extra.left), Math.min(bar.top, extra.top),
      Math.max(bar.right, extra.right) - Math.min(bar.left, extra.left), Math.max(bar.bottom, extra.bottom) - Math.min(bar.top, extra.top));
    const width = this.element.clientWidth, height = this.element.clientHeight; if (!width || !height) return;
    const dpr = Math.min(devicePixelRatio || 1, 2), w = Math.round(width * dpr), h = Math.round(height * dpr);
    if (this.canvas.width !== w || this.canvas.height !== h) { this.canvas.width = w; this.canvas.height = h; }
    const gl = this.gl, u = this.uniforms; gl.useProgram(this.program); gl.viewport(0, 0, w, h);
    if (this.lens && (icons || !this.drawn)) { this.drawIcons(root); this.drawn = true; }
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, this.sceneTexture); gl.uniform1i(u.uScene, 0);
    gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, this.iconsTexture); gl.uniform1i(u.uIcons, 1);
    gl.uniform2f(u.uResolution, w, h); gl.uniform2f(u.uSize, width, height); gl.uniform1f(u.uDpr, dpr);
    gl.uniform2f(u.uOrigin, r.left - patch.left, r.top - patch.top); gl.uniform2f(u.uDocument, patch.width, patch.height);
    gl.uniform2f(u.uScale, r.width / width, r.height / height); gl.uniform1f(u.uLens, this.lens ? 1 : 0);
    gl.uniform1f(u.uLift, Number(this.element.style.getPropertyValue('--lens-lift')) || 0);
    gl.uniform2f(u.uIconsOrigin, root.left - patch.left, root.top - patch.top); gl.uniform2f(u.uIconsSize, root.width, root.height);
    gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT); gl.drawArrays(gl.TRIANGLES, 0, 6);
  }
  destroy() {
    this.canvas.removeEventListener('webglcontextlost', this.lost);
    const gl = this.gl; gl.deleteTexture(this.sceneTexture); gl.deleteTexture(this.iconsTexture); gl.deleteBuffer(this.buffer); gl.deleteProgram(this.program);
    gl.getExtension('WEBGL_lose_context')?.loseContext(); this.canvas.remove(); delete this.element.dataset.optics;
  }
}

export class GlassOptics {
  private surfaces: GlassSurface[] = [];
  private icons: IconCache = new Map();
  private scene: GlassScene;
  private patch: GlassPatch | null = null;
  /** Where and when the picture in `patch` was taken. */
  private shot: Capture | null = null;
  /** The last picture was a wide one, taken while the page scrolled. */
  private wide = false;
  /** For the rest of this scroll, wide pictures do not pay: something behind the bar stays put, or the page moves too far each frame. */
  private pinned = false;
  /** Frames drawn from the current picture. */
  private reuse = 0;
  private dirty = true; private disposed = false; private frame = 0; private lastRect = '';
  /** The bar's own buttons may look different from the picture the lens holds of them. */
  private stale = true; private unsettledUntil = 0;
  private scrollAt = -Infinity; private scrollTop = scrollY; private direction = 0; private settleTimer = 0; private settling = false;
  private resize: ResizeObserver;
  private watcher: MutationObserver;
  private transparency = matchMedia('(prefers-reduced-transparency: reduce)');
  private contrast = matchMedia('(prefers-contrast: more)');
  constructor(private root: HTMLElement, private lens: HTMLElement) {
    this.scene = new GlassScene(root, this.changed);
    this.resize = new ResizeObserver(this.invalidate); this.resize.observe(root);
    const actions = root.querySelector('.navigation-actions'); if (actions) this.resize.observe(actions);
    this.watcher = new MutationObserver(() => { this.stale = true; });
    this.watcher.observe(root, { subtree: true, childList: true, characterData: true, attributes: true });
    restyles.forEach(name => root.addEventListener(name, this.restyled));
    window.addEventListener('scroll', this.scrolled, { passive: true, capture: true }); window.addEventListener('resize', this.invalidate);
    this.transparency.addEventListener('change', this.preference); this.contrast.addEventListener('change', this.preference);
    void this.initialize();
  }
  private async initialize() {
    if (this.transparency.matches || this.contrast.matches) return;
    await loadIcons(this.root.querySelectorAll<SVGSVGElement>('button svg'), this.icons);
    if (this.disposed || this.surfaces.length || this.transparency.matches || this.contrast.matches) return;
    try { this.surfaces.push(new GlassSurface(this.root, this.root, false, this.icons, this.missingIcon)); this.surfaces.push(new GlassSurface(this.lens, this.root, true, this.icons, this.missingIcon)); this.invalidate(); }
    catch { this.surfaces.forEach(surface => surface.destroy()); this.surfaces = []; }
  }
  private preference = () => {
    this.surfaces.forEach(surface => surface.destroy()); this.surfaces = [];
    void this.initialize();
  };
  private missingIcon = (svg: SVGSVGElement) => {
    void loadIcons([svg], this.icons).then(() => { if (!this.disposed) this.invalidate(); });
  };
  /** A style change is running inside the bar: keep redrawing its buttons until it is over. */
  private restyled = () => { this.stale = true; this.unsettledUntil = performance.now() + 1000; };
  /** The page behind the bar changed (a picture that finished loading is passed along). */
  private changed = (image?: HTMLImageElement) => {
    // While the page scrolls, a picture that loads outside the strip already drawn changes
    // nothing on the bar; where the page comes to rest is drawn afresh in any case.
    if (image && this.wide && this.shot?.follows && performance.now() - this.scrollAt < SETTLE_MS &&
      !intersects(image.getBoundingClientRect(), shifted(this.shot, scrollX, scrollY))) return;
    this.invalidate();
  };
  private scrolled = (event: Event) => {
    const target = event.target;
    if (target === document) {
      // The page itself moved: slide the picture along; it is taken again only when it runs out.
      const top = scrollY; if (top !== this.scrollTop) this.direction = Math.sign(top - this.scrollTop);
      this.scrollTop = top; this.scrollAt = performance.now();
      if (!this.settleTimer) this.settleTimer = window.setTimeout(this.settle, SETTLE_MS);
      this.schedule(); return;
    }
    // A list scrolling inside the page changes the picture only if it lies behind this bar.
    if (target instanceof Element) {
      if (!this.scene.shows(target)) return;
      if (this.shot && !intersects(target.getBoundingClientRect(), shifted(this.shot, scrollX, scrollY))) return;
    }
    this.invalidate();
  };
  /**
   * The page seems to have come to rest. That is decided in the next frame, after any scroll
   * step still waiting behind a busy moment has been heard; if it has, the exact picture for
   * this spot replaces the wide scrolling one.
   */
  private settle = () => {
    const wait = SETTLE_MS - (performance.now() - this.scrollAt);
    if (wait > 1) { this.settleTimer = window.setTimeout(this.settle, wait); return; }
    this.settleTimer = 0; this.settling = true; this.schedule();
  };
  /** The page behind the bar, or the bar itself, changed: take the picture again. */
  invalidate = () => { this.dirty = true; this.stale = true; this.schedule(); };
  /** The bar's own look changed (the selection is moving, a button is pressed): redraw it. */
  paint = () => { this.stale = true; this.schedule(); };
  private schedule() {
    // Nothing to draw on once every surface has lost its graphics context.
    if (this.disposed || this.frame || !this.surfaces.some(surface => surface.live)) return;
    // Behind the player nobody sees the bar, and drawing it there (a saved position changes the
    // page every 10 seconds) costs video frames. Closing the player changes the page once more,
    // and everything put off until then is drawn.
    if (document.querySelector('.player-modal[open]')) return;
    // `now` is when the frame began; scroll steps heard in this frame are stamped later than it.
    this.frame = requestAnimationFrame(now => {
      this.frame = 0; const r = this.root.getBoundingClientRect(), key = [r.x, r.y, r.width, r.height].join(',');
      if (key !== this.lastRect) { this.lastRect = key; this.dirty = true; this.stale = true; }
      const icons = this.stale || now < this.unsettledUntil, x = scrollX, y = scrollY;
      this.stale = false;
      if (this.settling) {
        this.settling = false;
        if (now - this.scrollAt < SETTLE_MS) { if (!this.settleTimer) this.settleTimer = window.setTimeout(this.settle, SETTLE_MS); }
        else { this.pinned = false; if (this.wide) this.dirty = true; }
      }
      try {
        const moved = !!this.shot && (x !== this.shot.scrollX || y !== this.shot.scrollY);
        if (this.dirty || !this.patch || !this.shot || (moved && !covers(this.shot, this.scene.region(), x, y))) {
          // A wide picture that lasted a single frame cost more than it saved: the page is
          // moving further each frame than the strip reaches. Go back to plain pictures.
          if (this.wide && !this.dirty && this.reuse < 2) this.pinned = true;
          this.reuse = 0;
          this.dirty = false; this.wide = !this.pinned && now - this.scrollAt < SETTLE_MS;
          const patch = this.patch = this.scene.capture(this.wide ? overscan(this.direction, y, document.documentElement.scrollHeight - innerHeight) : undefined);
          this.shot = { left: patch.left, top: patch.top, width: patch.width, height: patch.height, scrollX: x, scrollY: y, follows: this.wide && this.scene.follows };
          // Until this scroll ends, take the plain picture each frame, as cheaply as before.
          if (this.wide && !this.scene.follows) this.pinned = true;
          this.surfaces.forEach(surface => surface.upload(patch));
        }
        this.reuse++;
        const view: GlassPatch = { canvas: this.patch.canvas, ...shifted(this.shot, x, y) };
        this.surfaces.forEach(surface => surface.paint(view, icons));
      } catch { this.surfaces.forEach(surface => surface.destroy()); this.surfaces = []; }
    });
  }
  destroy() {
    this.disposed = true; cancelAnimationFrame(this.frame); window.clearTimeout(this.settleTimer); this.resize.disconnect(); this.watcher.disconnect(); this.scene.destroy();
    restyles.forEach(name => this.root.removeEventListener(name, this.restyled));
    window.removeEventListener('scroll', this.scrolled, true); window.removeEventListener('resize', this.invalidate);
    this.transparency.removeEventListener('change', this.preference); this.contrast.removeEventListener('change', this.preference);
    this.surfaces.forEach(surface => surface.destroy()); this.surfaces = []; this.icons.clear();
  }
}
