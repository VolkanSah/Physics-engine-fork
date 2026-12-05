/* render.js — custom canvas renderer + camera.
   Draws the fine grid, bodies (flat scientific style), selection highlight and
   optional velocity vectors. No DOM rebuilding: one canvas, redrawn per frame. */

import { getLang } from './i18n.js';

export class Camera {
  constructor() { this.x = 0; this.y = 0; this.zoom = 1; }
  worldToScreen(wx, wy, view) { return { x: (wx - this.x) * this.zoom + view.w / 2, y: (wy - this.y) * this.zoom + view.h / 2 }; }
  screenToWorld(sx, sy, view) { return { x: (sx - view.w / 2) / this.zoom + this.x, y: (sy - view.h / 2) / this.zoom + this.y }; }
  /** Frame the default world area (0..1280 x 0..620) inside the view. */
  fit(view) {
    const zw = view.w / 1340, zh = view.h / 700;
    this.zoom = Math.max(0.3, Math.min(zw, zh));
    this.x = 640; this.y = 300;
  }
  clampZoom() { this.zoom = Math.max(0.2, Math.min(3.5, this.zoom)); }
  /** Anchored zoom (1.74): keep the world point that sits under the
   *  screen point (sx0, sy0) and put it back under (sx1, sy1) after
   *  zooming to `nextZoom` (clamped like clampZoom). The wheel passes
   *  the same point twice — the world under the cursor must not move.
   *  The pinch passes the old and the new finger centre, so the content
   *  follows the fingers instead of sliding away from them. */
  zoomAnchored(nextZoom, sx0, sy0, sx1, sy1, view) {
    const z = Math.max(0.2, Math.min(3.5, nextZoom));
    if (!(z > 0) || !(this.zoom > 0) || !view) return;
    const wx = (sx0 - view.w / 2) / this.zoom + this.x;
    const wy = (sy0 - view.h / 2) / this.zoom + this.y;
    this.zoom = z;
    this.x = wx - (sx1 - view.w / 2) / z;
    this.y = wy - (sy1 - view.h / 2) / z;
  }
}

const COLORS = {
  dynamic: '#ffffff', dynamicEdge: '#3c4046',
  circle: '#eef4fa', polygon: '#f2f2f3',
  static: '#e9e9ec', staticEdge: '#9a9da3',
  bound: '#dedee2', boundEdge: '#a7aab0',
  accent: '#2f6db3', danger: '#b3402f',
};

export class Renderer {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.camera = new Camera();
    this.dpr = Math.min(2, window.devicePixelRatio || 1);
    this.view = { w: 0, h: 0 };
    this.trails = new Map();   // dataId -> [{x,y}...] recent centre positions
    this._segs = [];           // reusable constraint-segment buffer (no per-frame alloc)
    this._alive = new Set();   // reusable set for trail bookkeeping
    this._frameBodies = [];    // reusable per-frame body list (no copy-out per frame)
    // Static-layer offscreen cache (1.33): static bodies are baked
    // into a viewport-sized canvas once and blitted per frame; the
    // bake is keyed by a signature of camera + view + every static
    // body's pose/appearance, so ANY change (scene edit, undo, import,
    // a static drag in progress) re-bakes automatically.
    this._staticCache = null;  // HTMLCanvasElement | null
    this._staticCtx = null;
    this._staticSig = '';
    this._cacheOff = false;    // set when no 2d context is available (test stubs)
    // Backdrop cache (1.35): the background fill + grid only change
    // with the camera, yet were redrawn every frame (~240 path calls
    // on a full view). Same trick as the static layer: bake once,
    // blit per frame, signature-keyed on camera + view + grid flag.
    this._backdropCache = null;
    this._backdropCtx = null;
    this._backdropSig = '';
    // Gesture-aware caching (1.38): each cache remembers the camera
    // it was baked with. While the camera is still moving, the baked
    // bitmap is drawn with a corrective screen-space transform
    // instead of re-baking every frame (a pinch used to cost MORE
    // than no cache at all: full rebake + blit per frame). The exact
    // bake happens on the first frame the camera holds still.
    this._staticBake = null;   // {x, y, zoom, w, h, dpr, sig}
    this._backdropBake = null; // {x, y, zoom, w, h, dpr, sig}
    this._lastCam = null;      // previous frame's camera {x, y, zoom}
  }

  clearTrails() { this.trails.clear(); }

  resize() {
    const r = this.canvas.getBoundingClientRect();
    this.view = { w: Math.max(50, r.width), h: Math.max(50, r.height) };
    this.canvas.width = Math.round(this.view.w * this.dpr);
    this.canvas.height = Math.round(this.view.h * this.dpr);
  }

  draw(world, opts) {
    const { ctx, view, camera } = this;
    const { selectedId = null, selectedFluidId = null, selectedWindId = null, selectedHingeId = null, selectedSpringId = null, selectedEmitterId = null, hinges = null, showGrid = true, showVectors = false, showTrails = false, preview = null, dragPoint = null, springPreview = null, blast = null, goalZone = null, goalTarget = null } = opts;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    if (this._cacheOff || !this._blitBackdrop(showGrid)) {
      ctx.fillStyle = '#fafafa';
      ctx.fillRect(0, 0, view.w, view.h);
      if (showGrid) this._grid();
    }
    ctx.save();
    ctx.translate(view.w / 2, view.h / 2);
    ctx.scale(camera.zoom, camera.zoom);
    ctx.translate(-camera.x, -camera.y);
    ctx.lineJoin = 'round';

    // fluid regions sit behind everything else (drawn first, under bodies)
    const flowOf = typeof world.fluidFlow === 'function' ? (f) => world.fluidFlow(f.id) : () => null;
    if (typeof world.forEachFluid === 'function') {
      world.forEachFluid((f) => this._fluid(f, f.id === selectedFluidId, flowOf(f)));
    } else if (typeof world.fluids === 'function') {
      for (const f of world.fluids()) this._fluid(f, f.id === selectedFluidId, flowOf(f));
    }
    // wind regions share the back layer (above fluids, still under bodies)
    if (typeof world.forEachWind === 'function') {
      world.forEachWind((w) => this._wind(w, w.id === selectedWindId));
    } else if (typeof world.winds === 'function') {
      for (const w of world.winds()) this._wind(w, w.id === selectedWindId);
    }
    // challenge goal zone (1.50): dashed accent area under the bodies
    if (goalZone) {
      ctx.beginPath();
      ctx.rect(goalZone.x, goalZone.y, goalZone.w, goalZone.h);
      ctx.fillStyle = goalZone.won ? 'rgba(29,122,53,0.13)' : 'rgba(47,109,179,0.07)';
      ctx.fill();
      ctx.strokeStyle = goalZone.won ? '#1d7a35' : COLORS.accent;
      ctx.lineWidth = 1.6 / camera.zoom;
      ctx.setLineDash([8 / camera.zoom, 6 / camera.zoom]);
      ctx.stroke();
      ctx.setLineDash([]);
    }
    // fetch the body list ONCE per frame into a reused array (allBodies()
    // copies; this allocates nothing and trails/vectors reuse the list)
    const bodies = this._frameBodies;
    bodies.length = 0;
    if (typeof world.forEachBody === 'function') world.forEachBody((b) => bodies.push(b));
    else for (const b of world.allBodies()) bodies.push(b);
    if (showTrails) this._trails(world, bodies);
    else if (this.trails.size) this.trails.clear();
    for (const seg of world.constraintSegments(this._segs)) this._spring(seg, seg.id === selectedSpringId);
    // viewport culling: skip bodies fully outside the visible world rect
    const tl = camera.screenToWorld(0, 0, view);
    const br = camera.screenToWorld(view.w, view.h, view);
    const pad = 40;
    // static layer: blit the baked cache (re-baked only when its
    // signature changes); the SELECTED static is drawn live on top so
    // its accent stroke is exact.
    const useCache = !this._cacheOff && this._blitStatics(world, bodies, tl, br, pad);
    for (const body of bodies) {
      const b = body.bounds;
      if (b.max.x < tl.x - pad || b.min.x > br.x + pad || b.max.y < tl.y - pad || b.min.y > br.y + pad) continue;
      if (body.isStatic && useCache && world.dataIdOf(body) !== selectedId) continue;
      this._body(body, world, selectedId);
    }
    if (blast) {
      // expanding shockwave ring (blast.age in seconds, drawn for ~0.35s)
      const t = Math.min(1, blast.age / 0.35);
      ctx.beginPath();
      ctx.arc(blast.x, blast.y, 20 + t * blast.radius, 0, Math.PI * 2);
      ctx.strokeStyle = `rgba(47,109,179,${(1 - t) * 0.55})`;
      ctx.lineWidth = 2.5 / camera.zoom;
      ctx.stroke();
    }
    if (goalTarget) {
      ctx.beginPath();
      ctx.arc(goalTarget.x, goalTarget.y, (goalTarget.r || 18) + 7, 0, Math.PI * 2);
      ctx.strokeStyle = 'rgba(47,109,179,0.65)';
      ctx.lineWidth = 1.6 / camera.zoom;
      ctx.setLineDash([4 / camera.zoom, 4 / camera.zoom]);
      ctx.stroke();
      ctx.setLineDash([]);
    }
    if (springPreview) {
      ctx.strokeStyle = COLORS.accent; ctx.lineWidth = 1.3 / camera.zoom;
      ctx.setLineDash([5 / camera.zoom, 4 / camera.zoom]);
      ctx.beginPath(); ctx.moveTo(springPreview.a.x, springPreview.a.y); ctx.lineTo(springPreview.b.x, springPreview.b.y); ctx.stroke();
      ctx.setLineDash([]);
      ctx.beginPath(); ctx.arc(springPreview.a.x, springPreview.a.y, 4 / camera.zoom, 0, Math.PI * 2);
      ctx.fillStyle = COLORS.accent; ctx.fill();
    }
    // hinge pins on top of bodies: a ring + centre dot; motorised hinges
    // get a second ring so they read as powered at a glance.
    if (hinges) for (const h of hinges) this._hinge(h, h.id === selectedHingeId);
    // emitters on top of bodies (1.56): a small nozzle glyph — under a
    // pile of spawned bodies it would be unfindable at the back layer.
    if (typeof world.forEachEmitter === 'function') {
      world.forEachEmitter((e) => this._emitter(e, e.id === selectedEmitterId));
    } else if (typeof world.emitters === 'function') {
      for (const e of world.emitters()) this._emitter(e, e.id === selectedEmitterId);
    }
    if (showVectors) for (const body of bodies) this._vector(body);
    if (dragPoint && world.dragging) {
      ctx.strokeStyle = COLORS.accent; ctx.lineWidth = 1.2 / camera.zoom;
      ctx.setLineDash([5 / camera.zoom, 4 / camera.zoom]);
      ctx.beginPath(); ctx.moveTo(dragPoint.bodyX, dragPoint.bodyY); ctx.lineTo(dragPoint.x, dragPoint.y); ctx.stroke();
      ctx.setLineDash([]);
    }
    if (preview) this._preview(preview);
    ctx.restore();
    this._lastCam = { x: camera.x, y: camera.y, zoom: camera.zoom };
  }

  /** Is the camera in a different place than last frame? */
  _camMoving() {
    const l = this._lastCam, c = this.camera;
    return !!l && (l.x !== c.x || l.y !== c.y || l.zoom !== c.zoom);
  }

  /** Draw a baked cache bitmap so it lines up with the CURRENT
   *  camera, given the camera it was baked with. The mapping between
   *  the two screen spaces is a uniform scale + translate:
   *  S1 = a*S0 + t with a = z1/z0 and t = z1*(c0 - c1) + (v/2)*(1 - a)
   *  per axis. Slight magnification blur while zooming is the price;
   *  the exact rebake lands when the camera settles. */
  _blitTransformed(cache, bake) {
    const { ctx, view, camera } = this;
    const a = camera.zoom / bake.zoom;
    const tx = camera.zoom * (bake.x - camera.x) + (view.w / 2) * (1 - a);
    const ty = camera.zoom * (bake.y - camera.y) + (view.h / 2) * (1 - a);
    ctx.save();
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.translate(tx, ty);
    ctx.scale(a, a);
    ctx.drawImage(cache, 0, 0, view.w, view.h);
    ctx.restore();
  }

  /** Can `bake` be reused (possibly transformed) for this frame? */
  _bakeReusable(bake, sig) {
    return !!bake && bake.sig === sig
      && bake.w === this.view.w && bake.h === this.view.h && bake.dpr === this.dpr;
  }

  _camMatchesBake(bake) {
    const c = this.camera;
    return bake.x === c.x && bake.y === c.y && bake.zoom === c.zoom;
  }

  /** Content signature of the static layer: each static body's id,
   *  pose, type, magnet and bound flag — accumulated as a cheap
   *  numeric hash (FNV-style). Camera/view/dpr are tracked separately
   *  in the bake record (1.38), so camera motion alone no longer
   *  invalidates the content. */
  _staticSignature(world, bodies) {
    let h = 2166136261 >>> 0;
    const mix = (n) => { h ^= (n | 0); h = Math.imul(h, 16777619) >>> 0; };
    for (const b of bodies) {
      if (!b.isStatic) continue;
      const id = String(world.dataIdOf(b));
      for (let i = 0; i < id.length; i++) mix(id.charCodeAt(i));
      mix((b.position.x * 2) | 0); mix((b.position.y * 2) | 0); mix((b.angle * 1000) | 0);
      // Size belongs in the signature too (1.55): resizing a static body
      // keeps its id/pose/type, so without the bounds extent + vertex
      // count the bake never invalidated and the static kept drawing at
      // its OLD size while physics already used the new one.
      mix(((b.bounds.max.x - b.bounds.min.x) * 2) | 0); mix(((b.bounds.max.y - b.bounds.min.y) * 2) | 0);
      mix(b.vertices ? b.vertices.length : 0);
      const t = String(world.typeOf(b));
      for (let i = 0; i < t.length; i++) mix(t.charCodeAt(i));
      mix(typeof world.magnetOf === 'function' ? world.magnetOf(b) : 0);
      mix(typeof world.isBound === 'function' && world.isBound(b) ? 1 : 0);
    }
    return h.toString(36);
  }

  /** Blit the static layer, re-baking when the signature changed.
   *  Returns false when caching is unavailable (caller then draws
   *  statics inline, exactly as before). */
  _blitStatics(world, bodies, tl, br, pad) {
    const { ctx, view, camera } = this;
    const sig = this._staticSignature(world, bodies);
    const bake = this._staticBake;
    if (this._bakeReusable(bake, sig)) {
      if (this._camMatchesBake(bake)) {
        ctx.save();
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.drawImage(this._staticCache, 0, 0);
        ctx.restore();
        return true;
      }
      if (this._camMoving()) {
        // camera still travelling: reuse the bitmap, transformed;
        // the exact rebake happens on the first settled frame.
        this._blitTransformed(this._staticCache, bake);
        return true;
      }
    }
    if (!bake || bake.sig !== sig || !this._camMatchesBake(bake)
      || bake.w !== view.w || bake.h !== view.h || bake.dpr !== this.dpr) {
      if (!this._staticCache) {
        try {
          this._staticCache = document.createElement('canvas');
          this._staticCtx = this._staticCache.getContext('2d');
        } catch { this._staticCache = null; this._staticCtx = null; }
        if (!this._staticCtx) { this._cacheOff = true; return false; }
      }
      const c = this._staticCache;
      const W = Math.max(1, Math.round(view.w * this.dpr)), H = Math.max(1, Math.round(view.h * this.dpr));
      if (c.width !== W || c.height !== H) { c.width = W; c.height = H; }
      const cc = this._staticCtx;
      cc.setTransform(1, 0, 0, 1, 0, 0);
      cc.clearRect(0, 0, W, H);
      cc.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
      cc.translate(view.w / 2, view.h / 2);
      cc.scale(camera.zoom, camera.zoom);
      cc.translate(-camera.x, -camera.y);
      cc.lineJoin = 'round';
      const mainCtx = this.ctx;
      this.ctx = cc;
      for (const body of bodies) {
        if (!body.isStatic) continue;
        const b = body.bounds;
        if (b.max.x < tl.x - pad || b.min.x > br.x + pad || b.max.y < tl.y - pad || b.min.y > br.y + pad) continue;
        this._body(body, world, null);
      }
      this.ctx = mainCtx;
      this._staticSig = sig;
      this._staticBake = { x: camera.x, y: camera.y, zoom: camera.zoom, w: view.w, h: view.h, dpr: this.dpr, sig };
    }
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.drawImage(this._staticCache, 0, 0);
    ctx.restore();
    return true;
  }

  /** Content signature of the backdrop: only the grid flag. The
   *  grid pattern itself is a function of the camera, which the bake
   *  record tracks separately (1.38) — under the corrective transform
   *  the baked grid still lands on the right world lines. */
  _backdropSignature(showGrid) {
    return showGrid ? 'grid' : 'plain';
  }

  /** Blit the backdrop (bg fill + grid), re-baking when its signature
   *  changed. Returns false when caching is unavailable (caller then
   *  draws the fill + grid inline, exactly as before). */
  _blitBackdrop(showGrid) {
    const { ctx, view, camera } = this;
    const sig = this._backdropSignature(showGrid);
    const bake = this._backdropBake;
    if (this._bakeReusable(bake, sig)) {
      if (this._camMatchesBake(bake)) {
        ctx.save();
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.drawImage(this._backdropCache, 0, 0);
        ctx.restore();
        return true;
      }
      if (this._camMoving()) {
        // cover the strips the transformed bitmap cannot reach with
        // the plain background colour, then blit it transformed.
        ctx.save();
        ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
        ctx.fillStyle = '#fafafa';
        ctx.fillRect(0, 0, view.w, view.h);
        ctx.restore();
        this._blitTransformed(this._backdropCache, bake);
        return true;
      }
    }
    if (!bake || bake.sig !== sig || !this._camMatchesBake(bake)
      || bake.w !== view.w || bake.h !== view.h || bake.dpr !== this.dpr) {
      if (!this._backdropCache) {
        try {
          this._backdropCache = document.createElement('canvas');
          this._backdropCtx = this._backdropCache.getContext('2d');
        } catch { this._backdropCache = null; this._backdropCtx = null; }
        if (!this._backdropCtx) { this._cacheOff = true; return false; }
      }
      const c = this._backdropCache;
      const W = Math.max(1, Math.round(view.w * this.dpr)), H = Math.max(1, Math.round(view.h * this.dpr));
      if (c.width !== W || c.height !== H) { c.width = W; c.height = H; }
      const cc = this._backdropCtx;
      cc.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
      cc.fillStyle = '#fafafa';
      cc.fillRect(0, 0, view.w, view.h);
      if (showGrid) {
        const mainCtx = this.ctx;
        this.ctx = cc;
        this._grid();
        this.ctx = mainCtx;
      }
      this._backdropSig = sig;
      this._backdropBake = { x: camera.x, y: camera.y, zoom: camera.zoom, w: view.w, h: view.h, dpr: this.dpr, sig };
    }
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.drawImage(this._backdropCache, 0, 0);
    ctx.restore();
    return true;
  }

  /** A hinge pin marker: outer ring (accent when selected), centre dot,
   *  and a direction tick for motorised hinges showing the spin sense. */
  _hinge(h, isSel) {
    const { ctx, camera } = this;
    const r = 7 / camera.zoom;
    ctx.beginPath(); ctx.arc(h.x, h.y, r, 0, Math.PI * 2);
    ctx.fillStyle = '#ffffff';
    ctx.fill();
    ctx.strokeStyle = isSel ? COLORS.accent : '#555f6b';
    ctx.lineWidth = (isSel ? 2.2 : 1.5) / camera.zoom;
    ctx.stroke();
    ctx.beginPath(); ctx.arc(h.x, h.y, 2.2 / camera.zoom, 0, Math.PI * 2);
    ctx.fillStyle = isSel ? COLORS.accent : '#555f6b';
    ctx.fill();
    if (h.motorSpeed) {
      // curved direction tick: a short arc outside the ring + arrowhead,
      // mirrored for counter-clockwise motors
      const dir = h.motorSpeed > 0 ? 1 : -1;
      const rr = r + 3.5 / camera.zoom;
      const a0 = -Math.PI / 2, a1 = a0 + dir * 1.9;
      ctx.beginPath(); ctx.arc(h.x, h.y, rr, Math.min(a0, a1), Math.max(a0, a1));
      ctx.strokeStyle = COLORS.accent;
      ctx.lineWidth = 1.4 / camera.zoom;
      ctx.stroke();
      const ex = h.x + rr * Math.cos(a1), ey = h.y + rr * Math.sin(a1);
      const tx = -Math.sin(a1) * dir, ty = Math.cos(a1) * dir;
      ctx.beginPath();
      ctx.moveTo(ex + tx * 4.5 / camera.zoom, ey + ty * 4.5 / camera.zoom);
      ctx.lineTo(ex - tx * 4.5 / camera.zoom + (ey - h.y) / rr * 3 / camera.zoom, ey - ty * 4.5 / camera.zoom - (ex - h.x) / rr * 3 / camera.zoom);
      ctx.lineTo(ex - tx * 4.5 / camera.zoom - (ey - h.y) / rr * 3 / camera.zoom, ey - ty * 4.5 / camera.zoom + (ex - h.x) / rr * 3 / camera.zoom);
      ctx.closePath();
      ctx.fillStyle = COLORS.accent;
      ctx.fill();
    }
  }

  /** A fluid (buoyancy) region: translucent fill, a firm surface line on the
   *  top edge, and a small caption so the region reads as water, not a box. */
  _fluid(f, isSel, flow) {
    const { ctx, camera } = this;
    const x = f.x - f.width / 2, y = f.y - f.height / 2;
    ctx.fillStyle = 'rgba(47,109,179,0.10)';
    ctx.fillRect(x, y, f.width, f.height);
    ctx.strokeStyle = isSel ? COLORS.accent : 'rgba(47,109,179,0.45)';
    ctx.lineWidth = (isSel ? 2 : 1.2) / Math.sqrt(camera.zoom);
    ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(x + f.width, y); ctx.stroke();
    ctx.strokeStyle = isSel ? COLORS.accent : 'rgba(47,109,179,0.25)';
    ctx.setLineDash([6 / camera.zoom, 5 / camera.zoom]);
    ctx.strokeRect(x, y, f.width, f.height);
    ctx.setLineDash([]);
    ctx.fillStyle = 'rgba(47,109,179,0.75)';
    ctx.font = `${12 / camera.zoom}px sans-serif`;
    ctx.fillText(getLang() === 'en' ? 'Fluid · Buoyancy' : '流体 Fluid · 浮力', x + 8 / camera.zoom, y + 16 / camera.zoom);
    // flow arrows (1.31): the EFFECTIVE flow — the region's own current
    // plus any wind-driven surface current — so wind blowing over
    // water is visible in the water itself.
    const ef = flow || { x: f.vx || 0, y: f.vy || 0 };
    const sp = Math.hypot(ef.x, ef.y);
    if (sp > 0.05) {
      const ux = ef.x / sp, uy = ef.y / sp;
      const len = Math.min(40, 12 + sp * 7);
      const cols = Math.max(1, Math.min(10, Math.floor(f.width / 130)));
      const rows = Math.max(1, Math.min(6, Math.floor(f.height / 70)));
      ctx.strokeStyle = 'rgba(47,109,179,0.5)';
      ctx.lineWidth = 1.3 / Math.sqrt(camera.zoom);
      ctx.beginPath();
      for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
        const cx2 = x + (c + 0.5) * (f.width / cols), cy2 = y + (r + 0.5) * (f.height / rows);
        const x1 = cx2 - ux * len / 2, y1 = cy2 - uy * len / 2;
        const x2 = cx2 + ux * len / 2, y2 = cy2 + uy * len / 2;
        ctx.moveTo(x1, y1); ctx.lineTo(x2, y2);
        ctx.moveTo(x2, y2); ctx.lineTo(x2 - (ux * 0.8 - uy * 0.45) * len * 0.32, y2 - (uy * 0.8 + ux * 0.45) * len * 0.32);
        ctx.moveTo(x2, y2); ctx.lineTo(x2 - (ux * 0.8 + uy * 0.45) * len * 0.32, y2 - (uy * 0.8 - ux * 0.45) * len * 0.32);
      }
      ctx.stroke();
    }
  }

  /** A wind region: pale slate fill, dashed outline, and flow arrows along
   *  the wind direction (arrow length grows with wind speed), plus a caption. */
  _wind(w, isSel) {
    const { ctx, camera } = this;
    const x = w.x - w.width / 2, y = w.y - w.height / 2;
    ctx.fillStyle = 'rgba(96,125,139,0.07)';
    ctx.fillRect(x, y, w.width, w.height);
    ctx.strokeStyle = isSel ? COLORS.accent : 'rgba(96,125,139,0.45)';
    ctx.lineWidth = (isSel ? 2 : 1.2) / Math.sqrt(camera.zoom);
    ctx.setLineDash([6 / camera.zoom, 5 / camera.zoom]);
    ctx.strokeRect(x, y, w.width, w.height);
    ctx.setLineDash([]);
    const sp = Math.hypot(w.vx, w.vy);
    if (sp > 0.1) {
      const ux = w.vx / sp, uy = w.vy / sp;
      const a = Math.atan2(uy, ux);
      const len = Math.min(46, 14 + sp * 6);
      const cols = Math.max(1, Math.min(12, Math.floor(w.width / 110)));
      const rows = Math.max(1, Math.min(8, Math.floor(w.height / 64)));
      ctx.strokeStyle = 'rgba(96,125,139,0.55)';
      ctx.lineWidth = 1.4 / Math.sqrt(camera.zoom);
      ctx.beginPath();
      for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
        const cx = x + (c + 0.5) * (w.width / cols), cy = y + (r + 0.5) * (w.height / rows);
        const x1 = cx - ux * len / 2, y1 = cy - uy * len / 2;
        const x2 = cx + ux * len / 2, y2 = cy + uy * len / 2;
        ctx.moveTo(x1, y1); ctx.lineTo(x2, y2);
        ctx.moveTo(x2, y2); ctx.lineTo(x2 - Math.cos(a - 0.45) * 6, y2 - Math.sin(a - 0.45) * 6);
        ctx.moveTo(x2, y2); ctx.lineTo(x2 - Math.cos(a + 0.45) * 6, y2 - Math.sin(a + 0.45) * 6);
      }
      ctx.stroke();
    }
    ctx.fillStyle = 'rgba(96,125,139,0.8)';
    ctx.font = `${12 / camera.zoom}px sans-serif`;
    ctx.fillText(getLang() === 'en' ? `Wind · (${w.vx}, ${w.vy})` : `风场 Wind · (${w.vx}, ${w.vy})`, x + 8 / camera.zoom, y + 16 / camera.zoom);
  }

  /** An emitter (1.56): a nozzle disc with a direction wedge and three
   *  seed dots along the launch direction; greyed when disabled. */
  _emitter(e, isSel) {
    const { ctx, camera } = this;
    const c = Math.cos(e.angle), s = Math.sin(e.angle);
    const px = -s, py = c; // perpendicular
    const off = e.enabled ? 1 : 0.45;
    ctx.save();
    if (isSel) {
      ctx.beginPath(); ctx.arc(e.x, e.y, 17, 0, Math.PI * 2);
      ctx.strokeStyle = COLORS.accent; ctx.lineWidth = 1.8 / Math.sqrt(camera.zoom);
      ctx.setLineDash([5 / camera.zoom, 4 / camera.zoom]); ctx.stroke(); ctx.setLineDash([]);
      // dashed aim line, one template-length long
      ctx.beginPath();
      ctx.moveTo(e.x + c * 14, e.y + s * 14);
      ctx.lineTo(e.x + c * (14 + e.size * 2 + e.speed * 3), e.y + s * (14 + e.size * 2 + e.speed * 3));
      ctx.strokeStyle = 'rgba(47,109,179,0.5)'; ctx.lineWidth = 1.2 / camera.zoom;
      ctx.setLineDash([4 / camera.zoom, 4 / camera.zoom]); ctx.stroke(); ctx.setLineDash([]);
    }
    // nozzle wedge (a short trapezoid pointing along the direction)
    ctx.beginPath();
    ctx.moveTo(e.x + px * 7 - c * 6, e.y + py * 7 - s * 6);
    ctx.lineTo(e.x + c * 12 + px * 4, e.y + s * 12 + py * 4);
    ctx.lineTo(e.x + c * 12 - px * 4, e.y + s * 12 - py * 4);
    ctx.lineTo(e.x - px * 7 - c * 6, e.y - py * 7 - s * 6);
    ctx.closePath();
    ctx.fillStyle = `rgba(60,64,70,${off})`;
    ctx.fill();
    ctx.strokeStyle = isSel ? COLORS.accent : `rgba(60,64,70,${off})`;
    ctx.lineWidth = 1.2 / Math.sqrt(camera.zoom);
    ctx.stroke();
    // base disc
    ctx.beginPath(); ctx.arc(e.x, e.y, 5.5, 0, Math.PI * 2);
    ctx.fillStyle = `rgba(238,240,242,${off})`; ctx.fill();
    ctx.strokeStyle = `rgba(60,64,70,${off})`; ctx.stroke();
    // seed dots along the direction
    ctx.fillStyle = `rgba(60,64,70,${off * 0.8})`;
    for (let i = 1; i <= 3; i++) {
      ctx.beginPath();
      ctx.arc(e.x + c * (16 + i * 7), e.y + s * (16 + i * 7), 1.8, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.fillStyle = `rgba(60,64,70,${off})`;
    ctx.font = `${11 / camera.zoom}px sans-serif`;
    ctx.fillText(getLang() === 'en' ? 'Emitter' : '发射器', e.x + 10 / camera.zoom, e.y - 10 / camera.zoom);
    ctx.restore();
  }

  _grid() {
    const { ctx, view, camera } = this;
    const tl = camera.screenToWorld(0, 0, view);
    const br = camera.screenToWorld(view.w, view.h, view);
    const minor = 25, major = 100;
    // arithmetic projection inline — no per-line object allocation
    const sx = (wx) => (wx - camera.x) * camera.zoom + view.w / 2;
    const sy = (wy) => (wy - camera.y) * camera.zoom + view.h / 2;
    const drawSet = (step, style, width) => {
      ctx.strokeStyle = style; ctx.lineWidth = width;
      ctx.beginPath();
      for (let x = Math.floor(tl.x / step) * step; x <= br.x; x += step) {
        const px = sx(x); ctx.moveTo(px, 0); ctx.lineTo(px, view.h);
      }
      for (let y = Math.floor(tl.y / step) * step; y <= br.y; y += step) {
        const py = sy(y); ctx.moveTo(0, py); ctx.lineTo(view.w, py);
      }
      ctx.stroke();
    };
    if (camera.zoom > 0.45) drawSet(minor, '#efeff1', 1);
    drawSet(major, '#e0e0e4', 1);
    // origin axes
    const ox = sx(0), oy = sy(0);
    ctx.strokeStyle = '#c9dcee'; ctx.lineWidth = 1;
    ctx.beginPath();
    if (oy >= 0 && oy <= view.h) { ctx.moveTo(0, oy); ctx.lineTo(view.w, oy); }
    if (ox >= 0 && ox <= view.w) { ctx.moveTo(ox, 0); ctx.lineTo(ox, view.h); }
    ctx.stroke();
  }

  _body(body, world, selectedId) {
    const { ctx, camera } = this;
    const type = world.typeOf(body);
    const dataId = world.dataIdOf(body);
    const verts = body.vertices;
    ctx.beginPath();
    if (verts && verts.length) {
      ctx.moveTo(verts[0].x, verts[0].y);
      for (let i = 1; i < verts.length; i++) ctx.lineTo(verts[i].x, verts[i].y);
    } else if (body.circleRadius > 0) {
      // backend contract is non-empty vertices for every body, but never
      // let one malformed body blank the whole canvas (1.42 lesson)
      ctx.arc(body.position.x, body.position.y, body.circleRadius, 0, Math.PI * 2);
    }
    ctx.closePath();
    const isSel = dataId === selectedId;
    if (body.isStatic) ctx.fillStyle = world.isBound(body) ? COLORS.bound : COLORS.static;
    else if (type === 'circle') ctx.fillStyle = COLORS.circle;
    else if (type === 'polygon') ctx.fillStyle = COLORS.polygon;
    else ctx.fillStyle = COLORS.dynamic;
    ctx.fill();
    ctx.strokeStyle = isSel ? COLORS.accent : (body.isStatic ? COLORS.staticEdge : COLORS.dynamicEdge);
    ctx.lineWidth = (isSel ? 2.2 : 1.3) / Math.sqrt(camera.zoom);
    ctx.stroke();
    // centre mark + orientation tick so rotation is visible
    ctx.beginPath();
    ctx.arc(body.position.x, body.position.y, 2.2 / Math.sqrt(camera.zoom), 0, Math.PI * 2);
    ctx.fillStyle = isSel ? COLORS.accent : '#8a8d93'; ctx.fill();
    if (type === 'circle' || type === 'polygon') {
      const r = body.circleRadius || 20;
      ctx.beginPath();
      ctx.moveTo(body.position.x, body.position.y);
      ctx.lineTo(body.position.x + Math.cos(body.angle) * r, body.position.y + Math.sin(body.angle) * r);
      ctx.strokeStyle = 'rgba(60,64,70,.45)'; ctx.lineWidth = 1 / Math.sqrt(camera.zoom); ctx.stroke();
    }
    if (isSel) {
      // selection bounding box
      const b = body.bounds;
      ctx.strokeStyle = COLORS.accent; ctx.lineWidth = 1 / camera.zoom;
      ctx.setLineDash([6 / camera.zoom, 4 / camera.zoom]);
      ctx.strokeRect(b.min.x - 4, b.min.y - 4, (b.max.x - b.min.x) + 8, (b.max.y - b.min.y) + 8);
      ctx.setLineDash([]);
    }
    // magnetic pole badge at the body's top-right bounds corner:
    // red N (positive) / blue S (negative)
    const mag = typeof world.magnetOf === 'function' ? world.magnetOf(body) : 0;
    if (mag !== 0) {
      const bx = body.bounds.max.x, by = body.bounds.min.y;
      const r = 7.5 / camera.zoom;
      ctx.beginPath(); ctx.arc(bx, by, r, 0, Math.PI * 2);
      ctx.fillStyle = mag > 0 ? COLORS.danger : COLORS.accent;
      ctx.fill();
      ctx.fillStyle = '#ffffff';
      ctx.font = `bold ${9 / camera.zoom}px sans-serif`;
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText(mag > 0 ? 'N' : 'S', bx, by + 0.5 / camera.zoom);
      ctx.textAlign = 'start'; ctx.textBaseline = 'alphabetic';
    }
  }

  /** Spring drawn as a coil zig-zag; near-rigid constraints (stiffness >= 0.9) as a straight rod. */
  _spring(seg, selected = false) {
    const { ctx, camera } = this;
    const { a, b, stiffness } = seg;
    ctx.strokeStyle = selected ? COLORS.accent : '#6d7278';
    ctx.lineWidth = (selected ? 2.4 : 1.4) / Math.sqrt(camera.zoom);
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    if (stiffness >= 0.9) {
      ctx.lineTo(b.x, b.y);
    } else {
      const dx = b.x - a.x, dy = b.y - a.y;
      const len = Math.hypot(dx, dy) || 1;
      const ux = dx / len, uy = dy / len, px = -uy, py = ux;
      const coils = Math.max(4, Math.min(16, Math.round(len / 14)));
      const amp = 6;
      for (let i = 1; i < coils; i++) {
        const t = i / coils;
        const off = (i % 2 === 0 ? -amp : amp) * Math.sin(Math.PI * Math.min(1, Math.max(0, (t - 0.06) / 0.88)));
        ctx.lineTo(a.x + dx * t + px * off, a.y + dy * t + py * off);
      }
      ctx.lineTo(b.x, b.y);
    }
    ctx.stroke();
    ctx.fillStyle = selected ? COLORS.accent : '#6d7278';
    const dotR = (selected ? 3.6 : 2.4) / Math.sqrt(camera.zoom);
    ctx.beginPath(); ctx.arc(a.x, a.y, dotR, 0, Math.PI * 2); ctx.fill();
    ctx.beginPath(); ctx.arc(b.x, b.y, dotR, 0, Math.PI * 2); ctx.fill();
  }

  _trails(world, bodies) {
    const { ctx } = this;
    const alive = this._alive;
    alive.clear();
    for (const body of bodies) {
      if (body.isStatic || body.isSleeping) { if (!body.isStatic) alive.add(world.dataIdOf(body)); continue; }
      const id = world.dataIdOf(body);
      alive.add(id);
      let tr = this.trails.get(id);
      if (!tr) { tr = []; this.trails.set(id, tr); }
      const last = tr[tr.length - 1];
      if (!last || Math.hypot(body.position.x - last.x, body.position.y - last.y) > 3) {
        tr.push({ x: body.position.x, y: body.position.y });
        if (tr.length > 110) tr.shift();
      }
      if (tr.length > 1) {
        ctx.strokeStyle = 'rgba(47,109,179,.4)'; ctx.lineWidth = 1.2; ctx.beginPath();
        ctx.moveTo(tr[0].x, tr[0].y);
        for (let i = 1; i < tr.length; i++) ctx.lineTo(tr[i].x, tr[i].y);
        ctx.stroke();
      }
    }
    for (const id of [...this.trails.keys()]) if (!alive.has(id)) this.trails.delete(id);
  }

  _vector(body) {
    if (body.isStatic) return;
    const { ctx } = this;
    const v = body.velocity;
    const mag = Math.hypot(v.x, v.y);
    if (mag < 0.4) return;
    const scale = 7;
    const x2 = body.position.x + v.x * scale, y2 = body.position.y + v.y * scale;
    ctx.strokeStyle = COLORS.accent; ctx.fillStyle = COLORS.accent; ctx.lineWidth = 1.4;
    ctx.beginPath(); ctx.moveTo(body.position.x, body.position.y); ctx.lineTo(x2, y2); ctx.stroke();
    const a = Math.atan2(v.y, v.x);
    ctx.beginPath();
    ctx.moveTo(x2, y2);
    ctx.lineTo(x2 - Math.cos(a - 0.42) * 7, y2 - Math.sin(a - 0.42) * 7);
    ctx.lineTo(x2 - Math.cos(a + 0.42) * 7, y2 - Math.sin(a + 0.42) * 7);
    ctx.closePath(); ctx.fill();
  }

  _preview(p) {
    const { ctx } = this;
    ctx.strokeStyle = COLORS.accent; ctx.fillStyle = 'rgba(47,109,179,.08)'; ctx.lineWidth = 1.4;
    ctx.setLineDash([6, 4]);
    ctx.beginPath();
    if (p.kind === 'circle' || p.kind === 'polygon') ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
    else if (p.kind === 'line') { ctx.moveTo(p.x1, p.y1); ctx.lineTo(p.x2, p.y2); }
    else ctx.rect(p.x - p.w / 2, p.y - p.h / 2, p.w, p.h);
    ctx.fill(); ctx.stroke(); ctx.setLineDash([]);
  }
}
