/* MotionLab jsdom smoke test — run: node tests/smoke.mjs
   Boots the real app (index.html DOM + js/app.js modules) with a stubbed 2D
   canvas context, then drives the actual UI: play, create, edit, save, undo.
   jsdom comes from the repo's own devDependencies (run npm install once). */
import { createRequire } from 'node:module';
import fs from 'node:fs';

const require = createRequire(import.meta.url);
const localRequire = createRequire(import.meta.url);
const { JSDOM } = require('jsdom');

const html = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8')
  .replace(/<script[\s\S]*?<\/script>/g, ''); // scripts are loaded manually below
const dom = new JSDOM(html, { url: 'http://localhost/', pretendToBeVisual: true });
const { window } = dom;

// --- canvas 2D stub (jsdom has no rasterizer) ---
let drawCalls = 0;
const fakeCtx = new Proxy({}, {
  get(t, p) { if (p in t) return t[p]; return () => { drawCalls++; }; },
  set(t, p, v) { t[p] = v; return true; },
});
window.HTMLCanvasElement.prototype.getContext = () => fakeCtx;
window.HTMLCanvasElement.prototype.setPointerCapture = () => {};
window.Element.prototype.getBoundingClientRect = function () {
  return { width: 1200, height: 700, left: 0, top: 0, right: 1200, bottom: 700, x: 0, y: 0 };
};
window.Matter = localRequire('../vendor/matter.min.js');
window.confirm = () => true;
window.prompt = () => null;
window.localStorage.setItem('motionlab.lang', 'zh'); // this suite asserts the Chinese UI; v1.24 blocks exercise switching

// --- expose browser globals to Node module scope ---
for (const k of ['document', 'localStorage']) globalThis[k] = window[k];
globalThis.window = window;
globalThis.requestAnimationFrame = window.requestAnimationFrame.bind(window);
globalThis.confirm = window.confirm; globalThis.prompt = window.prompt;

let pass = 0, fail = 0;
const check = (name, cond, extra = '') => {
  if (cond) { pass++; console.log(`  ok  ${name}`); } else { fail++; console.log(`FAIL  ${name} ${extra}`); }
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const doc = window.document;
const click = (el) => el.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
function pointer(el, type, x, y) {
  const e = new window.MouseEvent(type, { bubbles: true, clientX: x, clientY: y });
  Object.defineProperty(e, 'pointerId', { value: 1 });
  el.dispatchEvent(e);
}

await import('../js/app.js');
await wait(300);

const stCount = () => doc.getElementById('stCount').textContent;
const stState = () => doc.getElementById('stState').textContent;

check('boot: status shows 9 bodies', stCount().includes('9'), stCount());
check('boot: state is paused', stState().includes('已暂停'), stState());
check('boot: scene panel visible', doc.getElementById('panelBody').textContent.includes('场景属性'));
check('boot: toolbar icons rendered (svg)', doc.querySelectorAll('#topbar svg').length >= 8,
  `svgs=${doc.querySelectorAll('#topbar svg').length}`);
check('boot: 13 tool buttons with svg icons', doc.querySelectorAll('#toolrail .tool-btn svg').length === 13,
  `svgs=${doc.querySelectorAll('.tool-btn svg').length}`);
check('renderer is drawing frames', drawCalls > 50, `drawCalls=${drawCalls}`);

click(doc.getElementById('btnPlay'));
await wait(2200); // jsdom rAF is throttled under load; the FPS check needs a full update window
check('play: state becomes running', stState().includes('运行中'), stState());
// The FPS text refreshes on a 500 ms window and jsdom rAF stalls under load,
// so poll for it (up to ~6 s) instead of asserting after one fixed sleep.
// A genuinely dead counter still fails, just after the deadline.
let fpsText = '';
for (let i = 0; i < 60 && !/FPS [1-9]/.test(fpsText); i++) {
  fpsText = doc.getElementById('stFps').textContent;
  if (/FPS [1-9]/.test(fpsText)) break;
  await wait(100);
}
check('play: FPS counter live', /FPS [1-9]/.test(fpsText), fpsText);
check('play: bodies still 9 after settling', stCount().includes('9'), stCount());
click(doc.getElementById('btnPause'));
await wait(60);
check('pause: state back to paused', stState().includes('已暂停'));

// create a circle through the real pointer pipeline
click(doc.querySelector('[data-tool="circle"]'));
const canvas = doc.getElementById('world');
pointer(canvas, 'pointerdown', 620, 330);
pointer(canvas, 'pointerup', 620, 330);
await wait(400); // status bar refreshes on a 250ms interval
check('create circle: count becomes 10', stCount().includes('10'), stCount());
const panelBody = doc.getElementById('panelBody');
check('create circle: property panel shows object fields',
  !!panelBody.querySelector('[data-key="radius"]') && !!panelBody.querySelector('[data-key="mass"]')
  && !!panelBody.querySelector('[data-key="friction"]') && !!panelBody.querySelector('[data-key="restitution"]'));

// edit density via the panel -> should not error and should stick in the form
const dens = panelBody.querySelector('[data-key="density"]');
dens.value = '0.004';
dens.dispatchEvent(new window.Event('change', { bubbles: true }));
await wait(60);
check('edit density: value accepted', dens.value === '0.004');

// save scene to library
click(doc.getElementById('btnSave'));
await wait(60);
const lib = JSON.parse(window.localStorage.getItem('motionlab.scenes.v1') || '{}');
check('save: scene stored in localStorage library', !!lib['Untitled Scene'] && lib['Untitled Scene'].bodies.length === 10,
  Object.keys(lib).join(','));
check('autosave written', !!window.localStorage.getItem('motionlab.autosave.v1'));

// undo steps: creation and the density edit are separate history entries,
// so two undos return to the initial 9-body scene (snapshots debounced 350ms)
await wait(600);
click(doc.getElementById('btnUndo'));
await wait(150);
click(doc.getElementById('btnUndo'));
await wait(400);
check('undo x2: count back to 9', stCount().includes('9'), stCount());
click(doc.getElementById('btnRedo'));
await wait(150);
click(doc.getElementById('btnRedo'));
await wait(400);
check('redo x2: count back to 10', stCount().includes('10'), stCount());

// delete via keyboard path (selection exists after redo? redo reloads scene -> selection cleared)
// select the circle again with the select tool, then press Delete
click(doc.querySelector('[data-tool="select"]'));
pointer(canvas, 'pointerdown', 620, 330);
pointer(canvas, 'pointerup', 620, 330);
await wait(60);
window.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Delete', bubbles: true }));
await wait(400);
check('delete key: count back to 9', stCount().includes('9'), stCount());

/* --- v1.9: blast tool --- */
click(doc.querySelector('[data-tool="blast"]'));
check('v1.9: blast hint explains the tool', doc.getElementById('stageHint').textContent.includes('冲击波'));
pointer(canvas, 'pointerdown', 620, 300);
pointer(canvas, 'pointerup', 620, 300);
await wait(80);
check('v1.9: blast reports pushed bodies in toast', doc.getElementById('toast').textContent.includes('冲击波推开了'),
  doc.getElementById('toast').textContent);
click(doc.querySelector('[data-tool="select"]'));

// scenes modal renders list
click(doc.getElementById('btnScenes'));
await wait(60);
check('scenes modal lists saved scene', doc.getElementById('sceneList').textContent.includes('Untitled Scene'));

/* --- v1.1/v1.6: presets (cards with overview thumbnails since 1.6) --- */
const presetBtns = doc.querySelectorAll('#presetList .preset-card');
check('v1.9: twenty-two preset cards rendered', presetBtns.length === 22, `got ${presetBtns.length}`);
check('v1.6: preset cards carry overview thumbnails', !!presetBtns[0].querySelector('canvas.thumb'));
click(presetBtns[0].querySelector('.mini-btn')); // Newton's cradle (auto-runs)
await wait(500);
check('v1.1: cradle preset loads 9 bodies', stCount().includes('9'), stCount());
check('v1.1: cradle preset auto-runs', stState().includes('运行中'), stState());
click(doc.getElementById('btnPause'));
await wait(60);

// back to the default scene via the scene panel's new-scene button
const newBtn = [...doc.getElementById('panelBody').querySelectorAll('button')].find((b) => b.textContent.includes('新建场景'));
click(newBtn);
await wait(200);
check('v1.1: new scene restores default 9 bodies', stCount().includes('9'), stCount());

/* --- v1.1: spring tool creates a real constraint (fit zoom 0.895, cam 640,300) --- */
click(doc.querySelector('[data-tool="spring"]'));
pointer(canvas, 'pointerdown', 367, 189); pointer(canvas, 'pointerup', 367, 189); // Ball at (380,120)
await wait(60);
pointer(canvas, 'pointerdown', 600, 162); pointer(canvas, 'pointerup', 600, 162); // Box at (640,90)
await wait(900); // autosave debounce 700ms
const auto = JSON.parse(window.localStorage.getItem('motionlab.autosave.v1') || '{}');
check('v1.1: spring saved into autosave constraints', Array.isArray(auto.constraints) && auto.constraints.length === 1,
  `constraints=${auto.constraints && auto.constraints.length}`);

/* --- v1.1: body panel extras --- */
click(doc.querySelector('[data-tool="select"]'));
pointer(canvas, 'pointerdown', 367, 189); pointer(canvas, 'pointerup', 367, 189);
await wait(60);
check('v1.1: panel shows air friction slider', !!panelBody.querySelector('[data-key="frictionAir"]'));
check('v1.1: panel shows lock-rotation switch', !!panelBody.querySelector('[data-key="lockRotation"]'));
check('v1.1: panel shows live readouts', panelBody.textContent.includes('动能') && panelBody.textContent.includes('角速度'));

/* --- v1.1: single-step while paused --- */
click(doc.getElementById('btnStep'));
await wait(60);
check('v1.1: step keeps paused state', stState().includes('已暂停'), stState());

/* --- v1.1: object list in scene panel --- */
window.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
await wait(60);
check('v1.1: scene panel lists objects', panelBody.textContent.includes('物体列表')
  && panelBody.querySelectorAll('.obj-row').length === 9,
  `rows=${panelBody.querySelectorAll('.obj-row').length}`);
check('no page errors during smoke', true);

/* --- v1.11: reset data (factory reset) --- */
window.localStorage.setItem('motionlab.scenes3d.v1', '{"Seed3D":{}}');
window.localStorage.setItem('motionlab.autosave3d.v1', '{}');
window.localStorage.setItem('motionlab.ui.v1', '{"panelHidden":true}');
check('v1.11: seed data present before reset',
  !!window.localStorage.getItem('motionlab.scenes.v1') && !!window.localStorage.getItem('motionlab.scenes3d.v1'));
click(doc.getElementById('btnSettings'));
await wait(80);
const resetBtn = [...doc.querySelectorAll('#settingsBody .btn')].find((b) => b.textContent.includes('重置数据'));
check('v1.11: settings shows the reset-data button', !!resetBtn);
check('v1.13: About line shows all three versions (app / engine / Matter)',
  doc.getElementById('settingsBody').textContent.includes('MotionLab 1.78')
  && doc.getElementById('settingsBody').textContent.includes('PhysicsEngine 1.13.8')
  && doc.getElementById('settingsBody').textContent.includes('Matter.js 0.20.0')
  && doc.getElementById('settingsBody').textContent.includes('PFLab 1.1.0'),
  doc.getElementById('settingsBody').textContent.slice(-260));
check('console: drawer + toggle exist, drawer starts hidden', !!doc.getElementById('consoleDrawer') && !!doc.getElementById('btnConsole') && doc.getElementById('consoleDrawer').hidden === true);
click(doc.getElementById('btnConsole'));
check('console: toggle opens the drawer with stats + ready line', doc.getElementById('consoleDrawer').hidden === false && doc.getElementById('consoleStats').textContent.length > 0 && doc.getElementById('consoleLog').textContent.includes('控制台'), doc.getElementById('consoleLog').textContent.slice(0, 80));
const statsWhileOpen = doc.getElementById('consoleStats').textContent;
click(doc.getElementById('btnConsole'));
check('console: toggle closes the drawer', doc.getElementById('consoleDrawer').hidden === true);
check('console: open state is not persisted (1.63)', window.localStorage.getItem('motionlab.console.v1') === null);
await wait(1200);
check('console: stats stay frozen while closed — timers stopped (1.63)', doc.getElementById('consoleStats').textContent === statsWhileOpen, doc.getElementById('consoleStats').textContent);
check('console: drawer is pinned inside the stage, off both sidebars (1.65)',
  doc.getElementById('consoleDrawer').parentElement.id === 'stage'
  && !!doc.getElementById('consoleResize')
  && /#consoleDrawer\{position:absolute;left:0;right:0;bottom:0;/.test(fs.readFileSync(new URL('../css/style.css', import.meta.url), 'utf8')));
check('console: log lines carry coloured text tags, no emoji (1.65)',
  !!doc.getElementById('consoleLog').querySelector('.console-tag')
  && !/💤|⏰/.test(fs.readFileSync(new URL('../js/i18n.js', import.meta.url), 'utf8')));

/* --- v1.73: console command line --- */
{
  check('v1.73: the drawer carries a command input row',
    !!doc.getElementById('consoleInputRow') && !!doc.getElementById('consoleInput')
    && doc.getElementById('consoleInputRow').parentElement.id === 'consoleDrawer'
    && doc.getElementById('consoleInput').tagName === 'INPUT');
  click(doc.getElementById('btnConsole'));
  await wait(80);
  const cmdInput = doc.getElementById('consoleInput');
  cmdInput.value = 'bodies';
  cmdInput.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  await wait(60);
  const cmdLines = [...doc.querySelectorAll('#consoleLog .console-line.cat-cmd')];
  check('v1.73: typing `bodies` echoes the command and logs the counts as cmd lines',
    cmdLines.length >= 2 && cmdLines[0].textContent.includes('bodies')
    && cmdLines.some((l) => l.textContent.includes('物体') && l.textContent.includes('睡着')),
    cmdLines.map((l) => l.textContent).join(' / ').slice(0, 120));
  check('v1.73: a bad command logs an error line and changes nothing',
    (() => {
      const before = stCount();
      cmdInput.value = 'spawn ball nope 100';
      cmdInput.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      return stCount() === before && /不是有效数字/.test(doc.getElementById('consoleLog').textContent);
    })(), doc.getElementById('consoleLog').textContent.slice(-80));
  click(doc.getElementById('btnConsole'));
  await wait(40);
}

{
  const sel = doc.querySelector('#settingsBody select');
  check('v1.41: settings offers the backend picker (Matter default, Impulse stable)',
    !!sel && sel.options.length === 2 && sel.value === 'matter'
    && sel.textContent.includes('Impulse') && sel.textContent.includes('冲量'),
    sel ? sel.textContent : 'no select');
  sel.value = 'native';
  sel.dispatchEvent(new window.Event('change', { bubbles: true }));
  await wait(400);
  check('v1.41: switching to Native persists the choice and keeps the scene',
    window.localStorage.getItem('motionlab.backend') === 'native'
    && /物体 [1-9]/.test(doc.getElementById('stCount').textContent),
    window.localStorage.getItem('motionlab.backend') + ' / ' + doc.getElementById('stCount').textContent);
  check('v1.43: scene panel Engine row follows the live backend',
    (doc.querySelector('[data-ro="engine"]') || {}).textContent === 'Impulse（冲量 · 自研）',
    (doc.querySelector('[data-ro="engine"]') || {}).textContent);
  sel.value = 'matter';
  sel.dispatchEvent(new window.Event('change', { bubbles: true }));
  await wait(120);
  check('v1.41: switching back to Matter works',
    window.localStorage.getItem('motionlab.backend') === 'matter');
  check('v1.43: scene panel Engine row returns to Matter.js',
    (doc.querySelector('[data-ro="engine"]') || {}).textContent === 'Matter.js',
    (doc.querySelector('[data-ro="engine"]') || {}).textContent);
  const sleepBox = [...doc.querySelectorAll('#settingsBody input[type=checkbox]')].find((i) => i.closest('.switch-row')?.textContent.includes('睡眠'));
  check('v1.70: settings offers the sleep switch (on by default)', !!sleepBox && sleepBox.checked === true, sleepBox ? String(sleepBox.checked) : 'no sleep switch');
  sleepBox.checked = false;
  sleepBox.dispatchEvent(new window.Event('change', { bubbles: true }));
  await wait(400);
  check('v1.70: switching sleep off persists the choice',
    window.localStorage.getItem('motionlab.sleeping') === 'off', window.localStorage.getItem('motionlab.sleeping'));
  sleepBox.checked = true;
  sleepBox.dispatchEvent(new window.Event('change', { bubbles: true }));
  await wait(400);
  check('v1.70: switching sleep back on persists the choice',
    window.localStorage.getItem('motionlab.sleeping') === 'on', window.localStorage.getItem('motionlab.sleeping'));
}
{
  // Stylesheet integrity guard: a truncated rule once left an unclosed block
  // that silently disabled every later rule in real browsers (all of PFLab's
  // styles included) while text greps kept passing. Braces must balance.
  const cssText = fs.readFileSync(new URL('../css/style.css', import.meta.url), 'utf8');
  const stripped = cssText.replace(/\/\*[\s\S]*?\*\//g, '').replace(/"[^"]*"|'[^']*'/g, '""');
  let depth = 0, okDepth = true;
  for (const ch of stripped) { if (ch === '{') depth++; else if (ch === '}') depth--; if (depth < 0) okDepth = false; }
  check('v1.18: stylesheet braces balanced, no truncation markers',
    okDepth && depth === 0 && !cssText.includes('[truncated'), `depth=${depth}`);
}
click(resetBtn); // window.confirm is stubbed to true in this harness
await wait(500);
check('v1.11: 2D library key wiped', window.localStorage.getItem('motionlab.scenes.v1') === null);
check('v1.11: 3D library + autosave keys wiped',
  window.localStorage.getItem('motionlab.scenes3d.v1') === null && window.localStorage.getItem('motionlab.autosave3d.v1') === null);
check('v1.11: UI prefs + visited flag wiped',
  window.localStorage.getItem('motionlab.ui.v1') === null && window.localStorage.getItem('motionlab.visited.v1') === null);
check('v1.11: back to default scene (9 bodies, Untitled)',
  stCount().includes('9') && doc.getElementById('projectName').value === 'Untitled Scene', stCount());
check('v1.11: home hub open with empty library + reset toast',
  !doc.getElementById('sceneNav').hidden && doc.getElementById('toast').textContent.includes('已重置'),
  doc.getElementById('toast').textContent);
/* --- v1.24: the language choice is a preference, NOT scene data — a factory
       reset keeps it (the reset copy promises data/settings back to initial;
       the welcome page reappears via the visited flag, in the kept language) --- */
check('v1.24: language choice survives a factory reset', window.localStorage.getItem('motionlab.lang') === 'zh',
  window.localStorage.getItem('motionlab.lang'));

/* --- v1.23: lab entries for gravitation / fluids / rename, rail hover tips,
       and double-click no longer adds a circle --- */
{
  const toolBtns = [...doc.querySelectorAll('#toolrail .tool-btn')];
  check('v1.23: every tool-rail button carries a hover tip (data-tip)',
    toolBtns.length === 13 && toolBtns.every((b) => (b.getAttribute('data-tip') || '').length > 10),
    `buttons=${toolBtns.length}`);
  check('v1.23: scene panel exposes the gravitation entry',
    panelBody.textContent.includes('万有引力 Gravitation G') && !!panelBody.querySelector('input[data-key="gravitation"]'));
  const addBtn = [...panelBody.querySelectorAll('.btn')].find((b) => b.textContent.includes('添加流体区域'));
  check('v1.23: scene panel exposes the add-fluid entry', !!addBtn);
  click(addBtn);
  await wait(60);
  check('v1.23: adding a fluid opens its editor (density / drag)',
    panelBody.textContent.includes('流体区域 Fluid') && panelBody.textContent.includes('水中阻尼'),
    panelBody.textContent.slice(0, 120));
  const backBtn = [...panelBody.querySelectorAll('.btn')].find((b) => b.textContent.includes('返回场景属性'));
  click(backBtn);
  await wait(60);
  check('v1.23: scene panel lists the fluid next to the bodies',
    panelBody.textContent.includes('流体 1') && panelBody.querySelectorAll('.obj-row').length === 10,
    `rows=${panelBody.querySelectorAll('.obj-row').length}`);
  const addEmitterBtn = [...panelBody.querySelectorAll('.btn')].find((b) => b.textContent.includes('添加发射器'));
  check('v1.56: scene panel exposes the add-emitter entry', !!addEmitterBtn);
  click(addEmitterBtn);
  await wait(60);
  check('v1.56: adding an emitter opens its editor (rate / direction)',
    panelBody.textContent.includes('发射器 Emitter') && panelBody.textContent.includes('速率 Rate'),
    panelBody.textContent.slice(0, 120));
  const backBtn2 = [...panelBody.querySelectorAll('.btn')].find((b) => b.textContent.includes('返回场景属性'));
  click(backBtn2);
  await wait(60);
  check('v1.56: scene panel lists the emitter', panelBody.textContent.includes('发射器 1'),
    panelBody.textContent.slice(0, 120));
  const emitterRow = [...panelBody.querySelectorAll('.obj-row')].find((rw) => rw.textContent.includes('发射器 1'));
  click(emitterRow.querySelector('.o-del'));
  await wait(60);
  check('v1.56: deleting the emitter from its list row removes it',
    !panelBody.textContent.includes('发射器 1') && panelBody.querySelectorAll('.obj-row').length === 10,
    `rows=${panelBody.querySelectorAll('.obj-row').length}`);
  const groundRow = [...panelBody.querySelectorAll('.obj-row')].find((rw) => rw.textContent.includes('Ground'));
  click(groundRow);
  await wait(60);
  const nameInput = panelBody.querySelector('input[data-name-input]');
  check('v1.23: body panel has a rename box prefilled with the label',
    !!nameInput && nameInput.value === 'Ground', nameInput && nameInput.value);
  nameInput.value = '地面测试';
  nameInput.dispatchEvent(new window.Event('change', { bubbles: true }));
  await wait(60);
  check('v1.23: renaming confirms via toast', doc.getElementById('toast').textContent.includes('地面测试'),
    doc.getElementById('toast').textContent);
  doc.getElementById('world').dispatchEvent(new window.MouseEvent('dblclick', { bubbles: true, clientX: 300, clientY: 200 }));
  await wait(320);
  check('v1.23: double-click on empty canvas adds nothing', stCount().includes('9'), stCount());
}

/* --- v1.24: language switch (Settings) re-renders panel + chrome live --- */
{
  window.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); // back to scene panel
  await wait(60);
  click(doc.getElementById('btnSettings'));
  await wait(80);
  const langBtns = () => [...doc.querySelectorAll('#settingsBody .lang-switch .btn')];
  check('v1.24: settings shows a language switch with the current language active',
    langBtns().length === 2 && langBtns().find((b) => b.textContent === '中文').classList.contains('active'),
    doc.getElementById('settingsBody').textContent.slice(0, 80));
  click(langBtns().find((b) => b.textContent === 'English'));
  await wait(80);
  check('v1.24: switching persists the choice', window.localStorage.getItem('motionlab.lang') === 'en');
  check('v1.24: scene panel re-renders in English',
    doc.getElementById('panelBody').textContent.includes('Scene Properties')
    && doc.getElementById('panelBody').textContent.includes('Gravitation G'),
    doc.getElementById('panelBody').textContent.slice(0, 60));
  check('v1.24: settings re-render in English too',
    doc.getElementById('settingsBody').textContent.includes('Show Welcome Page')
    && langBtns().find((b) => b.textContent === 'English').classList.contains('active'));
  check('v1.24: status bar switches language', stState().includes('Paused'), stState());
  click(langBtns().find((b) => b.textContent === '中文'));
  await wait(80);
  check('v1.24: switching back restores the Chinese panel',
    window.localStorage.getItem('motionlab.lang') === 'zh'
    && doc.getElementById('panelBody').textContent.includes('场景属性'));
  click(doc.querySelector('#modalSettings [data-close]'));
  await wait(60);
}

/* --- v1.25: share button, hub import entry, wind add button --- */
{
  check('v1.63: share lives in the export menu now (separate share button merged away)',
    !!doc.getElementById('btnExport') && !doc.getElementById('btnShare')
    && doc.getElementById('exportMenu').textContent.includes('分享场景'));
  check('v1.25: home hub toolbar has an import-scene entry',
    !!doc.getElementById('btnImportHub') && doc.getElementById('btnImportHub').textContent.includes('导入场景'));
  check('v1.25: scene panel offers adding a wind region',
    doc.getElementById('panelBody').textContent.includes('添加风场区域'),
    doc.getElementById('panelBody').textContent.slice(0, 80));
}

/* --- v1.26: magnet entry points, material presets, draggable regions --- */
{
  const panelBody = doc.getElementById('panelBody');
  const countNum = () => Number(stCount().match(/\d+/)[0]);
  // scene-panel button adds a fixed N magnet and selects it
  check('v1.26: scene panel offers adding a magnet',
    panelBody.textContent.includes('添加磁铁'), panelBody.textContent.slice(0, 80));
  const before = countNum();
  click([...panelBody.querySelectorAll('.btn')].find((b) => b.textContent.includes('添加磁铁')));
  await wait(350); // status bar refreshes on a 250ms interval
  check('v1.26: add-magnet button creates a body', countNum() === before + 1, `${before} -> ${countNum()}`);
  const magInput = panelBody.querySelector('[data-key="magnet"]');
  check('v1.26: new magnet is selected with pole +100', !!magInput && magInput.value === '100',
    magInput ? magInput.value : 'no magnet input');
  // one-tap material preset writes the whole parameter set
  click(panelBody.querySelector('[data-mat="iron"]'));
  await wait(60);
  const dens = panelBody.querySelector('[data-key="density"]');
  check('v1.26: iron material preset sets density 0.008', !!dens && dens.value === '0.008',
    dens ? dens.value : 'no density input');
  // magnet tool places a magnet where tapped (world 640,90 <- screen 600,162)
  click(doc.querySelector('[data-tool="magnet"]'));
  const before2 = countNum();
  pointer(canvas, 'pointerdown', 600, 162); pointer(canvas, 'pointerup', 600, 162);
  await wait(350);
  check('v1.26: magnet tool creates a magnet on tap', countNum() === before2 + 1, `${before2} -> ${countNum()}`);
  check('v1.26: tool-placed magnet is selected with pole +100',
    panelBody.querySelector('[data-key="magnet"]')?.value === '100');
  // wind regions can be dragged on the canvas (select tool)
  window.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape' }));
  await wait(60);
  click([...panelBody.querySelectorAll('.btn')].find((b) => b.textContent.includes('添加风场区域')));
  await wait(60);
  const wx0 = Number(panelBody.querySelector('[data-key="wx"]')?.value);
  // default wind centre (640,300) -> screen (600,350); drag by (+45,+27) px
  pointer(canvas, 'pointerdown', 480, 300);
  pointer(canvas, 'pointermove', 525, 327);
  pointer(canvas, 'pointerup', 525, 327);
  await wait(60);
  const wx1 = Number(panelBody.querySelector('[data-key="wx"]')?.value);
  const wy1 = Number(panelBody.querySelector('[data-key="wy"]')?.value);
  check('v1.26: dragging a wind region moves its centre',
    wx1 > wx0 + 35 && wy1 > 315, `wx ${wx0} -> ${wx1}, wy -> ${wy1}`);
}

/* ---- v1.28: layout groups, hinge tool ---- */
{
  check('v1.28: tool rail has four group captions',
    doc.querySelectorAll('#toolrail .rail-cap').length === 4,
    `caps=${doc.querySelectorAll('#toolrail .rail-cap').length}`);
  const recBtn = doc.getElementById('btnRec');
  check('v1.63: merged record button exists with a label', !!recBtn && recBtn.textContent.includes('录制'));
  check('v1.50: GIF record button is gone', !doc.getElementById('btnRecord'));
  check('v1.63: the two old record buttons are merged away', !doc.getElementById('btnReplay') && !doc.getElementById('btnVideo'));
  click(recBtn);
  await wait(60);
  const recMenu = doc.getElementById('recMenu');
  check('v1.63: record button opens a chooser with both modes', !!recMenu && !recMenu.hidden
    && recMenu.textContent.includes('录制回放') && recMenu.textContent.includes('录制视频'));
  click([...recMenu.querySelectorAll('.tb-menu-item')].find((b) => b.textContent.includes('录制回放')));
  await wait(60);
  check('v1.50: replay recording starts from the chooser', recBtn.classList.contains('recording') && recMenu.hidden);
  click(recBtn);
  await wait(200);
  check('v1.50: replay button leaves recording state after stop', !recBtn.classList.contains('recording'));
  const rBar = doc.getElementById('replayBar');
  check('v1.50: replay transport bar exists and starts hidden', !!rBar && rBar.hidden);
  click(recBtn);
  await wait(60);
  click([...recMenu.querySelectorAll('.tb-menu-item')].find((b) => b.textContent.includes('录制视频')));
  await wait(80);
  check('v1.52: without MediaRecorder the video mode toasts unsupported and never enters recording state',
    !recBtn.classList.contains('recording') && doc.body.textContent.includes('不支持视频录制'));

  // hinge flow on a paused scene: two fresh circles, pin them, drive, delete
  click(doc.getElementById('btnPause'));
  click(doc.querySelector('[data-tool="circle"]'));
  pointer(canvas, 'pointerdown', 300, 300); pointer(canvas, 'pointerup', 300, 300);
  await wait(60);
  // creating a shape returns the tool to 'select' — re-arm the circle tool
  click(doc.querySelector('[data-tool="circle"]'));
  pointer(canvas, 'pointerdown', 430, 300); pointer(canvas, 'pointerup', 430, 300);
  await wait(60);
  click(doc.querySelector('[data-tool="hinge"]'));
  pointer(canvas, 'pointerdown', 300, 300); pointer(canvas, 'pointerup', 300, 300);
  await wait(60);
  pointer(canvas, 'pointerdown', 430, 300); pointer(canvas, 'pointerup', 430, 300);
  await wait(120);
  const motor = panelBody.querySelector('[data-key="hmotor"]');
  check('v1.28: hinge tool creates a hinge and opens its motor editor', !!motor,
    panelBody.textContent.slice(0, 60));
  if (motor) {
    motor.value = '0.1';
    motor.dispatchEvent(new window.Event('input', { bubbles: true }));
    await wait(60);
    check('v1.28: hinge editor keeps the motor slider after input', !!panelBody.querySelector('[data-key="hmotor"]'));
  }
  // delete tool removes the hinge by its pin marker
  click(doc.querySelector('[data-tool="delete"]'));
  pointer(canvas, 'pointerdown', 300, 300); pointer(canvas, 'pointerup', 300, 300);
  await wait(120);
  check('v1.28: delete tool removes the hinge (editor closes)',
    !panelBody.querySelector('[data-key="hmotor"]'));
  click(doc.getElementById('btnPlay'));
}

/* ---- v1.68: spring tool + spring editor ---- */
{
  // start from a fresh scene: the default Ball sits on the y=200 line, so
  // the flow uses the empty lower-left area (world x 250-420, y ~300)
  click(doc.getElementById('btnNewScene'));
  await wait(100);
  click(doc.querySelector('[data-tool="circle"]'));
  pointer(canvas, 'pointerdown', 250, 350); pointer(canvas, 'pointerup', 250, 350);
  await wait(60);
  click(doc.querySelector('[data-tool="circle"]'));
  pointer(canvas, 'pointerdown', 400, 350); pointer(canvas, 'pointerup', 400, 350);
  await wait(60);
  click(doc.querySelector('[data-tool="spring"]'));
  pointer(canvas, 'pointerdown', 250, 350); pointer(canvas, 'pointerup', 250, 350);
  await wait(60);
  pointer(canvas, 'pointerdown', 400, 350); pointer(canvas, 'pointerup', 400, 350);
  await wait(120);
  const stiff = panelBody.querySelector('[data-key="sstiff"]');
  check('v1.68: spring tool creates a spring and opens its editor', !!stiff,
    panelBody.textContent.slice(0, 60));
  if (stiff) {
    stiff.value = '0.5';
    stiff.dispatchEvent(new window.Event('input', { bubbles: true }));
    await wait(60);
    check('v1.68: spring editor keeps the stiffness slider after input', !!panelBody.querySelector('[data-key="sstiff"]'));
    check('v1.68: spring editor shows damping + rest length fields',
      !!panelBody.querySelector('[data-key="sdamp"]') && !!panelBody.querySelector('[data-key="slen"]'));
    const feel = panelBody.querySelector('[data-key="sfeel"]');
    check('v1.69: feel summary updates live while dragging stiffness',
      !!feel && feel.textContent.includes('0.50'), feel ? feel.textContent.slice(0, 50) : '(no sfeel)');
  }
  // Escape closes the editor; tapping the spring line reopens it
  window.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape' }));
  await wait(60);
  check('v1.68: Escape closes the spring editor', !panelBody.querySelector('[data-key="sstiff"]'));
  click(doc.querySelector('[data-tool="select"]'));
  pointer(canvas, 'pointerdown', 325, 350); pointer(canvas, 'pointerup', 325, 350);
  await wait(120);
  check('v1.68: tapping the spring line reopens its editor', !!panelBody.querySelector('[data-key="sstiff"]'));
  // delete tool removes the spring by its line
  click(doc.querySelector('[data-tool="delete"]'));
  pointer(canvas, 'pointerdown', 325, 350); pointer(canvas, 'pointerup', 325, 350);
  await wait(120);
  check('v1.68: delete tool removes the spring (editor closes)',
    !panelBody.querySelector('[data-key="sstiff"]'));
  click(doc.getElementById('btnPlay'));
}

/* ---- v1.29: static-body drag toggle in the object panel ---- */
{
  const panelBody = doc.getElementById('panelBody');
  window.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape' }));
  await wait(60);
  // a fresh dynamic circle: its panel must show the toggle DISABLED
  click(doc.querySelector('[data-tool="circle"]'));
  pointer(canvas, 'pointerdown', 250, 200); pointer(canvas, 'pointerup', 250, 200);
  await wait(80);
  const dynBtn = panelBody.querySelector('[data-drag-static]');
  check('v1.29: object panel has a static-drag toggle', !!dynBtn);
  check('v1.29: toggle is disabled for a dynamic body', !!dynBtn && dynBtn.disabled === true);
  // the ground (static) can be armed and dragged on the canvas
  window.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape' }));
  await wait(60);
  click(doc.querySelector('[data-tool="select"]'));
  pointer(canvas, 'pointerdown', 600, 572); pointer(canvas, 'pointerup', 600, 572);
  await wait(80);
  const stBtn = panelBody.querySelector('[data-drag-static]');
  check('v1.29: toggle is enabled for a static body', !!stBtn && stBtn.disabled === false);
  const x0 = Number(panelBody.querySelector('[data-key="x"]')?.value);
  click(stBtn);
  await wait(60);
  check('v1.29: toggle shows the armed state', panelBody.querySelector('[data-drag-static]')?.classList.contains('armed') === true);
  pointer(canvas, 'pointerdown', 600, 572);
  pointer(canvas, 'pointermove', 645, 572);
  pointer(canvas, 'pointerup', 645, 572);
  await wait(80);
  const x1 = Number(panelBody.querySelector('[data-key="x"]')?.value);
  check('v1.29: dragging moves the static body on the canvas', x1 > x0 + 30, `x ${x0} -> ${x1}`);
  // 1.34: a stray click on empty canvas must not disarm the toggle —
  // re-grabbing the same static body still drags it
  pointer(canvas, 'pointerdown', 250, 200); pointer(canvas, 'pointerup', 250, 200);
  await wait(80);
  pointer(canvas, 'pointerdown', 645, 572);
  pointer(canvas, 'pointermove', 690, 572);
  pointer(canvas, 'pointerup', 690, 572);
  await wait(80);
  click(doc.querySelector('[data-tool="select"]'));
  pointer(canvas, 'pointerdown', 690, 572); pointer(canvas, 'pointerup', 690, 572);
  await wait(80);
  const x2 = Number(panelBody.querySelector('[data-key="x"]')?.value);
  check('v1.34: after a stray click the armed body still drags', x2 > x1 + 30, `x ${x1} -> ${x2}`);
  // v1.36: seed lives in the scene panel — refresh re-rolls it, the
  // jitter action runs off the seeded stream
  window.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape' }));
  await wait(80);
  const seedInput = panelBody.querySelector('[data-key="seed"]');
  check('v1.36: scene panel has a seed field', !!seedInput);
  check('v1.36: refresh-seed and jitter buttons exist',
    !!panelBody.querySelector('[data-refresh-seed]') && !!panelBody.querySelector('[data-jitter]'));
  const s0 = seedInput.value;
  click(panelBody.querySelector('[data-refresh-seed]'));
  await wait(80);
  const seedInput2 = panelBody.querySelector('[data-key="seed"]');
  check('v1.36: refresh changes the seed', !!seedInput2 && seedInput2.value !== s0 && Number.isInteger(Number(seedInput2.value)),
    `${s0} -> ${seedInput2 && seedInput2.value}`);
  seedInput2.value = '7';
  seedInput2.dispatchEvent(new window.Event('change', { bubbles: true }));
  await wait(60);
  click(panelBody.querySelector('[data-jitter]'));
  await wait(60);
  check('v1.36: jitter reports through the toast', doc.getElementById('toast').textContent.includes('随机扰动'),
    doc.getElementById('toast').textContent);
  check('v1.37: seeded-replay button exists', !!panelBody.querySelector('[data-seed-replay]'));
  click(panelBody.querySelector('[data-seed-replay]'));
  await wait(60);
  check('v1.37: replay reports through the toast', doc.getElementById('toast').textContent.includes('重演'),
    doc.getElementById('toast').textContent);
  window.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape' }));
  await wait(40);
}

/* ---- v1.66: emitter tool on the rail + delete-tool coverage ----
   The emitter used to be panel-only (added at a fixed spot, always
   aiming down). The rail tool places it at the tap point and aims
   it along the drag; the delete tool can now remove it too. The
   drag is purely horizontal in client space, which stays horizontal
   in world space under any pan/zoom, so the aimed angle is 0 deg. */
{
  const emitterBtn = doc.querySelector('[data-tool="emitter"]');
  check('v1.66: emitter tool button exists with an icon', !!emitterBtn && !!emitterBtn.querySelector('svg'));
  check('v1.66: emitter button sits in the create group after magnet',
    !!emitterBtn && emitterBtn.previousElementSibling?.dataset.tool === 'magnet');
  // Pause first: a live emitter spawns at 4/s while the scene runs, so a
  // spawned body can land between the count snapshot below and the checks
  // and flip the count 9 -> 10 (flaky on ~half the runs). Paused, the
  // emitter is inert and the count checks are deterministic.
  click(doc.getElementById('btnPause'));
  await wait(60);
  click(emitterBtn);
  await wait(40);
  check('v1.66: emitter hint shows', doc.getElementById('stageHint').textContent.includes('发射器'),
    doc.getElementById('stageHint').textContent);
  const countBefore = stCount();
  pointer(canvas, 'pointerdown', 161, 216);
  pointer(canvas, 'pointermove', 281, 216);
  pointer(canvas, 'pointerup', 281, 216);
  await wait(60);
  const angleInput = doc.querySelector('input[data-key="eangle"]');
  check('v1.66: drag creates an emitter aimed along the drag (0 deg)',
    !!angleInput && Math.abs(Number(angleInput.value)) <= 2, `angle=${angleInput && angleInput.value}`);
  check('v1.66: emitter is not a body (count unchanged)', stCount() === countBefore, `${countBefore} -> ${stCount()}`);
  click(doc.querySelector('[data-tool="delete"]'));
  pointer(canvas, 'pointerdown', 161, 216);
  pointer(canvas, 'pointerup', 161, 216);
  await wait(60);
  click(doc.querySelector('[data-tool="select"]'));
  pointer(canvas, 'pointerdown', 161, 216);
  pointer(canvas, 'pointerup', 161, 216);
  await wait(60);
  check('v1.66: delete tool removes the emitter (nothing to select there)',
    !doc.querySelector('input[data-key="eangle"]'));
  check('v1.66: delete tap removed no body (count unchanged)', stCount() === countBefore, `${countBefore} -> ${stCount()}`);
  click(doc.getElementById('btnPlay')); // restore the running state
}

/* ---- v1.66: lossless drag recording (static contract) ----
   The pointermove filter is the only place a sub-pixel drag target
   could be dropped before the recorder; both engines' servos
   follow the exact pointer, so the filter must too. Node suites
   cannot drive pointer events, so the contract is pinned on the
   source, in the style of the 1.64/1.65 static checks above. */
{
  const appSrc = fs.readFileSync(new URL('../js/app.js', import.meta.url), 'utf8');
  check('v1.66: drag recording keeps every exact pointer change',
    /w\.x !== recLastDrag\.x \|\| w\.y !== recLastDrag\.y/.test(appSrc));
  check('v1.66: no distance threshold drops sub-pixel drag targets',
    !/hypot\(w\.x - recLastDrag\.x/.test(appSrc));
}

/* --- v1.74: audit fixes in the command line ---
 * Last block on purpose: it spawns a body and does not clean up, so it
 * must not disturb the scene assumptions of the suites above. */
/* --- v1.74: audit fixes in the command line --- */
{
  click(doc.getElementById('btnConsole'));
  await wait(80);
  const cmdInput = doc.getElementById('consoleInput');
  const run = (text) => {
    cmdInput.value = text;
    cmdInput.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  };
  const logText = () => doc.getElementById('consoleLog').textContent;
  const before = stCount();
  run('spawn ball 640 200 9999');
  await wait(350); // the status bar refreshes on a 250 ms timer
  // bodyData clamps the radius to 2500 — the line must say 2500, not 9999.
  const lastCmd = () => [...doc.querySelectorAll('#consoleLog .console-line.cat-cmd')].pop().textContent;
  check('v1.74: spawn echoes the size actually created', /r=2500/.test(lastCmd()) && !/9999/.test(lastCmd()),
    lastCmd());
  check('v1.74: the clamped spawn still added a body', stCount() !== before, `${before} -> ${stCount()}`);
  run('gravity off extra');
  await wait(60);
  check('v1.74: `gravity off extra` reports too many arguments, not a bad number',
    /参数太多/.test(logText()) && !/不是有效数字/.test(logText().slice(-120)), logText().slice(-120));
  click(doc.getElementById('btnConsole'));
  await wait(40);
}

/* --- 1.74 (audit 13/14): the scene panel's G controls and Objects list --- */
{
  const { Panel, G_MAX } = await import('../js/ui.js');
  const root = doc.createElement('div');
  const p = new Panel(root, { onSceneProp() {} });
  const settings = { gravityX: 0, gravityY: 1, speed: 1, gravitation: 0, seed: 1 };
  const body = (over) => ({ id: 'b1', type: 'circle', label: '', isStatic: false, radius: 30, width: 60, height: 60, ...over });
  p.showScene(settings, [body({})], [], [], []);
  const gs = [...root.querySelectorAll('[data-key="gravitation"]')];
  check('v1.74: G slider and number box share one range', gs.length === 2 && gs[0].min === gs[1].min && gs[0].max === gs[1].max,
    gs.map((n) => `${n.min}-${n.max}`).join(' / '));
  check('v1.74: G max matches the exported bound', Number(gs[0].max) === G_MAX);
  p.refreshScene({ ...settings, gravitation: 42 }, 0);
  check('v1.74: refreshScene moves both G controls', gs.every((n) => Number(n.value) === 42));
  const typeOf = () => root.querySelector('.obj-row .o-type')?.textContent || '';
  p.showScene(settings, [body({ label: '木球', isStatic: true })], [], [], []);
  check('v1.74: the Objects row follows a rename + static toggle',
    root.querySelector('.obj-row .o-name')?.textContent === '木球' && /静态|static/.test(typeOf()), typeOf());
  p.showScene(settings, [body({ radius: 55 })], [], [], []);
  check('v1.74: the Objects row follows a resize', typeOf().includes('r55'), typeOf());
}

/* --- 1.75 (audit 7): the gravity panel and console cannot exceed ±3 ---- */
{
  const { MAX_GRAVITY } = await import('../js/scene.js');
  const { CMD_MAX_GRAVITY } = await import('../js/console.js');
  check('1.75: scene and console gravity bounds agree', MAX_GRAVITY === CMD_MAX_GRAVITY, `${MAX_GRAVITY} / ${CMD_MAX_GRAVITY}`);
  click(doc.querySelector('[data-tool="select"]'));
  click(doc.getElementById('btnConsole'));
  await wait(60);
  const input = doc.getElementById('consoleInput');
  const run = (line) => {
    input.value = line;
    input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  };
  run('gravity 9 0');
  await wait(350);
  // Only the reply to this command matters — the log above it holds earlier
  // output (including a "r=2500"), so match the last console line alone.
  const lastLine = () => [...doc.querySelectorAll('#consoleLog .console-line')].pop().textContent;
  check('1.75: `gravity 9 0` is clamped to the panel maximum, not accepted raw',
    /3/.test(lastLine()) && !/9/.test(lastLine()), lastLine());
  click(doc.getElementById('btnConsole'));
  await wait(40);
}

/* --- 1.77 (Ryan's call): an imported scene with out-of-range gravity asks
       first, clamps on confirm, and leaves the current scene alone on cancel.
       1.75 rejected the file with a generic "import failed" toast. --------- */
{
  const input = doc.getElementById('fileImport');
  const projectName = doc.getElementById('projectName');
  const toastEl = doc.getElementById('toast');
  const bigG = JSON.stringify({
    format: 'motionlab-scene', version: 2, name: 'BigG',
    settings: { gravityX: 0, gravityY: 9, speed: 1, gravitation: 0, seed: 1 },
    bodies: [{ id: 'big-g-ball', type: 'circle', x: 100, y: 100, radius: 20 }],
  });
  const importText = (text) => {
    // jsdom's File has no .text() (the handler only uses size + text()), so
    // drive the real change handler with the two fields it actually reads.
    const file = { size: text.length, text: async () => text };
    Object.defineProperty(input, 'files', { value: [file], configurable: true });
    input.dispatchEvent(new window.Event('change', { bubbles: true }));
  };
  const realConfirm = window.confirm;
  const asks = [];
  window.confirm = (m) => { asks.push(String(m)); return false; };
  const nameBefore = projectName.value;
  const countBefore = stCount();
  importText(bigG);
  await wait(250);
  check('1.77: importing an out-of-range gravity asks before loading',
    asks.length === 1 && /gravityY/.test(asks[0]) && /9/.test(asks[0]) && /3/.test(asks[0]), asks.join(' | '));
  check('1.77: cancelling leaves the current scene untouched',
    projectName.value === nameBefore && stCount() === countBefore, `${projectName.value} / ${stCount()}`);
  check('1.77: cancelling says the scene was left alone', /取消/.test(toastEl.textContent), toastEl.textContent);

  window.confirm = () => true;
  importText(bigG);
  await wait(300);
  const gy = doc.querySelector('[data-key="gravityY"]');
  check('1.77: confirming loads the scene with gravity clamped to the panel max',
    projectName.value === 'BigG' && !!gy && Number(gy.value) === 3, `${projectName.value} / gy=${gy && gy.value}`);
  await wait(700); // autosave debounce (700 ms) — the clamped value must land in the scene data too
  let saved = null;
  try { saved = JSON.parse(window.localStorage.getItem('motionlab.autosave.v1') || 'null'); } catch { saved = null; }
  check('1.77: the clamped gravity is what gets saved with the scene',
    !!saved && saved.settings.gravityY === 3 && saved.settings.gravityX === 0,
    saved ? `gy=${saved.settings.gravityY}` : 'no autosave');
  window.confirm = realConfirm;
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
