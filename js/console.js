/* MotionLab console (1.61) — a window into the running world: an
   event log (impacts, sleep/wake, emitter spawns, app system lines),
   live solver readouts, and since 1.73 a command line. The Impulse
   backend exposes counters no external engine can offer (wake-touch
   gate firings, pre-wake firings, sleep/wake tallies) via the 1.13.0
   observability surface (world.stats / world.onEvent); on the Matter
   backend those readouts show — and the log carries the app-level
   lines only.
 *
 * 1.63 (Ryan's field feedback): the drawer no longer restores its
 * open state (it "spread open by itself" and ate the lab view), all
 * timers and the engine-event subscription live only while it is
 * open (closed = zero cost), rendering is incremental (append-only
 * tail) instead of a full rebuild every flush, and stats refresh
 * at 1 Hz.
 *
 * 1.65 (Ryan's annotated screenshot): the drawer moves inside
 * #stage, so its left/right edges are pinned to the canvas area
 * between the two sidebars (neither sidebar is ever covered), its
 * top edge can be dragged to resize it (clamped to the floor and
 * ceiling Ryan marked on the shot), the dragged height is
 * remembered, and log lines trade their emoji prefixes for
 * coloured text tags per category.
 *
 * ConsoleLog is the DOM-free model (unit-tested); mountLabConsole
 * builds the drawer UI and the event-batching intake. Engine
 * events can arrive dozens of times per second (a pile falling
 * asleep), so sleep/wake/spawn events are batched over a short
 * window and summarized; impacts are already strongest-only per
 * substep from the engine and are capped per flush.
 *
 * 1.73 (Ryan approved the v1 he had deferred at 1.66): a command
 * line at the bottom of the drawer. Deliberately small — four
 * commands that only call the operations the toolbar and the
 * property panel already use, so nothing here reaches into engine
 * internals. parseConsoleCommand is the pure, DOM-free parser
 * (unit-tested); the app hands in the executor via deps.onCommand
 * and owns every world mutation. Command lines get their own
 * `cmd` category so they can be filtered like any other line. */

export class ConsoleLog {
  constructor(cap = 300) {
    this.cap = Math.max(1, cap | 0);
    this.lines = [];
    this.seq = 0;
    this.gen = 0; // bumped by clear() so renderers can resync
  }

  push(cat, text, step = null) {
    const line = { n: ++this.seq, cat, text, step };
    this.lines.push(line);
    if (this.lines.length > this.cap) this.lines.splice(0, this.lines.length - this.cap);
    return line;
  }

  clear() { this.lines = []; this.gen++; }

  view(filter = 'all') {
    return filter === 'all' ? this.lines : this.lines.filter((l) => l.cat === filter);
  }
}

/* Drawer height limits as fractions of the stage height (1.65).
 * Ryan marked both ends on his screenshot: the ceiling is the
 * cyan line he drew (console ≈40% of the screen at most) and the
 * floor is the bottom of his annotation text (≈15% at least) —
 * converted here to fractions of the stage, which is the
 * drawer's offset parent. */
export const CONSOLE_MIN_FRAC = 0.17;
export const CONSOLE_MAX_FRAC = 0.45;
export const CONSOLE_DEFAULT_FRAC = 0.36;

export function clampDrawerHeight(px, stagePx) {
  if (!stagePx || !(stagePx > 0)) return Math.max(0, Math.round(px) || 0);
  const lo = Math.max(96, Math.round(stagePx * CONSOLE_MIN_FRAC));
  const hi = Math.max(lo + 24, Math.round(stagePx * CONSOLE_MAX_FRAC));
  return Math.min(hi, Math.max(lo, Math.round(px)));
}

const CATEGORIES = [
  ['all', 'console.filterAll'],
  ['impact', 'console.filterImpact'],
  ['sleep', 'console.filterSleep'],
  ['spawn', 'console.filterSpawn'],
  ['system', 'console.filterSystem'],
  ['cmd', 'console.filterCmd'],
];

const TAG_KEYS = {
  impact: 'console.filterImpact',
  sleep: 'console.filterSleep',
  spawn: 'console.filterSpawn',
  system: 'console.filterSystem',
  cmd: 'console.filterCmd',
};

const STAT_FIELDS = [
  ['fps', 'console.statFps', () => null], // filled from deps.getFps
  ['steps', 'console.statSteps', (s) => s.steps],
  ['bodies', 'console.statBodies', (s) => s.bodies],
  ['sleeping', 'console.statSleeping', (s) => s.sleeping],
  ['contacts', 'console.statContacts', (s) => s.contacts],
  ['gateFirings', 'console.statGate', (s) => s.gateFirings],
  ['preWakeFirings', 'console.statPreWake', (s) => s.preWakeFirings],
  ['wakes', 'console.statWakes', (s) => s.wakes],
  ['sleeps', 'console.statSleeps', (s) => s.sleeps],
  ['spawns', 'console.statSpawns', (s) => s.spawns],
];

/* ---------------- command line parser (1.73) ----------------
 * Pure and DOM-free so run-tests.mjs can hammer it. Returns
 *   { cmd, args }            on success
 *   { error, params? }       on failure — `error` is an i18n key,
 *                            never a sentence, so no UI text is
 *                            hardcoded here.
 * Only the four v1 commands exist; anything else is an error. Numbers
 * go through Number() and must be finite (NaN / Infinity / missing all
 * fail). Coordinates are clamped to the stage here — not in the
 * executor — so the clamp is unit-testable. */

/* 1.74: the spawn box is the scene's INTERIOR, not the 0..W frame.
 * The default scene's walls sit at x = 20 and x = 1260 with width 40,
 * so their inner faces are at 40 / 1240; the ground's top is at 540.
 * The old clamp used 0..1280, which put the body's centre inside the
 * wall — the solver then ejected it THROUGH the wall and it fell out
 * of the world for good (`spawn ball 0 200` ended at y = 1596 and
 * still falling). The clamp now keeps the body's half-width clear of
 * the walls; the ground edge stays as it was (a body dropped on the
 * line is pushed out by the solver, which is harmless). */
export const CMD_STAGE_W = 1280;
export const CMD_STAGE_H = 540;
export const CMD_STAGE_MIN_X = 40;
export const CMD_STAGE_MAX_X = 1240;
export const CMD_DEFAULT_X = 640;
export const CMD_DEFAULT_Y = 200;
export const CMD_DEFAULT_RADIUS = 20;
export const CMD_DEFAULT_SIZE = 60;
/** Gravity is bounded by what the scene panel can show (±3); the command
 *  used to accept any finite number (1.74). Kept in sync with
 *  scene.js MAX_GRAVITY — run-tests.mjs asserts they match. */
export const CMD_MAX_GRAVITY = 3;
export const CMD_NAMES = ['help', 'spawn', 'gravity', 'bodies'];

/* Mirrors the five presets in app.js onGravityPreset (earth/moon/
 * jupiter/zero/side); 'zero' is expressed as gravity off, which is
 * what that preset does. */
export const GRAVITY_PRESETS = {
  earth: [0, 1],
  moon: [0, 0.17],
  jupiter: [0, 2.5],
  side: [1, 0],
};

const clampTo = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/** Centre x for a spawn, keeping a body of half-width `half` clear of
 *  both walls. A body too wide for the interior is centred instead of
 *  being pushed into a wall it cannot clear (1.74). */
function clampSpawnX(vals, half) {
  const want = vals.length >= 1 ? vals[0] : CMD_DEFAULT_X;
  const lo = CMD_STAGE_MIN_X + half;
  const hi = CMD_STAGE_MAX_X - half;
  if (hi < lo) return (CMD_STAGE_MIN_X + CMD_STAGE_MAX_X) / 2;
  return clampTo(want, lo, hi);
}

/** Number() or null — '' and non-finite values are rejected. */
function toNumber(tok) {
  const v = Number(tok);
  return Number.isFinite(v) ? v : null;
}

export function parseConsoleCommand(text) {
  const raw = typeof text === 'string' ? text.trim() : '';
  if (!raw) return { error: 'console.errEmpty' };
  const tokens = raw.split(/\s+/);
  const cmd = tokens[0].toLowerCase();
  const rest = tokens.slice(1);

  if (cmd === 'help' || cmd === 'bodies') {
    if (rest.length) return { error: 'console.errTooMany', params: { cmd } };
    return { cmd, args: {} };
  }

  if (cmd === 'spawn') {
    if (!rest.length) return { error: 'console.errArgs', params: { cmd } };
    const kind = rest[0].toLowerCase();
    if (kind !== 'ball' && kind !== 'box') {
      return { error: 'console.errSpawnKind', params: { kind: rest[0] } };
    }
    const nums = rest.slice(1);
    if (nums.length > (kind === 'ball' ? 3 : 4)) return { error: 'console.errTooMany', params: { cmd } };
    const vals = [];
    for (const tok of nums) {
      const v = toNumber(tok);
      if (v === null) return { error: 'console.errNumber', params: { value: tok } };
      vals.push(v);
    }
    // Coordinates default to the stage centre-top (640, 200); one
    // coordinate keeps the other default. The x clamp is size-aware so
    // the body never starts inside a wall (1.74) — see clampSpawnX.
    if (kind === 'ball') {
      const radius = vals.length >= 3 ? vals[2] : CMD_DEFAULT_RADIUS;
      if (radius < 1) return { error: 'console.errSize' };
      const x = clampSpawnX(vals, radius);
      const y = vals.length >= 2 ? clampTo(vals[1], 0, CMD_STAGE_H) : CMD_DEFAULT_Y;
      return { cmd, args: { kind, x, y, radius } };
    }
    // A single size makes a square; the default is 60x60.
    const w = vals.length >= 3 ? vals[2] : CMD_DEFAULT_SIZE;
    const h = vals.length >= 4 ? vals[3] : w;
    if (w < 1 || h < 1) return { error: 'console.errSize' };
    const x = clampSpawnX(vals, w / 2);
    const y = vals.length >= 2 ? clampTo(vals[1], 0, CMD_STAGE_H) : CMD_DEFAULT_Y;
    return { cmd, args: { kind, x, y, width: w, height: h } };
  }

  if (cmd === 'gravity') {
    if (!rest.length) return { error: 'console.errArgs', params: { cmd } };
    // 1.74: a keyword is checked before the vector branch, so `gravity off
    // extra` reports "too many arguments" instead of "off is not a
    // number" — the old order sent the user hunting the wrong mistake.
    const key = rest[0].toLowerCase();
    if (key === 'off' || key === 'zero' || GRAVITY_PRESETS[key]) {
      if (rest.length > 1) return { error: 'console.errTooMany', params: { cmd } };
      if (key === 'off' || key === 'zero') return { cmd, args: { mode: 'off' } };
      const preset = GRAVITY_PRESETS[key];
      return { cmd, args: { mode: 'preset', preset: key, x: preset[0], y: preset[1] } };
    }
    if (rest.length === 2) {
      const x = toNumber(rest[0]);
      if (x === null) return { error: 'console.errNumber', params: { value: rest[0] } };
      const y = toNumber(rest[1]);
      if (y === null) return { error: 'console.errNumber', params: { value: rest[1] } };
      // 1.74: gravity is clamped to the scene panel's range (±3). The
      // command used to accept 1e9, which threw every body out of the
      // world in a few frames and left a value the panel cannot show.
      return { cmd, args: { mode: 'vector', x: clampTo(x, -CMD_MAX_GRAVITY, CMD_MAX_GRAVITY), y: clampTo(y, -CMD_MAX_GRAVITY, CMD_MAX_GRAVITY) } };
    }
    if (rest.length === 1) return { error: 'console.errGravityArg', params: { value: rest[0] } };
    return { error: 'console.errTooMany', params: { cmd } };
  }

  return { error: 'console.errUnknown', params: { cmd: tokens[0] } };
}

/** Mount the console drawer into `section` (an element with the
 *  static skeleton from index.html). deps: { world(): PhysicsWorld,
 *  getFps(): string, t(key, params?): string,
 *  onToggle?(open): called after the drawer opens/closes so the app
 *  can subscribe/unsubscribe the engine event stream (1.63),
 *  onCommand?(parsed): runs a parsed command (1.73), returns
 *  { key, params? } to log or { error, params? } — every world
 *  mutation lives in the app, not here } */
export function mountLabConsole(section, deps) {
  const { t } = deps;
  const log = new ConsoleLog(300);
  let filter = 'all';
  let open = false;
  let dirty = true;
  let renderedFilter = null;
  let renderedSeq = 0;
  let renderedGen = -1;
  let statsTimer = null;
  let flushTimer = null;

  const logEl = section.querySelector('#consoleLog');
  const statsEl = section.querySelector('#consoleStats');
  const chipsEl = section.querySelector('#consoleChips');

  // --- filter chips ---
  const chipBtns = new Map();
  for (const [cat, key] of CATEGORIES) {
    const b = document.createElement('button');
    b.className = 'console-chip' + (cat === filter ? ' active' : '');
    b.textContent = t(key);
    b.addEventListener('click', () => {
      filter = cat;
      for (const [c, btn] of chipBtns) btn.classList.toggle('active', c === cat);
      dirty = true;
      render();
    });
    chipsEl.appendChild(b);
    chipBtns.set(cat, b);
  }

  // --- stats row ---
  const statVals = new Map();
  for (const [field, key] of STAT_FIELDS) {
    const wrap = document.createElement('span');
    wrap.className = 'console-stat';
    const lab = document.createElement('span');
    lab.className = 'console-stat-label';
    lab.textContent = t(key);
    const val = document.createElement('strong');
    val.textContent = '—';
    wrap.appendChild(lab);
    wrap.appendChild(val);
    statsEl.appendChild(wrap);
    statVals.set(field, val);
  }

  function makeLine(l) {
    const div = document.createElement('div');
    div.className = 'console-line cat-' + l.cat;
    const step = document.createElement('span');
    step.className = 'console-step';
    step.textContent = l.step === null ? '' : '#' + l.step;
    div.appendChild(step);
    // 1.65: a coloured text tag names the type (Ryan: the emoji
    // prefixes rendered ugly) — colour lives on the tag only.
    const tag = document.createElement('span');
    tag.className = 'console-tag';
    tag.textContent = t(TAG_KEYS[l.cat] || 'console.filterSystem');
    div.appendChild(tag);
    div.appendChild(document.createTextNode(l.text));
    return div;
  }

  const RENDER_CAP = 160;
  function render() {
    if (!open) return;
    const lines = log.view(filter);
    // Incremental append is safe: log pushes happen only inside
    // flush()/sys() (a handful per interval), so the last rendered
    // line can never be evicted from the 300-line model between
    // renders. Anything else (first render, filter change, clear)
    // falls back to a tail rebuild.
    const anchor = renderedSeq ? lines.findIndex((l) => l.n === renderedSeq) : -1;
    if (filter === renderedFilter && log.gen === renderedGen && anchor >= 0) {
      if (lines.length > anchor + 1) {
        const frag = document.createDocumentFragment();
        for (let i = anchor + 1; i < lines.length; i++) frag.appendChild(makeLine(lines[i]));
        logEl.appendChild(frag);
        while (logEl.childElementCount > RENDER_CAP) logEl.removeChild(logEl.firstChild);
        renderedSeq = lines[lines.length - 1].n;
      }
    } else {
      logEl.innerHTML = '';
      const tail = lines.slice(-RENDER_CAP);
      const frag = document.createDocumentFragment();
      for (const l of tail) frag.appendChild(makeLine(l));
      logEl.appendChild(frag);
      renderedSeq = tail.length ? tail[tail.length - 1].n : 0;
      renderedFilter = filter;
      renderedGen = log.gen;
    }
    logEl.scrollTop = logEl.scrollHeight;
    dirty = false;
  }

  function refreshStats() {
    if (!open) return;
    let s = null;
    try { s = deps.world().stats; } catch { s = null; }
    for (const [field, , pick] of STAT_FIELDS) {
      const el = statVals.get(field);
      if (!el) continue;
      if (field === 'fps') { el.textContent = deps.getFps() || '—'; continue; }
      const v = s ? pick(s) : null;
      el.textContent = v === null || v === undefined ? '—' : String(v);
    }
  }

  // --- batched engine-event intake ---
  const pending = { sleep: [], wake: [], spawn: [], impact: [] };
  function flush() {
    let changed = false;
    const take = (arr, n) => arr.splice(0, Math.min(n, arr.length));
    for (const ev of take(pending.impact, 3)) {
      log.push('impact', t('console.msgImpact', { a: ev.a || '?', b: ev.b || '?', v: ev.speed.toFixed(1) }), ev.step);
      changed = true;
    }
    if (pending.impact.length) {
      log.push('impact', t('console.msgMoreImpacts', { n: pending.impact.length }));
      pending.impact.length = 0;
      changed = true;
    }
    if (pending.sleep.length) {
      const items = pending.sleep.splice(0);
      if (items.length === 1) log.push('sleep', t('console.msgSleptOne', { label: items[0].label || items[0].id }), items[0].step);
      else log.push('sleep', t('console.msgSleptMany', { n: items.length, label: items[0].label || items[0].id }), items[items.length - 1].step);
      changed = true;
    }
    if (pending.wake.length) {
      const items = pending.wake.splice(0);
      if (items.length === 1) log.push('sleep', t('console.msgWokeOne', { label: items[0].label || items[0].id }), items[0].step);
      else log.push('sleep', t('console.msgWokeMany', { n: items.length, label: items[0].label || items[0].id }), items[items.length - 1].step);
      changed = true;
    }
    if (pending.spawn.length) {
      const items = pending.spawn.splice(0);
      log.push('spawn', t('console.msgSpawned', { n: items.length }), items[items.length - 1].step);
      changed = true;
    }
    if (changed) { dirty = true; render(); }
  }

  function ingest(ev) {
    if (!ev || typeof ev.type !== 'string') return;
    const arr = pending[ev.type];
    if (!arr) return;
    arr.push(ev);
    if (arr.length > 300) arr.splice(0, arr.length - 300); // bound memory between flushes
  }

  function sys(text) {
    log.push('system', text);
    dirty = true;
    render();
  }

  // --- command line (1.73) ---
  // The input row lives at the bottom of the drawer (index.html). The
  // drawer stays the only console surface: no toolbar button was added.
  const inputEl = section.querySelector('#consoleInput');
  const commandHistory = [];
  const HISTORY_MAX = 50;
  let histIdx = -1;      // -1 = editing a fresh line
  let histDraft = '';    // stashed text, restored when arrowing past the newest entry

  /** Run one raw command line: echo it, parse it, execute it through
   *  deps.onCommand, and log the outcome — always as `cmd` lines. Never
   *  throws: a bad command is a log line, not an exception. */
  function runCommand(text) {
    const raw = String(text == null ? '' : text).trim();
    if (!raw) return null;
    log.push('cmd', '> ' + raw);
    const parsed = parseConsoleCommand(raw);
    if (!parsed.error && parsed.cmd === 'help') {
      // help is pure presentation over the command set this module
      // owns, so it is answered here instead of in the app.
      log.push('cmd', t('console.helpTitle'));
      for (const key of ['console.helpHelp', 'console.helpSpawn', 'console.helpGravity', 'console.helpBodies']) {
        log.push('cmd', t(key));
      }
    } else {
      let out;
      if (parsed.error) {
        out = parsed;
      } else if (!deps.onCommand) {
        out = { error: 'console.errFailed', params: { err: '—' } };
      } else {
        try {
          out = deps.onCommand(parsed) || {};
        } catch (err) {
          out = { error: 'console.errFailed', params: { err: String((err && err.message) || err) } };
        }
      }
      log.push('cmd', t(out.error || out.key, out.params || {}));
    }
    dirty = true;
    render();
    return parsed;
  }

  if (inputEl) {
    inputEl.addEventListener('input', () => { histIdx = -1; });
    inputEl.addEventListener('keydown', (e) => {
      const caretToEnd = () => { try { inputEl.setSelectionRange(inputEl.value.length, inputEl.value.length); } catch { /* no caret */ } };
      if (e.key === 'Enter') {
        e.preventDefault();
        const text = inputEl.value;
        inputEl.value = '';
        histIdx = -1;
        histDraft = '';
        if (!text.trim()) return;
        commandHistory.push(text.trim());
        if (commandHistory.length > HISTORY_MAX) commandHistory.shift();
        runCommand(text);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        if (!commandHistory.length) return;
        if (histIdx === -1) { histDraft = inputEl.value; histIdx = commandHistory.length; }
        histIdx = Math.max(0, histIdx - 1);
        inputEl.value = commandHistory[histIdx];
        caretToEnd();
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        if (histIdx === -1) return;
        histIdx++;
        if (histIdx >= commandHistory.length) { histIdx = -1; inputEl.value = histDraft; }
        else inputEl.value = commandHistory[histIdx];
        caretToEnd();
      }
    });
  }

  // --- drag-to-resize (1.65): top-edge handle, vertical only.
  // Left/right stay pinned to the stage edges by CSS. The height
  // fraction (not the open state) is remembered between sessions.
  const HEIGHT_KEY = 'motionlab.consoleh.v1';
  let heightFrac = CONSOLE_DEFAULT_FRAC;
  try {
    const v = parseFloat(localStorage.getItem(HEIGHT_KEY));
    if (Number.isFinite(v)) heightFrac = Math.min(CONSOLE_MAX_FRAC, Math.max(CONSOLE_MIN_FRAC, v));
  } catch { /* storage unavailable */ }
  const stageH = () => (section.offsetParent && section.offsetParent.clientHeight) || window.innerHeight || 0;
  function applyHeight() {
    const sh = stageH();
    if (sh > 0) section.style.height = clampDrawerHeight(sh * heightFrac, sh) + 'px';
  }
  const resizeHandle = section.querySelector('#consoleResize');
  if (resizeHandle) {
    let drag = null;
    resizeHandle.addEventListener('pointerdown', (e) => {
      drag = { y: e.clientY, h: section.getBoundingClientRect().height || stageH() * heightFrac };
      resizeHandle.classList.add('dragging');
      try { resizeHandle.setPointerCapture(e.pointerId); } catch { /* older engines */ }
      e.preventDefault();
    });
    resizeHandle.addEventListener('pointermove', (e) => {
      if (!drag) return;
      const sh = stageH();
      if (!sh) return;
      const px = clampDrawerHeight(drag.h + (drag.y - e.clientY), sh);
      section.style.height = px + 'px';
      heightFrac = px / sh;
    });
    const endDrag = () => {
      if (!drag) return;
      drag = null;
      resizeHandle.classList.remove('dragging');
      try { localStorage.setItem(HEIGHT_KEY, String(heightFrac)); } catch { /* storage unavailable */ }
    };
    resizeHandle.addEventListener('pointerup', endDrag);
    resizeHandle.addEventListener('pointercancel', endDrag);
  }
  window.addEventListener('resize', () => { if (open) applyHeight(); });

  function setOpen(v) {
    open = !!v;
    section.hidden = !open;
    if (open) {
      applyHeight();
      flush();
      render();
      refreshStats();
      if (!statsTimer) statsTimer = setInterval(refreshStats, 1000);
      if (!flushTimer) flushTimer = setInterval(flush, 500);
    } else {
      if (statsTimer) { clearInterval(statsTimer); statsTimer = null; }
      if (flushTimer) { clearInterval(flushTimer); flushTimer = null; }
    }
    if (deps.onToggle) { try { deps.onToggle(open); } catch { /* the app's binding must not break the drawer */ } }
  }

  // 1.63: no timers run while the drawer is closed (see setOpen).

  section.querySelector('#consoleClear').addEventListener('click', () => { log.clear(); dirty = true; render(); });
  section.querySelector('#consoleClose').addEventListener('click', () => setOpen(false));

  // 1.63: the drawer always starts closed — 1.61 persisted the open
  // state and restored it on every lab entry. Drop any stale key.
  try { localStorage.removeItem('motionlab.console.v1'); } catch { /* storage unavailable */ }

  return {
    log,
    ingest,
    sys,
    setOpen,
    toggle: () => setOpen(!open),
    isOpen: () => open,
    render: () => { dirty = true; render(); },
    runCommand,
    commandHistory,
  };
}
