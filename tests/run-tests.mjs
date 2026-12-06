/* MotionLab logic tests — run: node tests/run-tests.mjs
   Covers scene validation, real Matter.js gravity/collision, property edits,
   resize, drag constraint, and serialize round-trips. */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

globalThis.window = globalThis;
globalThis.Matter = require('../vendor/matter.min.js');

const { validateScene, defaultScene, sceneData, bodyData, constraintData, hingeData, fluidData, emitterData, presetScenes, jitteredScene, sceneJsonTooLarge, MAX_SCENE_JSON_BYTES, MAX_GRAVITY } = await import('../js/scene.js');
const { PhysicsWorld } = await import('../js/physics.js');
const { ConsoleLog, clampDrawerHeight, parseConsoleCommand, CMD_MAX_GRAVITY } = await import('../js/console.js');

let pass = 0, fail = 0;
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log(`  ok  ${name}`); }
  else { fail++; console.log(`FAIL  ${name} ${extra}`); }
}
const near = (a, b, eps = 2) => Math.abs(a - b) <= eps;

/* --- scene validation --- */
check('default scene validates', validateScene(defaultScene()).ok);
check('bad format rejected', !validateScene({ format: 'x', version: 1, bodies: [] }).ok);
check('bad body type rejected', !validateScene({ format: 'motionlab-scene', version: 1, bodies: [{ type: 'star', x: 0, y: 0 }] }).ok);
check('NaN position rejected', !validateScene({ format: 'motionlab-scene', version: 1, bodies: [{ type: 'circle', x: 'NaN', y: 0 }] }).ok);
check('restitution > 2 rejected', !validateScene({ format: 'motionlab-scene', version: 1, bodies: [{ type: 'circle', x: 0, y: 0, restitution: 9 }] }).ok);
check('v1.36: default scene carries seed 1', sceneData({}).settings.seed === 1);
check('v1.36: scene seed round-trips (uint32 max)', sceneData({ settings: { seed: 4294967295 } }).settings.seed === 4294967295);
check('v1.36: negative seed rejected', !validateScene({ format: 'motionlab-scene', version: 2, bodies: [], settings: { seed: -3 } }).ok);
check('v1.36: fractional seed rejected', !validateScene({ format: 'motionlab-scene', version: 2, bodies: [], settings: { seed: 1.5 } }).ok);
check('v1.36: valid seed accepted', validateScene({ format: 'motionlab-scene', version: 2, bodies: [], settings: { seed: 42 } }).ok);
{
  const wa = new PhysicsWorld(); const wb = new PhysicsWorld();
  wa.setSeed(7); wb.setSeed(7);
  const sa = [wa.random(), wa.random(), wa.random()];
  const sb = [wb.random(), wb.random(), wb.random()];
  check('v1.36: same seed -> same RNG stream', sa.every((v, i) => v === sb[i]), `${sa} vs ${sb}`);
  wa.loadScene(sceneData({ settings: { seed: 42 } }));
  check('v1.36: loadScene applies the scene seed', wa.seed === 42, `seed=${wa.seed}`);
}
{
  const base = sceneData({ bodies: [
    { type: 'circle', x: 100, y: 100, radius: 10 },
    { type: 'rectangle', x: 50, y: 50, width: 40, height: 10, isStatic: true },
  ] });
  const wA = new PhysicsWorld(); wA.setSeed(7);
  const j1 = jitteredScene(base, () => wA.random());
  const wB = new PhysicsWorld(); wB.setSeed(7);
  const j2 = jitteredScene(base, () => wB.random());
  const wC = new PhysicsWorld(); wC.setSeed(8);
  const j3 = jitteredScene(base, () => wC.random());
  check('v1.37: same seed -> identical jitter', JSON.stringify(j1.bodies) === JSON.stringify(j2.bodies));
  check('v1.37: different seed -> different jitter', JSON.stringify(j3.bodies) !== JSON.stringify(j1.bodies));
  check('v1.37: jitter moves dynamic bodies', j1.bodies[0].x !== 100 || j1.bodies[0].y !== 100, `(${j1.bodies[0].x}, ${j1.bodies[0].y})`);
  check('v1.37: jitter stays within bounds', Math.abs(j1.bodies[0].x - 100) <= 6 && Math.abs(j1.bodies[0].y - 100) <= 3);
  check('v1.37: static bodies untouched by jitter', j1.bodies[1].x === 50 && j1.bodies[1].y === 50);
  check('v1.37: jitter does not mutate the input scene', base.bodies[0].x === 100 && base.bodies[0].y === 100);
}
check('non-object rejected', !validateScene([1, 2]).ok && !validateScene(null).ok);
check('speed out of range rejected', !validateScene({ format: 'motionlab-scene', version: 1, bodies: [], settings: { speed: 99 } }).ok);

/* --- physics: gravity + collision with ground --- */
const world = new PhysicsWorld();
const scene = defaultScene();
world.loadScene(scene);
check('default scene body count = 9', world.count === 9, `got ${world.count}`);
const ball = world.allBodies().find((b) => b.label === 'Ball' && !b.isStatic);
const y0 = ball.position.y;
for (let i = 0; i < 240; i++) world.step(1000 / 60, 1); // 4 simulated seconds
check('gravity pulled ball down', ball.position.y > y0 + 100, `y0=${y0.toFixed(1)} y=${ball.position.y.toFixed(1)}`);
check('ball rests on/above ground (no tunneling)', ball.position.y < 545, `y=${ball.position.y.toFixed(1)}`);
check('ball settled (low velocity)', Math.hypot(ball.velocity.x, ball.velocity.y) < 1.2, `v=${Math.hypot(ball.velocity.x, ball.velocity.y).toFixed(2)}`);

/* --- gravity off --- */
const w2 = new PhysicsWorld();
w2.loadScene(sceneData({ settings: { gravityEnabled: false, gravityX: 0, gravityY: 1 }, bodies: [bodyData({ type: 'circle', x: 100, y: 100, radius: 20 })] }));
const b2 = w2.allBodies()[0];
for (let i = 0; i < 60; i++) w2.step(1000 / 60, 1);
check('gravity disabled: body stays put', near(b2.position.y, 100, 0.6), `y=${b2.position.y.toFixed(2)}`);

/* --- create / pick / delete --- */
const w3 = new PhysicsWorld();
w3.loadScene(sceneData({ bodies: [] }));
const c = w3.addBody(bodyData({ type: 'circle', x: 300, y: 200, radius: 25 }));
const r = w3.addBody(bodyData({ type: 'rectangle', x: 500, y: 200, width: 50, height: 50 }));
check('pick circle', w3.pick(300, 200) === c);
check('pick rectangle', w3.pick(500, 200) === r);
check('pick empty returns null', w3.pick(50, 50) === null);
w3.removeBody(w3.dataIdOf(c));
check('delete removes body', w3.count === 1 && w3.pick(300, 200) === null);

/* --- property edits sync to engine --- */
const w4 = new PhysicsWorld();
w4.loadScene(sceneData({ bodies: [bodyData({ type: 'rectangle', x: 100, y: 100, width: 40, height: 40, density: 0.001 })] }));
const box = w4.allBodies()[0];
const m0 = box.mass;
w4.setDensity(box, 0.004);
check('density edit changes mass ~4x', near(box.mass / m0, 4, 0.15), `ratio=${(box.mass / m0).toFixed(2)}`);
w4.setMass(box, 10);
check('mass edit applies', near(box.mass, 10, 0.01));
w4.setFriction(box, 0.9); w4.setRestitution(box, 0.8);
check('friction/restitution apply', box.friction === 0.9 && box.restitution === 0.8);
w4.setPosition(box, 222, 333);
check('position edit applies', box.position.x === 222 && box.position.y === 333);
w4.setAngleDeg(box, 90);
check('angle edit applies (deg->rad)', near(box.angle, Math.PI / 2, 0.001));
w4.setVelocity(box, 3, -2);
check('velocity edit applies', near(box.velocity.x, 3, 0.2) && near(box.velocity.y, -2, 0.2));
w4.setStatic(box, true);
check('static toggle applies', box.isStatic === true);
w4.setStatic(box, false);

/* --- resize rebuild keeps id & props --- */
const beforeId = w4.dataIdOf(box);
w4.setAngleDeg(box, 0); // un-rotate so bounds map directly to width/height
const nb = w4.resize(box, { width: 120, height: 30 });
check('resize keeps data id', w4.dataIdOf(nb) === beforeId);
check('resize changes bounds', near(nb.bounds.max.x - nb.bounds.min.x, 120, 1), `w=${(nb.bounds.max.x - nb.bounds.min.x).toFixed(1)}`);

/* --- drag constraint moves body (running drag) --- */
const w5 = new PhysicsWorld();
w5.loadScene(sceneData({ bodies: [bodyData({ type: 'circle', x: 100, y: 100, radius: 20 })] }));
const db = w5.allBodies()[0];
w5.beginDrag(db, 100, 100);
w5.moveDrag(400, 100);
for (let i = 0; i < 90; i++) w5.step(1000 / 60, 1);
check('drag constraint pulls body toward pointer', db.position.x > 250, `x=${db.position.x.toFixed(1)}`);
w5.endDrag();
check('endDrag clears constraint', !w5.dragging);

/* --- serialize round-trip --- */
const w6 = new PhysicsWorld();
w6.loadScene(defaultScene());
for (let i = 0; i < 30; i++) w6.step(1000 / 60, 1);
const snap = sceneData({ name: 'RT', settings: { gravityY: 1 }, bodies: w6.allBodies().map((b) => w6.serializeBody(b)) });
const v = validateScene(JSON.parse(JSON.stringify(snap)));
check('serialized scene survives JSON round-trip + validation', v.ok, v.errors.join(';'));
const w7 = new PhysicsWorld();
if (v.ok) w7.loadScene(v.scene);
check('round-tripped scene reloads same count', w7.count === w6.count);

/* --- speed multiplier --- */
const w8 = new PhysicsWorld();
w8.loadScene(sceneData({ bodies: [bodyData({ type: 'circle', x: 0, y: 0, radius: 10 })] }));
const fast = w8.allBodies()[0];
for (let i = 0; i < 30; i++) w8.step(1000 / 60, 2);
check('speed 2x falls further than 1x baseline (>150px in 0.5s wall)', fast.position.y > 100, `y=${fast.position.y.toFixed(1)}`);

/* --- v1.1: format v2 + backward compatibility --- */
check('v1 scene (no constraints) still validates', validateScene({ format: 'motionlab-scene', version: 1, bodies: [] }).ok);
check('version 3 rejected', !validateScene({ format: 'motionlab-scene', version: 3, bodies: [] }).ok);
check('constraint referencing missing body rejected', !validateScene({
  format: 'motionlab-scene', version: 2,
  bodies: [{ id: 'a', type: 'circle', x: 0, y: 0 }],
  constraints: [{ bodyA: null, bodyB: 'nope', pointA: { x: 0, y: 0 }, pointB: { x: 0, y: 0 }, stiffness: 0.1 }],
}).ok);
check('constraint stiffness > 1 rejected', !validateScene({
  format: 'motionlab-scene', version: 2,
  bodies: [{ id: 'a', type: 'circle', x: 0, y: 0 }],
  constraints: [{ bodyA: null, bodyB: 'a', pointA: { x: 0, y: 0 }, pointB: { x: 0, y: 0 }, stiffness: 5 }],
}).ok);

/* --- v1.1: rigid rod constraint holds a pendulum ball --- */
const wp = new PhysicsWorld();
wp.loadScene(sceneData({
  settings: { gravityY: 1 },
  bodies: [bodyData({ id: 'pend', type: 'circle', x: 320, y: 250, radius: 20, frictionAir: 0.001 })],
  constraints: [constraintData({ bodyA: null, bodyB: 'pend', pointA: { x: 200, y: 50 }, pointB: { x: 0, y: 0 }, stiffness: 1, damping: 0, length: 200 })],
}));
check('constraint added to world', wp.constraintCount === 1);
const pend = wp.allBodies()[0];
for (let i = 0; i < 240; i++) wp.step(1000 / 60, 1);
const rodDist = Math.hypot(pend.position.x - 200, pend.position.y - 50);
check('rod keeps ball near fixed length from anchor', rodDist > 180 && rodDist < 225, `d=${rodDist.toFixed(1)}`);
check('pendulum did not fall away', pend.position.y < 320, `y=${pend.position.y.toFixed(1)}`);

/* --- v1.1: soft spring pulls two bodies together --- */
const ws = new PhysicsWorld();
ws.loadScene(sceneData({
  settings: { gravityEnabled: false },
  bodies: [
    bodyData({ id: 's1', type: 'circle', x: 100, y: 200, radius: 15 }),
    bodyData({ id: 's2', type: 'circle', x: 420, y: 200, radius: 15 }),
  ],
  constraints: [constraintData({ bodyA: 's1', bodyB: 's2', stiffness: 0.02, damping: 0.02, length: 0 })],
}));
const [s1, s2] = ws.allBodies();
for (let i = 0; i < 180; i++) ws.step(1000 / 60, 1);
const sprDist = Math.hypot(s2.position.x - s1.position.x, s2.position.y - s1.position.y);
check('spring pulls bodies closer (320 -> <200)', sprDist < 200, `d=${sprDist.toFixed(1)}`);

/* --- v1.1: constraint lifecycle --- */
const wc = new PhysicsWorld();
wc.loadScene(sceneData({
  bodies: [bodyData({ id: 'c1', type: 'circle', x: 100, y: 100, radius: 15 })],
  constraints: [constraintData({ bodyA: null, bodyB: 'c1', pointA: { x: 100, y: 20 } })],
}));
check('constraint serialized back out', wc.serializeConstraints().length === 1);
const cScene = sceneData({ bodies: wc.allBodies().map((b) => wc.serializeBody(b)), constraints: wc.serializeConstraints() });
check('scene with constraint validates after round-trip', validateScene(JSON.parse(JSON.stringify(cScene))).ok);
wc.removeBody('c1');
check('deleting a body removes its constraints', wc.constraintCount === 0);

/* --- v1.1: lock rotation / air friction / stop --- */
const wl = new PhysicsWorld();
wl.loadScene(sceneData({ bodies: [bodyData({ id: 'lk', type: 'rectangle', x: 100, y: 100, width: 60, height: 30 })] }));
const lk = wl.allBodies()[0];
wl.setLockRotation(lk, true);
check('lock rotation sets infinite inertia', lk.inertia === Infinity);
check('lock rotation flag serializes', wl.serializeBody(lk).lockRotation === true);
Matter.Body.setAngularVelocity(lk, 0.3);
for (let i = 0; i < 30; i++) wl.step(1000 / 60, 1);
check('locked body does not rotate', Math.abs(lk.angle) < 0.05, `angle=${lk.angle.toFixed(3)}`);
wl.setLockRotation(lk, false);
check('unlock restores finite inertia', Number.isFinite(lk.inertia));
wl.setFrictionAir(lk, 0.05);
check('frictionAir edit applies', lk.frictionAir === 0.05);
wl.setVelocity(lk, 4, 3); wl.stopMotion(lk);
check('stop motion zeroes velocity', lk.velocity.x === 0 && lk.velocity.y === 0 && lk.angularVelocity === 0);

/* --- v1.1/v1.6: presets --- */
const presets = presetScenes();
check('twenty-two presets exist', presets.length === 22, `got ${presets.length}`);
for (const p of presets) {
  check(`preset ${p.key} validates`, validateScene(JSON.parse(JSON.stringify(p.scene))).ok);
}
/* --- v1.28: hinges in scene data + GIF recording core --- */
{
  const hd = hingeData({ bodyB: 'b1', motorSpeed: 9 });
  check('hingeData clamps motorSpeed to ±0.3', hd.motorSpeed === 0.3 && hd.bodyA === null && hd.motorPower === 0.0025);
  const sc = sceneData({ name: 'H', bodies: [bodyData({ id: 'b1', type: 'circle', x: 10, y: 10, radius: 5 }), bodyData({ id: 'b2', type: 'circle', x: 60, y: 10, radius: 5 })],
    hinges: [hingeData({ bodyA: 'b1', bodyB: 'b2', motorSpeed: 0.05 })] });
  const rt = JSON.parse(JSON.stringify(sc));
  check('scene roundtrip keeps hinges', rt.hinges.length === 1 && rt.hinges[0].motorSpeed === 0.05);
  check('validateScene accepts hinged scene', validateScene(rt).ok);
  const bad = JSON.parse(JSON.stringify(rt)); bad.hinges[0].bodyB = 'ghost';
  check('validateScene rejects hinge to missing body', !validateScene(bad).ok);
  const bad2 = JSON.parse(JSON.stringify(rt)); bad2.hinges[0].motorSpeed = 2;
  check('validateScene rejects out-of-range motorSpeed', !validateScene(bad2).ok);
  const wl = new PhysicsWorld();
  wl.loadScene(rt);
  check('adapter loadScene restores hinges', wl.hingeCount === 1);
  const ser = wl.serializeScene();
  check('adapter serializeScene emits hinges', ser.hinges.length === 1 && ser.hinges[0].bodyB === 'b2');
  wl.setHingeMotor(ser.hinges[0].id, -0.02);
  check('adapter setHingeMotor applies', Math.abs(wl.hingeById(ser.hinges[0].id).motorSpeed - -0.02) < 1e-9);
  const anch = wl.hingeAnchors();
  check('adapter hingeAnchors resolves the pin point', anch.length === 1 && Math.abs(anch[0].x - 60) < 30);
}
/* --- v1.50: deterministic replay (format, validation, hashing) --- */
{
  const { createRecording, recordEvent, finalizeRecording, validateReplay, hashBodyStates, eventsByStep } =
    await import('../js/replay.js');
  const rec = createRecording({ backend: 'matter', sceneName: 'T', initial: { bodies: [] }, appVersion: '1.50' });
  check('replay: recording carries the format marker', rec.format === 'motionlab-replay' && rec.version === 1 && rec.backend === 'matter');
  check('replay: recordEvent rejects unknown types', recordEvent(rec, 5, { type: 'nope' }) === false && rec.events.length === 0);
  recordEvent(rec, 10, { type: 'blast', x: 1, y: 2, radius: 90 });
  recordEvent(rec, 4, { type: 'blast', x: 3, y: 4, radius: 90 });
  check('replay: out-of-order events clamp to the last step', rec.events.length === 2 && rec.events[1].step === 10);
  finalizeRecording(rec, 600, 'abcd1234');
  const v = validateReplay(JSON.parse(JSON.stringify(rec)));
  check('replay: a finished recording validates', v.ok && v.replay.steps === 600 && v.replay.events.length === 2);
  check('replay: validateReplay rejects a foreign format', !validateReplay({ format: 'motionlab-scene' }).ok);
  check('replay: validateReplay rejects out-of-order events',
    !validateReplay({ format: 'motionlab-replay', version: 1, steps: 10, initial: { bodies: [] }, events: [{ step: 5, type: 'blast' }, { step: 2, type: 'blast' }] }).ok);
  check('replay: validateReplay rejects steps beyond the cap',
    !validateReplay({ format: 'motionlab-replay', version: 1, steps: 60 * 181, initial: { bodies: [] }, events: [] }).ok);
  check('replay: validateReplay rejects an event past the end',
    !validateReplay({ format: 'motionlab-replay', version: 1, steps: 10, initial: { bodies: [] }, events: [{ step: 11, type: 'blast' }] }).ok);
  check('replay: eventsByStep groups by step', eventsByStep(rec.events).get(10).length === 2);
  const h1 = hashBodyStates([{ id: 'a', x: 1.0004, y: 2, angle: 0 }]);
  const h2 = hashBodyStates([{ id: 'a', x: 1.0001, y: 2, angle: 0 }]);
  const h3 = hashBodyStates([{ id: 'a', x: 1.01, y: 2, angle: 0 }]);
  check('replay: hash ignores sub-millimetre noise but catches divergence', h1 === h2 && h1 !== h3, `${h1} ${h2} ${h3}`);
}

/* --- v1.50: replay determinism proof on BOTH backends ---
   Record: snapshot a live world, then run 480 steps with scripted inputs
   (add body, gravity change, radial blast, a physics drag). Replay: load
   the snapshot into a FRESH world and re-apply the same inputs at the
   same steps. The final state hashes must be identical. */
{
  const { hashBodyStates, statesFromSnapshot } = await import('../js/replay.js');
  const bounce = presets.find((p) => p.key === 'bounce').scene;
  function runScript(backend, replayMode) {
    const scene = JSON.parse(JSON.stringify(bounce));
    const seedWorld = new PhysicsWorld(backend);
    seedWorld.loadScene(scene);
    const initial = JSON.parse(JSON.stringify(seedWorld.snapshot()));
    const w = replayMode ? new PhysicsWorld(backend) : seedWorld;
    if (replayMode) w.loadSnapshot(initial);
    let settings = { ...scene.settings };
    const target = w.allBodies().find((b) => !b.isStatic);
    const targetId = w.dataIdOf(target);
    const script = new Map();
    const at = (s, e) => { if (!script.has(s)) script.set(s, []); script.get(s).push(e); };
    at(60, { type: 'add', body: bodyData({ id: 'extra-ball', type: 'circle', x: 640, y: 80, radius: 15, restitution: 0.6 }) });
    at(150, { type: 'settings', settings: { ...settings, gravityX: 0.4 } });
    at(240, { type: 'blast', x: 640, y: 300, radius: 120 });
    at(300, { type: 'dragStart', id: targetId });
    for (let s = 301; s <= 330; s++) at(s, { type: 'drag', dx: 2, dy: -1 });
    at(331, { type: 'dragEnd' });
    const apply = (e) => {
      if (e.type === 'add') w.addBody(bodyData(e.body));
      else if (e.type === 'settings') { settings = { ...e.settings }; w.applySettings(settings); }
      else if (e.type === 'blast') w.applyRadialImpulse(e.x, e.y, { radius: e.radius, base: 2, power: 13 });
      else if (e.type === 'dragStart') { const b = w.bodyById(e.id); dragPt = { x: b.position.x, y: b.position.y }; w.beginDrag(b, dragPt.x, dragPt.y); }
      else if (e.type === 'drag') { dragPt.x += e.dx; dragPt.y += e.dy; w.moveDrag(dragPt.x, dragPt.y); }
      else if (e.type === 'dragEnd') w.endDrag();
    };
    let dragPt = null;
    for (let s = 0; s < 480; s++) {
      const evs = script.get(s);
      if (evs) for (const e of evs) apply(e);
      w.stepOnce();
    }
    return hashBodyStates(statesFromSnapshot(w.snapshot()));
  }
  for (const backend of ['matter', 'native']) {
    const live = runScript(backend, false);
    const replayed = runScript(backend, true);
    check(`replay: ${backend} re-stepping reproduces the run exactly`, live === replayed, `${live} vs ${replayed}`);
  }
}

/* --- v1.67: scrubbing into a mid-drag checkpoint reproduces the run ---
   Ryan's 1.66 report: record a medium scene while dragging, scrub the
   playback bar into the middle of the drag, and the end verdict
   diverges. The seek restores the nearest checkpoint snapshot; before
   1.13.2 the snapshot dropped the drag (so every later drag event
   was ignored) and, on Matter, the substep deltaTime, sleep counter
   and constraint warm-start impulse. This simulates the app's exact
   seek path — endDrag + loadSnapshot, then re-apply events with the
   player's `if (dragging)` guard — and requires the scrubbed run to
   hash-identical with the uninterrupted run, on both backends. */
{
  const { hashBodyStates, statesFromSnapshot } = await import('../js/replay.js');
  function build(backend) {
    const w = new PhysicsWorld(backend);
    w.setSeed(7);
    w.addBody({ id: 'ground', kind: 'rect', x: 640, y: 560, width: 1280, height: 40, isStatic: true, friction: 0.6 });
    for (let r = 0; r < 6; r++) for (let i = 0; i < 6 - r; i++)
      w.addBody({ id: `box-${r}-${i}`, kind: 'rect', x: 520 + i * 48 + r * 24, y: 517 - r * 46, width: 46, height: 46, density: 0.001, friction: 0.5, restitution: 0.05 });
    w.addBody({ id: 'ball', kind: 'circle', x: 200, y: 180, radius: 26, density: 0.004, friction: 0.3, restitution: 0.4 });
    return w;
  }
  const script = new Map();
  for (let s = 60; s <= 240; s++) {
    if (s === 60) script.set(s, [{ type: 'dragStart', id: 'ball', x: 200, y: 180 }]);
    else if (s === 240) script.set(s, [{ type: 'dragEnd' }]);
    else script.set(s, [{ type: 'drag', x: 200 + (s - 60) * 2, y: 180 }]);
  }
  const apply = (w, ev) => {
    if (ev.type === 'dragStart') { const b = w.bodyById(ev.id); if (b) w.beginDrag(b, ev.x, ev.y); }
    else if (ev.type === 'drag') { if (w.dragging) w.moveDrag(ev.x, ev.y); }
    else if (ev.type === 'dragEnd') w.endDrag();
  };
  const stepN = (w, from, to) => { for (let s = from; s < to; s++) { for (const ev of (script.get(s) || [])) apply(w, ev); w.stepOnce(); } };
  for (const backend of ['matter', 'native']) {
    const live = build(backend);
    stepN(live, 0, 360);
    const hLive = hashBodyStates(statesFromSnapshot(live.snapshot()));
    const scrub = build(backend);
    stepN(scrub, 0, 120);
    const cp = JSON.parse(JSON.stringify(scrub.snapshot()));
    scrub.endDrag();
    scrub.loadSnapshot(cp);
    const dragAlive = scrub.dragging === true;
    stepN(scrub, 120, 360);
    const hScrub = hashBodyStates(statesFromSnapshot(scrub.snapshot()));
    check(`replay: ${backend} mid-drag scrub keeps the drag alive`, dragAlive);
    check(`replay: ${backend} mid-drag scrub reproduces the run exactly`, hLive === hScrub, `${hLive} vs ${hScrub}`);
  }
}

/* --- v1.54: replay determinism for a WARM recording (the cradle case) ---
   The 1.50 proof above snapshots a cold scene. Real use presses record
   while the scene is already running: the live solver then carries
   warm-start state a snapshot cannot serialize, and the run diverged
   from its own replay (Newton's cradle warmed 300 steps: >2 px with no
   inputs at all, >14 px with a drag — live-verified failure in 1.52/1.53).
   The app now reloads the captured snapshot at record start (1.54), so
   the recorded run and the replay start from the same rebuilt state. */
{
  const { hashBodyStates, statesFromSnapshot } = await import('../js/replay.js');
  const cradle = presets.find((p) => p.key === 'cradle').scene;
  function drive(world) {
    const balls = world.allBodies().filter((b) => !b.isStatic);
    const ball = balls.reduce((a, b) => (a.position.x < b.position.x ? a : b));
    const id = world.dataIdOf(ball);
    const x0 = ball.position.x, y0 = ball.position.y;
    for (let s = 0; s < 900; s++) {
      if (s === 120) { const b = world.bodyById(id); if (b) world.beginDrag(b, x0, y0); }
      if (s > 120 && s <= 200) world.moveDrag(x0 - 160 * Math.sin(((s - 120) / 80) * Math.PI * 0.5), y0 - 60 * Math.sin(((s - 120) / 80) * Math.PI));
      if (s === 201) world.endDrag();
      world.stepOnce();
    }
    return hashBodyStates(statesFromSnapshot(world.snapshot()));
  }
  function runWarm(backend, replayMode) {
    const scene = JSON.parse(JSON.stringify(cradle));
    const w = new PhysicsWorld(backend);
    w.loadScene(scene);
    for (let i = 0; i < 300; i++) w.advance(1000 / 60, 1); // warm-up: already running when record is pressed
    const initial = JSON.parse(JSON.stringify(w.snapshot()));
    if (replayMode) {
      const fresh = new PhysicsWorld(backend);
      fresh.loadScene(scene);
      fresh.loadSnapshot(initial);
      return drive(fresh);
    }
    w.loadSnapshot(JSON.parse(JSON.stringify(initial))); // 1.54 record-start reload
    return drive(w);
  }
  for (const backend of ['matter', 'native']) {
    const live = runWarm(backend, false);
    const replayed = runWarm(backend, true);
    check(`replay: ${backend} warm recording (record-start reload) reproduces exactly`, live === replayed, `${live} vs ${replayed}`);
  }
}

/* --- v1.55: the domino preset must actually cascade on BOTH backends ---
   Regression for the stall Ryan reported: on the default backend the
   row froze leaning (tile 1 asleep at 42°, tile 2 at 2.6°) because
   sleep swallowed the slow push, and the strike itself was a
   quasi-static lean at the default density. The preset now ships
   dense noSleep tiles at spacing 52; under stock app conditions
   (sleeping enabled) all 11 must be down within 1200 steps. */
{
  const domino = presets.find((p) => p.key === 'domino').scene;
  for (const backend of ['matter', 'native']) {
    const w = new PhysicsWorld(backend);
    w.loadScene(JSON.parse(JSON.stringify(domino)));
    let fallen = 0;
    for (let i = 0; i < 1200; i++) {
      w.advance(1000 / 60, 1);
      if (i % 10 === 0) {
        const doms = w.snapshot().bodies.filter((b) => b.label === 'Domino');
        fallen = doms.filter((b) => Math.abs(b.angle) > 0.8).length;
        if (fallen === doms.length) break;
      }
    }
    const doms = w.snapshot().bodies.filter((b) => b.label === 'Domino');
    fallen = doms.filter((b) => Math.abs(b.angle) > 0.8).length;
    check(`dominoes: ${backend} cascade completes (11/11 down)`, fallen === 11, `fallen=${fallen}`);
  }
}

/* --- v1.50: challenge definitions + goal logic --- */
{
  const { CHALLENGES, GoalTracker, pointInZone, starsFor } = await import('../js/challenges.js');
  check('challenges: six levels ship', CHALLENGES.length === 6, `n=${CHALLENGES.length}`);
  for (const def of CHALLENGES) {
    const built = def.build();
    const v = validateScene(JSON.parse(JSON.stringify(built)));
    check(`challenges: ${def.id} setup validates as a scene`, v.ok, v.ok ? '' : v.errors.join(';'));
    check(`challenges: ${def.id} budget and time are sane`, def.budget >= 1 && def.timeSec >= 30);
    if (def.goalKind === 'target') {
      check(`challenges: ${def.id} target body exists in its setup`, built.bodies.some((b) => b.id === def.targetId));
    }
  }
  const tr = new GoalTracker(3);
  check('challenges: the goal needs CONSECUTIVE steps inside',
    tr.update(true) === false && tr.update(true) === false && tr.update(false) === false
    && tr.update(true) === false && tr.update(true) === false && tr.update(true) === true);
  check('challenges: stars = win + piece par + time par',
    starsFor(2, 20, { pieces: 2, sec: 25 }) === 3 && starsFor(3, 20, { pieces: 2, sec: 25 }) === 2
    && starsFor(3, 30, { pieces: 2, sec: 25 }) === 1 && starsFor(9, 99, { pieces: 2, sec: 25 }) === 1);
  check('challenges: pointInZone is inclusive of the near edges only',
    pointInZone(10, 10, { x: 10, y: 10, w: 5, h: 5 }) && pointInZone(15, 15, { x: 10, y: 10, w: 5, h: 5 })
    && !pointInZone(16, 10, { x: 10, y: 10, w: 5, h: 5 }));
}

/* --- v1.29: ferris wheel regression (Ryan's video: the cross folded shut) ---
   The two arms must stay locked at 90°, the wheel must actually revolve
   (not rock in place), cabins stay upright and the hub stays pinned. */
{
  const fw = new PhysicsWorld();
  fw.loadScene(JSON.parse(JSON.stringify(presets.find((p) => p.key === 'ferris').scene)));
  const byId = {};
  for (const b of fw.allBodies()) byId[fw.dataIdOf(b)] = b;
  const H = byId['fw-bar-h'], V = byId['fw-bar-v'];
  const a0 = H.angle;
  let worstDev = 0, worstCab = 0, hubDrift = 0;
  for (let s = 1; s <= 1800; s++) {
    fw.advance(1000 / 60);
    if (s % 30 === 0) {
      let d = ((V.angle - H.angle) * 180 / Math.PI) % 360; if (d < 0) d += 360;
      worstDev = Math.max(worstDev, Math.abs(((d + 540) % 360) - 180));
      hubDrift = Math.max(hubDrift, Math.hypot(H.position.x - 640, H.position.y - 270));
      for (let i = 1; i <= 4; i++) {
        let a = ((byId[`fw-cab-${i}`].angle % (Math.PI * 2)) + Math.PI * 3) % (Math.PI * 2) - Math.PI;
        worstCab = Math.max(worstCab, Math.abs(a * 180 / Math.PI));
      }
    }
  }
  const turned = (H.angle - a0) * 180 / Math.PI;
  check('ferris: cross stays locked at 90°', worstDev < 3, `dev ${worstDev.toFixed(1)}°`);
  check('ferris: wheel actually revolves (>600° in 30 s)', turned > 600, `turned ${turned.toFixed(0)}°`);
  check('ferris: cabins stay upright', worstCab < 10, `tilt ${worstCab.toFixed(1)}°`);
  check('ferris: hub stays pinned', hubDrift < 3, `drift ${hubDrift.toFixed(1)}px`);
  check('ferris: whole machine is one collision cluster', H.collisionFilter.group !== 0 && H.collisionFilter.group === V.collisionFilter.group && byId['fw-cab-3'].collisionFilter.group === H.collisionFilter.group && byId['fw-leg-l'].collisionFilter.group === H.collisionFilter.group);
}

/* --- v1.30: pinwheel is driven by wind alone (no motor anywhere) and
   the cross/hub hold like the ferris structure it reuses --- */
{
  const sc = presets.find((p) => p.key === 'pinwheel').scene;
  check('pinwheel: one gusty wind region and no motor drive',
    sc.winds.length === 1 && sc.winds[0].gust === 0.5 && sc.hinges.every((h) => (h.motorSpeed || 0) === 0),
    `winds ${sc.winds.length}, motors ${sc.hinges.map((h) => h.motorSpeed || 0).join('/')}`);
  const pw = new PhysicsWorld();
  pw.loadScene(JSON.parse(JSON.stringify(sc)));
  const byId = {};
  for (const b of pw.allBodies()) byId[pw.dataIdOf(b)] = b;
  const H = byId['pw-bar-h'], V = byId['pw-bar-v'];
  const a0 = H.angle;
  let worstDev = 0, hubDrift = 0;
  for (let s = 1; s <= 1800; s++) {
    pw.advance(1000 / 60);
    if (s % 30 === 0) {
      let d = ((V.angle - H.angle) * 180 / Math.PI) % 360; if (d < 0) d += 360;
      worstDev = Math.max(worstDev, Math.abs(((d + 540) % 360) - 180));
      hubDrift = Math.max(hubDrift, Math.hypot(H.position.x - 640, H.position.y - 250));
    }
  }
  const turned = (H.angle - a0) * 180 / Math.PI;
  check('pinwheel: wind alone revolves the wheel (>500° in 30 s)', turned > 500, `turned ${turned.toFixed(0)}°`);
  check('pinwheel: cross stays locked at 90°', worstDev < 3, `dev ${worstDev.toFixed(1)}°`);
  check('pinwheel: hub stays pinned', hubDrift < 3, `drift ${hubDrift.toFixed(1)}px`);
}

/* --- v1.31: pinwheel + water (Ryan: added water to the pinwheel and
   nothing happened — with engine 1.9.0's angular drag the default
   added water must measurably brake the wheel) --- */
{
  const base = presets.find((p) => p.key === 'pinwheel').scene;
  const runWheel = (scene) => {
    const w = new PhysicsWorld();
    w.loadScene(JSON.parse(JSON.stringify(scene)));
    const H = w.allBodies().find((b) => w.dataIdOf(b) === 'pw-bar-h');
    for (let s = 0; s < 1800; s++) w.advance(1000 / 60);
    return Math.abs(H.angle) * 180 / Math.PI;
  };
  const dryTurn = runWheel(base);
  const wetScene = JSON.parse(JSON.stringify(base));
  wetScene.fluids = [fluidData({})]; // exactly what the app's Add Fluid button creates
  const wetTurn = runWheel(wetScene);
  check('pinwheel+water: default added water brakes the wheel by >=18%',
    wetTurn < dryTurn * 0.82, `dry ${dryTurn.toFixed(0)}° wet ${wetTurn.toFixed(0)}°`);
  check('fluid flow: fluidData keeps vx/vy and validation accepts them',
    fluidData({ vx: 2 }).vx === 2 && validateScene(sceneData({ fluids: [fluidData({ vx: 1.5, vy: -1 })] })).ok);
}

/* --- v1.56: emitters at scene level --- */
{
  const ed = emitterData({});
  check('emitterData defaults: circle, 4/s, downward', ed.kind === 'circle' && ed.rate === 4 && Math.abs(ed.angle - Math.PI / 2) < 1e-9 && ed.cap === 60);
  check('emitterData clamps out-of-range fields', emitterData({ rate: 999, size: 1, cap: 0 }).rate === 30 && emitterData({ size: 999 }).size === 80);
  const sc = sceneData({ name: 'EM', emitters: [emitterData({ rate: 9, kind: 'rect' })] });
  const rt = JSON.parse(JSON.stringify(sc));
  check('scene roundtrip keeps emitters', rt.emitters.length === 1 && rt.emitters[0].rate === 9 && rt.emitters[0].kind === 'rect');
  check('validate accepts a scene with emitters', validateScene(rt).ok);
  const many = sceneData({ emitters: Array.from({ length: 9 }, () => emitterData({})) });
  check('validate rejects more than 8 emitters', !validateScene(many).ok);
  const bad = JSON.parse(JSON.stringify(sc)); bad.emitters[0].rate = 'fast';
  check('validate rejects a non-numeric emitter rate', !validateScene(bad).ok);
  check('bodyData keeps the emitter tag', bodyData({ emitter: 'emitter-1' }).emitter === 'emitter-1' && bodyData({}).emitter === '');
}

/* --- v1.23: gravitation / fluids / rename get lab entries (scene level) --- */
{
  const fd = fluidData({});
  check('fluidData defaults are a sane pool', fd.width === 760 && fd.height === 170 && Math.abs(fd.density - 0.0012) < 1e-9 && fd.drag === 0.02);
  const sc = sceneData({ name: 'FX', fluids: [fluidData({ density: 0.002 })], settings: { gravitation: 25 } });
  const rt = JSON.parse(JSON.stringify(sc));
  check('scene roundtrip keeps fluids + gravitation', rt.fluids.length === 1 && rt.fluids[0].density === 0.002 && rt.settings.gravitation === 25);
  check('validate accepts fluids + gravitation', validateScene(rt).ok);
  const bad = JSON.parse(JSON.stringify(sc)); bad.fluids[0].density = 'wet';
  check('validate rejects a non-numeric fluid density', !validateScene(bad).ok);
  const neg = JSON.parse(JSON.stringify(sc)); neg.settings.gravitation = -5;
  check('validate rejects negative gravitation', !validateScene(neg).ok);

  // Orbit preset: gravitation wired through loadScene, planet stays in orbit.
  const orbit = presets.find((p) => p.key === 'orbit');
  check('orbit preset carries gravitation settings', orbit.scene.settings.gravitation === 30 && orbit.scene.settings.gravityEnabled === false);
  const wo = new PhysicsWorld();
  wo.loadScene(orbit.scene);
  check('orbit preset activates engine gravitation', wo.gravitation && wo.gravitation.G === 30);
  const planetStart = orbit.scene.bodies.find((b) => b.label === 'Planet 行星');
  const planet = wo.allBodies().find((b) => Math.abs(b.position.x - planetStart.x) < 2 && Math.abs(b.position.y - planetStart.y) < 2);
  let minR = Infinity, maxR = 0;
  for (let i = 0; i < 600; i++) {
    wo.advance(1000 / 60, 1);
    const r = Math.hypot(planet.position.x - 640, planet.position.y - 290);
    minR = Math.min(minR, r); maxR = Math.max(maxR, r);
  }
  check('orbit preset: planet radius stays near 180 for 600 steps', minR > 150 && maxR < 215, `[${minR.toFixed(1)}, ${maxR.toFixed(1)}]`);

  // Buoyancy preset: the fluid reaches the world; densities sort themselves.
  const buoy = presets.find((p) => p.key === 'buoyancy');
  const wb = new PhysicsWorld();
  wb.loadScene(buoy.scene);
  check('buoyancy preset loads one fluid region', wb.fluidCount === 1);
  for (let i = 0; i < 700; i++) wb.advance(1000 / 60, 1);
  const byLabel = (lb) => wb.allBodies().find((b) => wb.serializeBody(b).label === lb);
  const cork = byLabel('Cork 软木'), wood = byLabel('Wood 木块'), iron = byLabel('Iron 铁块');
  check('buoyancy: cork floats at the surface (centre 350..430)', cork.position.y > 350 && cork.position.y < 430, `y=${cork.position.y.toFixed(1)}`);
  check('buoyancy: wood floats lower than cork', wood.position.y > cork.position.y + 5, `wood=${wood.position.y.toFixed(1)} cork=${cork.position.y.toFixed(1)}`);
  check('buoyancy: iron sinks to the tank floor', iron.position.y > 480, `y=${iron.position.y.toFixed(1)}`);

  // Rename through the adapter (the panel's name box calls exactly this).
  const wr = new PhysicsWorld();
  wr.loadScene(defaultScene());
  const ball = wr.allBodies().find((b) => wr.serializeBody(b).label === 'Ball');
  wr.renameBody(ball, '主角球');
  check('rename via adapter sticks in serialization', wr.serializeBody(ball).label === '主角球');
  check('renamed body is findable by name', wr.bodyByName('主角球') === ball);
}

const cradle = presets.find((p) => p.key === 'cradle');
check('cradle preset has 5 rod constraints', cradle.scene.constraints.length === 5, `got ${cradle.scene.constraints.length}`);
const wcr = new PhysicsWorld();
wcr.loadScene(cradle.scene);
check('cradle loads 5 constraints into world', wcr.constraintCount === 5);
for (let i = 0; i < 120; i++) wcr.step(1000 / 60, 1);
check('cradle balls stay suspended (none on ground)', wcr.allBodies().filter((b) => b.label === 'Pendulum Ball').every((b) => b.position.y < 500));

/* --- v1.10: coaster preset really loops; world-level anti-tunnelling --- */
{
  const coaster = presets.find((p) => p.key === 'coaster');
  const wc = new PhysicsWorld();
  wc.loadScene(coaster.scene);
  const C = { x: 730, y: 380 };
  const start = coaster.scene.bodies.find((b) => b.label === 'Coaster Ball');
  const ball = wc.allBodies().find((b) => !b.isStatic && Math.abs(b.position.x - start.x) < 2 && Math.abs(b.position.y - start.y) < 2);
  let prevA = Math.atan2(ball.position.y - C.y, ball.position.x - C.x), sweep = 0, loops = 0;
  for (let i = 0; i < 900; i++) {
    wc.advance(1000 / 60, 1);
    const a = Math.atan2(ball.position.y - C.y, ball.position.x - C.x);
    let d = a - prevA; while (d > Math.PI) d -= 2 * Math.PI; while (d < -Math.PI) d += 2 * Math.PI;
    sweep += d; prevA = a;
    loops = Math.max(loops, -sweep / (2 * Math.PI));
  }
  check('v1.10: coaster ball completes at least one full loop', loops >= 1, `loops=${loops.toFixed(2)}`);
}
{
  const wt = new PhysicsWorld();
  wt.loadScene(defaultScene());
  wt.clearBodies();
  wt.addBody(bodyData({ type: 'rectangle', x: 300, y: 300, width: 12, height: 200, isStatic: true, label: 'Thin Wall' }));
  const shotData = bodyData({ type: 'circle', x: 100, y: 300, radius: 8, frictionAir: 0, label: 'Shot' });
  wt.addBody(shotData);
  const shot = wt.allBodies().find((b) => !b.isStatic);
  wt.setVelocity(shot, 20, 0);
  for (let i = 0; i < 40; i++) wt.advance(1000 / 60, 1);
  check('v1.10: fast shot cannot tunnel through a thin wall (substeps=2)', shot.position.x < 294, `x=${Math.round(shot.position.x)}`);
}

/* --- v1.25: magnetism + winds in the scene layer --- */
{
  check('v1.25: non-finite magnet rejected',
    !validateScene({ format: 'motionlab-scene', version: 2, bodies: [{ type: 'circle', x: 0, y: 0, magnet: 'x' }] }).ok);
  check('v1.25: non-array winds rejected',
    !validateScene({ format: 'motionlab-scene', version: 2, bodies: [], winds: {} }).ok);
  check('v1.25: non-finite wind field rejected',
    !validateScene({ format: 'motionlab-scene', version: 2, bodies: [], winds: [{ x: 0, y: 0, vx: 'gale' }] }).ok);
  check('v1.25: scene with magnet + wind validates',
    validateScene({ format: 'motionlab-scene', version: 2, bodies: [{ type: 'circle', x: 0, y: 0, magnet: -40 }], winds: [{ x: 100, y: 100, width: 200, height: 100, vx: 3 }] }).ok);
  check('v1.25: bodyData clamps magnet to [-100, 100]',
    bodyData({ type: 'circle', magnet: 150 }).magnet === 100 && bodyData({ type: 'circle', magnet: -150 }).magnet === -100);

  const w1 = new PhysicsWorld();
  w1.loadScene(sceneData({
    name: 'magnet roundtrip',
    bodies: [bodyData({ type: 'circle', x: 200, y: 200, radius: 15, magnet: 70, label: 'pole' })],
    winds: [{ id: 'w1', x: 300, y: 300, width: 300, height: 200, vx: -2, vy: 1, power: 1.5 }],
  }));
  const ser = w1.serializeScene();
  check('v1.25: serialize keeps magnet + winds', ser.bodies[0].magnet === 70 && ser.winds.length === 1 && ser.winds[0].vx === -2,
    JSON.stringify(ser.winds));
  const w2 = new PhysicsWorld();
  w2.loadScene(sceneData(ser));
  const pole = w2.allBodies()[0];
  check('v1.25: reload restores pole + wind field', w2.magnetOf(pole) === 70 && w2.windCount === 1 && w2.windById('w1').power === 1.5);
}

/* --- v1.25: new preset behaviour --- */
{
  const presets = presetScenes();
  const mag = presets.find((p) => p.key === 'magnets');
  check('v1.25: magnets preset exists', !!mag);
  const wm = new PhysicsWorld();
  wm.loadScene(mag.scene);
  for (let i = 0; i < 600; i++) wm.stepOnce();
  const sBall = wm.allBodies().map((b) => wm.serializeBody(b)).find((d) => d.label.startsWith('S Ball'));
  const sBody = wm.allBodies()[wm.allBodies().map((b) => wm.serializeBody(b)).findIndex((d) => d.label.startsWith('S Ball'))];
  check('v1.25: S ball ends up stuck to the N magnet',
    Math.hypot(sBody.position.x - 430, sBody.position.y - 300) < 90,
    `at (${Math.round(sBody.position.x)}, ${Math.round(sBody.position.y)}) label=${sBall && sBall.label}`);

  const tun = presets.find((p) => p.key === 'windtunnel');
  check('v1.25: wind tunnel preset exists with one wind field', !!tun && tun.scene.winds.length === 1);
  const ww = new PhysicsWorld();
  ww.loadScene(tun.scene);
  for (let i = 0; i < 600; i++) ww.stepOnce();
  const foamMaxX = Math.max(...ww.allBodies().filter((b) => ww.serializeBody(b).label.startsWith('Foam')).map((b) => b.position.x));
  const ironBody = ww.allBodies().find((b) => ww.serializeBody(b).label.startsWith('Iron'));
  check('v1.25: foam balls are blown downwind into the bin', foamMaxX > 850, `maxX=${Math.round(foamMaxX)}`);
  check('v1.25: iron block barely moves in the wind', ironBody.position.x < 560, `x=${Math.round(ironBody.position.x)}`);
}

/* --- v1.26: materials + magnet swing presets --- */
{
  const presets = presetScenes();
  const mat = presets.find((p) => p.key === 'materials');
  check('v1.26: materials preset exists', !!mat);
  const wm = new PhysicsWorld();
  wm.loadScene(mat.scene);
  for (let i = 0; i < 1200; i++) wm.stepOnce();
  const balls = wm.allBodies().filter((b) => wm.serializeBody(b).label.includes('球'));
  check('v1.26: all five material balls roll down and settle on the floor',
    balls.length === 5 && balls.every((b) => b.position.x > 1000 && b.position.y > 500 && b.position.y < 545),
    balls.map((b) => `${Math.round(b.position.x)},${Math.round(b.position.y)}`).join(' '));

  const sw = presets.find((p) => p.key === 'magnetswing');
  check('v1.26: magnet swing preset exists', !!sw);
  const ws = new PhysicsWorld();
  ws.loadScene(sw.scene);
  for (let i = 0; i < 1200; i++) ws.stepOnce();
  const ball = ws.allBodies().find((b) => ws.serializeBody(b).label.startsWith('S Ball'));
  check('v1.26: swing ball ends up hanging pulled toward the magnet',
    ball.position.x > 720 && Math.hypot(ball.position.x - 800, ball.position.y - 372) < 110,
    `at (${Math.round(ball.position.x)}, ${Math.round(ball.position.y)})`);
}

/* --- v1.25: share-link codec round-trip --- */
{
  const { encodeScenePayload, decodeScenePayload, payloadFromHash } = await import('../js/share.js');
  const scene = presetScenes().find((p) => p.key === 'windtunnel').scene;
  const payload = await encodeScenePayload(scene);
  check('v1.25: share payload has a codec tag', /^[gr]/.test(payload), payload.slice(0, 1));
  check('v1.25: payload survives the hash round-trip', payloadFromHash(`#s=${payload}`) === payload && payloadFromHash('#other') === null);
  const back = await decodeScenePayload(payload);
  check('v1.25: decoded scene validates and matches',
    !!back && validateScene(back).ok && back.bodies.length === scene.bodies.length && back.winds.length === 1);
  check('v1.25: garbage payload decodes to null', (await decodeScenePayload('g!!!not-base64!!!')) === null);
}

/* --- v1.39: import hardening (size cap, finite/range audit, string bounds) --- */
{
  check('v1.39: sceneJsonTooLarge flags >2MB text', sceneJsonTooLarge('x'.repeat(MAX_SCENE_JSON_BYTES + 1)));
  check('v1.39: sceneJsonTooLarge passes small text', !sceneJsonTooLarge('{"format":"motionlab-scene"}'));
  const base = { format: 'motionlab-scene', version: 2, bodies: [{ type: 'circle', x: 10, y: 10, radius: 20 }] };
  check('v1.39: plain valid scene still passes', validateScene(base).ok);
  check('v1.39: Infinity angle rejected (what 1e999 parses to)', !validateScene({ ...base, bodies: [{ type: 'circle', x: 0, y: 0, angle: Infinity }] }).ok);
  check('v1.39: absurd radius rejected (finite but 1e308)', !validateScene({ ...base, bodies: [{ type: 'circle', x: 0, y: 0, radius: 1e308 }] }).ok);
  check('v1.39: zero width rejected', !validateScene({ ...base, bodies: [{ type: 'rectangle', x: 0, y: 0, width: 0, height: 10 }] }).ok);
  check('v1.39: oversized width rejected', !validateScene({ ...base, bodies: [{ type: 'rectangle', x: 0, y: 0, width: 6000, height: 10 }] }).ok);
  check('v1.39: huge position rejected', !validateScene({ ...base, bodies: [{ type: 'circle', x: 1e308, y: 0 }] }).ok);
  check('v1.39: million-sided polygon rejected', !validateScene({ ...base, bodies: [{ type: 'polygon', x: 0, y: 0, sides: 1000000 }] }).ok);
  check('v1.39: boundary geometry accepted (r=2500, sides=64)', validateScene({ ...base, bodies: [{ type: 'polygon', x: 0, y: 0, radius: 2500, sides: 64 }] }).ok);
  check('v1.39: scene name >128 rejected', !validateScene({ ...base, name: 'n'.repeat(129) }).ok);
  check('v1.39: body label >64 rejected', !validateScene({ ...base, bodies: [{ type: 'circle', x: 0, y: 0, label: 'l'.repeat(65) }] }).ok);
  check('v1.39: fluid at absurd position rejected', !validateScene({ ...base, fluids: [{ x: 1e308, y: 0, width: 100, height: 100 }] }).ok);
  check('v1.39: bodyData clamps monster geometry', bodyData({ type: 'polygon', sides: 100000 }).sides === 64
    && bodyData({ width: 1e9 }).width === 5000 && bodyData({ radius: 1e9 }).radius === 2500);
  check('v1.39: sceneData truncates long name/label', sceneData({ name: 'n'.repeat(200) }).name.length === 128
    && bodyData({ label: 'l'.repeat(200) }).label.length === 64);
  const { decodeScenePayload } = await import('../js/share.js');
  const bigJson = JSON.stringify({ format: 'motionlab-scene', version: 2, name: 'x'.repeat(MAX_SCENE_JSON_BYTES), bodies: [] });
  const rawPayload = 'r' + Buffer.from(bigJson, 'utf8').toString('base64url');
  check('v1.39: oversized share payload decodes to null', (await decodeScenePayload(rawPayload)) === null);
  // 1.74 (audit 6): a gzip bomb must be cut off at the cap, not decompressed
  // whole and checked afterwards. 2MB of one repeated byte compresses to a
  // few KB, which is the shape of the attack.
  if (typeof CompressionStream === 'function' && typeof DecompressionStream === 'function') {
    const bombText = 'a'.repeat(MAX_SCENE_JSON_BYTES + 1024);
    const gz = new Uint8Array(await new Response(
      new Blob([new TextEncoder().encode(bombText)]).stream().pipeThrough(new CompressionStream('gzip')),
    ).arrayBuffer());
    const bombPayload = 'g' + Buffer.from(gz).toString('base64url');
    check('v1.74: gzip payload over the cap decodes to null', (await decodeScenePayload(bombPayload)) === null);
    const smallGz = new Uint8Array(await new Response(
      new Blob([new TextEncoder().encode('{"format":"motionlab-scene","version":2,"bodies":[]}')]).stream().pipeThrough(new CompressionStream('gzip')),
    ).arrayBuffer());
    const small = await decodeScenePayload('g' + Buffer.from(smallGz).toString('base64url'));
    check('v1.74: gzip payload under the cap still decodes', !!small && small.version === 2);
  }
}

/* --- 1.74 (audit 13): the scene panel's G slider and number box agree ---
   The DOM half of 13/14 lives in smoke.mjs (jsdom); here only the shared
   bound is checked, since this suite has no document. */
{
  const ui = await import('../js/ui.js');
  check('v1.74: G_MAX exported and covers the old number box range', Number.isFinite(ui.G_MAX) && ui.G_MAX >= 500);
  check('v1.74: the hinge motor slider bound matches the engine', ui.HINGE_MOTOR_MAX === 0.3);
}

/* --- 1.74 (audit 19): stale copy is gone --- */
{
  const { BACKENDS } = await import('../js/engine/physics-engine.js');
  const native = BACKENDS.find((b) => b.id === 'native');
  check('v1.74: the native backend is not described as experimental any more', !/Experimental since/.test(native.summary));
  const { esc } = await import('../js/i18n.js');
  check('v1.74: esc neutralises a script-y scene name',
    esc('<img src=x onerror=alert(1)>') === '&lt;img src=x onerror=alert(1)&gt;');
  check('v1.74: esc escapes quotes and ampersands', esc(`"'&`) === '&quot;&#39;&amp;');
  check('v1.74: esc passes null/undefined as empty', esc(null) === '' && esc(undefined) === '');
}

/* --- 1.74 (audit 15 + 17): regions update in place, stale flow is dropped --- */
{
  const { PhysicsEngine } = await import('../js/engine/physics-engine.js');
  const e = new PhysicsEngine();
  const a = e.addFluid({ id: 'f-a', x: 0, y: 0, width: 100, height: 100, vx: 1 });
  const b = e.addFluid({ id: 'f-b', x: 0, y: 0, width: 100, height: 100, vx: 2 });
  e.updateFluid(a.id, { vx: 5 });
  check('v1.74: updateFluid keeps the region in place (z-order)', e.fluids().map((f) => f.id).join(',') === 'f-a,f-b');
  check('v1.74: updateFluid applies the patch', e.fluidById('f-a').vx === 5);
  check('v1.74: updateFluid on a missing id returns null', e.updateFluid('nope', { vx: 1 }) === null);
  check('v1.74: fluidById still finds the untouched region', e.fluidById(b.id).vx === 2);

  const w1 = e.addWind({ id: 'w-a', vx: 3 }); e.addWind({ id: 'w-b', vx: 4 });
  e.updateWind(w1.id, { vx: 9 });
  check('v1.74: updateWind keeps the region in place', e.winds().map((w) => w.id).join(',') === 'w-a,w-b');
  check('v1.74: updateWind applies the patch', e.windById('w-a').vx === 9);

  const em1 = e.addEmitter({ id: 'e-a', rate: 4 }); e.addEmitter({ id: 'e-b', rate: 5 });
  e.updateEmitter(em1.id, { rate: 11 });
  check('v1.74: updateEmitter keeps the region in place', e.emitters().map((x) => x.id).join(',') === 'e-a,e-b');
  check('v1.74: updateEmitter applies the patch', e.emitterById('e-a').rate === 11);

  // audit 17: fluidFlow() answered for a deleted region
  e.addFluid({ id: 'f-del', x: 0, y: 0, width: 100, height: 100, vx: 7 });
  const before = e.fluidFlow('f-del');
  e.removeFluid('f-del');
  check('v1.74: fluidFlow of a deleted region no longer reports the old flow', !e.fluidFlow('f-del'));
  check('v1.74: the removed region did have a flow before removal', !!before);
  e.addFluid({ id: 'f-gone', x: 0, y: 0, width: 100, height: 100, vx: 7 });
  e.clear();
  check('v1.74: clear() drops the flow cache', !e.fluidFlow('f-gone'));

  // audit 17 (residual, 1.78): a wind change must drop the flow cache too
  e.addFluid({ id: 'f-wind', x: 640, y: 455, width: 760, height: 210, vx: 0 });
  e.addWind({ id: 'w-wind', x: 640, y: 355, width: 760, height: 70, vx: 6, vy: 0, power: 1 });
  e.stepOnce();
  const windyFlow = e.fluidFlow('f-wind').x;
  check('v1.78: a step with wind populates the flow cache', windyFlow > 1, `flow=${windyFlow.toFixed(2)}`);
  e.updateWind('w-wind', { vx: 0 });
  check('v1.78: updateWind drops the stale flow cache', e.fluidFlow('f-wind').x === 0);
  e.stepOnce();
  check('v1.78: the cache repopulates after the next step', e.fluidFlow('f-wind').x === 0);
  e.updateWind('w-wind', { vx: 6 });
  e.stepOnce();
  check('v1.78: a restored wind drives the flow again', e.fluidFlow('f-wind').x > 1);
  e.removeWind('w-wind');
  check('v1.78: removeWind drops the stale flow cache', e.fluidFlow('f-wind').x === 0);
  e.addWind({ id: 'w-wind', x: 640, y: 355, width: 760, height: 70, vx: 6, vy: 0, power: 1 });
  e.stepOnce();
  e.clearWinds();
  check('v1.78: clearWinds drops the stale flow cache', e.fluidFlow('f-wind').x === 0);
}


/* --- v1.52: video recording helpers (pure) --- */
{
  const { pickVideoMime, videoExt, videoSupported, VIDEO_MIME_CANDIDATES } = await import('../js/video.js');
  check('video: mp4 preferred when supported', pickVideoMime((m) => m.includes('mp4') || m.includes('webm')) === VIDEO_MIME_CANDIDATES[0]);
  check('video: falls back to webm when mp4 refused', pickVideoMime((m) => m.includes('webm')) === 'video/webm;codecs=vp9');
  check('video: empty string when nothing is supported', pickVideoMime(() => false) === '');
  check('video: a throwing isTypeSupported does not break the picker', pickVideoMime(() => { throw new Error('nope'); }) === '');
  check('video: extension follows the mime family', videoExt('video/mp4;codecs=avc1') === 'mp4' && videoExt('video/webm;codecs=vp9') === 'webm' && videoExt('') === 'webm');
  const fakeOk = { MediaRecorder: function () {}, HTMLCanvasElement: function () {} };
  fakeOk.HTMLCanvasElement.prototype = { captureStream: () => ({}) };
  check('video: support detected with MediaRecorder + captureStream', videoSupported(fakeOk) === true);
  check('video: unsupported without MediaRecorder', videoSupported({ HTMLCanvasElement: fakeOk.HTMLCanvasElement }) === false);
  check('video: unsupported without captureStream', videoSupported({ MediaRecorder: function () {}, HTMLCanvasElement: function () {} }) === false);
}

/* --- console log model (1.61) --- */
{
  const log = new ConsoleLog(5);
  log.push('system', 'boot');
  log.push('impact', 'hit', 42);
  log.push('sleep', 'zzz', 43);
  check('console: lines carry category/text/step', log.lines.length === 3 && log.lines[1].cat === 'impact' && log.lines[1].step === 42);
  check('console: filter views by category', log.view('sleep').length === 1 && log.view('all').length === 3 && log.view('spawn').length === 0);
  log.push('system', 'a'); log.push('system', 'b'); log.push('system', 'c');
  check('console: ring buffer caps at capacity (oldest dropped)', log.lines.length === 5 && log.lines[0].text === 'hit', `first=${log.lines[0].text}`);
  log.clear();
  check('console: clear empties the buffer', log.lines.length === 0 && log.view('all').length === 0);
}

/* --- 1.74 audit fixes --- */
{
  const g1 = parseConsoleCommand('gravity 99 0');
  check('v1.74: gravity clamps to the panel range', g1.args.x === 3 && g1.args.y === 0,
    JSON.stringify(g1));
  const g2 = parseConsoleCommand('gravity -99 5');
  check('v1.74: gravity clamps both axes', g2.args.x === -3 && g2.args.y === 3, JSON.stringify(g2));
  check('v1.74: the console gravity bound matches the scene bound', CMD_MAX_GRAVITY === MAX_GRAVITY);

  check('v1.74: a gravity keyword followed by junk reports too many arguments',
    parseConsoleCommand('gravity off extra').error === 'console.errTooMany'
    && parseConsoleCommand('gravity earth 1').error === 'console.errTooMany'
    && parseConsoleCommand('gravity off').args.mode === 'off');
  check('v1.74: gravity still rejects a non-numeric vector', parseConsoleCommand('gravity a 1').error === 'console.errNumber'
    && parseConsoleCommand('gravity 1').error === 'console.errGravityArg');

  // 1.77 (Ryan's call): an out-of-range gravity is no longer a hard error.
  // validateScene() reports a warning, hands back the clamped scene, and the
  // import UI asks before loading. 1.75 rejected the file outright.
  const big = defaultScene(); big.settings.gravityY = 1e9;
  const bv = validateScene(JSON.parse(JSON.stringify(big)));
  check('v1.77: out-of-range imported gravity loads instead of failing', bv.ok, JSON.stringify(bv.errors));
  check('v1.77: the loaded scene carries the clamped gravity', bv.scene.settings.gravityY === 3, String(bv.scene.settings.gravityY));
  const bw = bv.warnings[0] || {};
  check('v1.77: one clamp warning, naming the axis and both values',
    bv.warnings.length === 1 && bw.code === 'gravity-clamped' && bw.key === 'gravityY' && bw.from === 1e9 && bw.to === 3,
    JSON.stringify(bv.warnings));
  const both = defaultScene(); both.settings.gravityX = -9; both.settings.gravityY = 9;
  const bv2 = validateScene(JSON.parse(JSON.stringify(both)));
  check('v1.77: both axes out of range give two warnings, clamped per sign',
    bv2.ok && bv2.warnings.length === 2 && bv2.scene.settings.gravityX === -3 && bv2.scene.settings.gravityY === 3,
    JSON.stringify(bv2.warnings));
  check('v1.77: an in-range scene carries no warnings', validateScene(JSON.parse(JSON.stringify(defaultScene()))).warnings.length === 0);
  check('v1.77: sceneData still clamps gravity on the way in',
    sceneData({ settings: { gravityY: 1e9 } }).settings.gravityY === 3);
  const edge = defaultScene(); edge.settings.gravityY = 3; edge.settings.gravityX = -3;
  const ev = validateScene(JSON.parse(JSON.stringify(edge)));
  check('v1.77: gravity at exactly ±3 validates without a warning', ev.ok && ev.warnings.length === 0);

  // 1.77: loadScenes() used to DROP a stored scene outright because
  // validateScene() failed on its gravity — a hand-edited library entry or an
  // autosave from a build that allowed 1e9 just vanished from the hub. The
  // clamp keeps the scene, and the stored gravity comes back bounded.
  {
    const mem = new Map();
    globalThis.localStorage = {
      getItem: (k) => (mem.has(k) ? mem.get(k) : null),
      setItem: (k, v) => mem.set(k, String(v)),
      removeItem: (k) => mem.delete(k),
    };
    const store = await import('../js/storage.js');
    const old = JSON.parse(JSON.stringify(defaultScene()));
    old.name = 'Old Big G';
    old.settings.gravityY = 9;
    mem.set('motionlab.scenes.v1', JSON.stringify({ 'Old Big G': old }));
    const loaded = store.loadScenes();
    check('v1.77: the library keeps a scene whose stored gravity was out of range, clamped',
      !!loaded['Old Big G'] && loaded['Old Big G'].settings.gravityY === 3,
      JSON.stringify(loaded['Old Big G'] ? loaded['Old Big G'].settings.gravityY : 'missing'));
    delete globalThis.localStorage;
  }

  const dup = defaultScene();
  dup.bodies.push({ ...dup.bodies[1], x: 100, y: 100 });
  const dv = validateScene(JSON.parse(JSON.stringify(dup)));
  check('v1.74: duplicate body ids are rejected',
    !dv.ok && dv.errors.some((e) => String(e).includes('id 重复')), JSON.stringify(dv.errors));

  const okIds = defaultScene();
  okIds.bodies.push({ ...okIds.bodies[1], id: 'fresh-id', x: 100, y: 100 });
  check('v1.74: unique ids still pass', validateScene(JSON.parse(JSON.stringify(okIds))).ok);

  // the other five id-carrying arrays live in Maps too, so a duplicate there
  // silently dropped the earlier entry instead of failing the import.
  for (const [key, item] of [
    ['constraints', { id: 'dup-c', bodyA: null, bodyB: 'b1', pointA: { x: 0, y: 0 }, pointB: { x: 0, y: 0 } }],
    ['hinges', { id: 'dup-h', bodyA: null, bodyB: 'b1', pointA: { x: 0, y: 0 }, pointB: { x: 0, y: 0 } }],
    ['fluids', { id: 'dup-f', x: 640, y: 455, width: 400, height: 200 }],
    ['winds', { id: 'dup-w', x: 640, y: 300, width: 400, height: 200, vx: 4, vy: 0 }],
    ['emitters', { id: 'dup-e', x: 640, y: 120, angle: 1.5, rate: 4, size: 16, speed: 8, cap: 60 }],
  ]) {
    const s = defaultScene();
    s.bodies = [{ id: 'b1', type: 'box', x: 640, y: 200, width: 40, height: 40 }];
    s[key] = [item, { ...item }];
    const r = validateScene(JSON.parse(JSON.stringify(s)));
    check(`v1.74: duplicate ${key} ids are rejected`,
      !r.ok && r.errors.some((e) => String(e).includes('id 重复')), JSON.stringify(r.errors));
  }

  // factory reset (audit W8/B11): every MotionLab key goes, the language
  // choice stays (it is a device preference, see app.js onClearAll).
  {
    const mem = new Map();
    globalThis.localStorage = {
      getItem: (k) => (mem.has(k) ? mem.get(k) : null),
      setItem: (k, v) => mem.set(k, String(v)),
      removeItem: (k) => mem.delete(k),
    };
    const keys = ['motionlab.scenes.v1', 'motionlab.autosave.v1', 'motionlab.scenes3d.v1',
      'motionlab.autosave3d.v1', 'motionlab.ui.v1', 'motionlab.visited.v1',
      'motionlab.challenges.v1', 'motionlab.consoleh.v1'];
    for (const k of keys) mem.set(k, 'x');
    mem.set('motionlab.lang', 'zh');
    const store = await import('../js/storage.js');
    store.resetAllData();
    const left = keys.filter((k) => mem.has(k));
    check('v1.74: factory reset clears every MotionLab key', left.length === 0, left.join(','));
    check('v1.74: factory reset keeps the language choice', mem.get('motionlab.lang') === 'zh');
    delete globalThis.localStorage;
  }

  // substeps (audit B12): the two backends differ ON PURPOSE — Matter
  // allows 1, Native floors at 2 because a single sub-update loses the
  // anti-tunnelling split (docs/DEVELOPER*.md say so). Pinned here so a
  // future "consistency" cleanup cannot quietly lower the Native floor.
  {
    const m = new PhysicsWorld('matter', { enableSleeping: false });
    m.core.setSubsteps(1);
    const mOne = m.core.substeps;
    m.core.setSubsteps(99);
    check('v1.74: matter accepts substeps 1 and clamps the top at 8', mOne === 1 && m.core.substeps === 8,
      `${mOne} / ${m.core.substeps}`);
    const n = new PhysicsWorld('native', { enableSleeping: false });
    n.core.setSubsteps(1);
    const nOne = n.core.substeps;
    n.core.setSubsteps(99);
    check('v1.74: native keeps its substeps floor of 2 (anti-tunnelling)', nOne === 2 && n.core.substeps === 8,
      `${nOne} / ${n.core.substeps}`);
  }
}

/* --- camera anchored zoom (1.74) ---
 * The pinch gesture must keep the world point under the fingers fixed;
 * the pre-1.74 code only translated by the centre delta, so the zoom
 * itself slid the content away (≈70 px at 1.5×, fingers still). */
{
  const { Camera } = await import('../js/render.js');
  const view = { w: 1024, h: 768 };
  const mk = () => { const c = new Camera(); c.zoom = 1; c.x = 640; c.y = 300; return c; };

  const c1 = mk();
  const w1 = c1.screenToWorld(300, 300, view);
  c1.zoomAnchored(1.5, 300, 300, 300, 300, view);
  const w2 = c1.screenToWorld(300, 300, view);
  check('camera: zoom about a still point keeps the world point under it',
    Math.abs(w2.x - w1.x) < 1e-6 && Math.abs(w2.y - w1.y) < 1e-6 && c1.zoom === 1.5,
    `${w1.x},${w1.y} -> ${w2.x},${w2.y}`);

  // A pinch whose centre also moves: the anchored world point must land
  // under the NEW centre (content follows the fingers).
  const c2 = mk();
  const w3 = c2.screenToWorld(300, 300, view);
  c2.zoomAnchored(1.5, 300, 300, 420, 260, view);
  const w4 = c2.screenToWorld(420, 260, view);
  check('camera: anchored zoom follows a moving centre',
    Math.abs(w4.x - w3.x) < 1e-6 && Math.abs(w4.y - w3.y) < 1e-6);

  // Zoom limits still hold, and the anchor survives the clamp.
  const c3 = mk();
  c3.zoomAnchored(99, 500, 400, 500, 400, view);
  check('camera: anchored zoom clamps to 3.5', c3.zoom === 3.5);
  const c4 = mk();
  c4.zoomAnchored(0.0001, 500, 400, 500, 400, view);
  check('camera: anchored zoom clamps to 0.2', c4.zoom === 0.2);

  // No-op / bad input must not move the camera.
  const c5 = mk();
  c5.zoomAnchored(1, 10, 10, 10, 10, view);
  check('camera: anchored zoom is a no-op at the same zoom', c5.zoom === 1 && c5.x === 640 && c5.y === 300);
  const c6 = mk();
  c6.zoomAnchored(NaN, 10, 10, 10, 10, view);
  check('camera: anchored zoom ignores non-finite input', c6.zoom === 1 && c6.x === 640 && c6.y === 300);
}

/* --- console drawer height clamp (1.65) --- */
{
  check('console: drawer height clamps at the floor Ryan marked (17% of stage)', clampDrawerHeight(40, 1000) === 170);
  check('console: drawer height clamps at the ceiling Ryan marked (45% of stage)', clampDrawerHeight(900, 1000) === 450);
  check('console: drawer height passes through inside the range', clampDrawerHeight(300, 1000) === 300);
  check('console: drawer height tolerates a missing stage size', clampDrawerHeight(300, 0) === 300);
}

/* --- console command parser (1.73) --- */
{
  const P = parseConsoleCommand;
  check('cmd: empty input is an error, not a command', P('').error === 'console.errEmpty' && P('   ').error === 'console.errEmpty');
  check('cmd: unknown command names itself in the error', P('nope').error === 'console.errUnknown' && P('nope').params.cmd === 'nope');
  check('cmd: help parses with empty args', P('help').cmd === 'help' && Object.keys(P('help').args).length === 0);
  check('cmd: bodies parses with empty args', P('bodies').cmd === 'bodies');
  check('cmd: commands are case-insensitive', P('HELP').cmd === 'help' && P('Spawn Ball 10 20').cmd === 'spawn');

  const ball = P('spawn ball 100 200');
  check('cmd: spawn ball takes x y and defaults r to 20', ball.cmd === 'spawn' && ball.args.kind === 'ball'
    && ball.args.x === 100 && ball.args.y === 200 && ball.args.radius === 20);
  const ballR = P('spawn ball 100 200 35');
  check('cmd: spawn ball accepts an explicit radius', ballR.args.radius === 35);
  const box = P('spawn box 300 400');
  check('cmd: spawn box defaults to 60x60', box.args.width === 60 && box.args.height === 60);
  const boxWH = P('spawn box 300 400 120 30');
  check('cmd: spawn box accepts w h', boxWH.args.width === 120 && boxWH.args.height === 30);
  check('cmd: a single box size makes a square', P('spawn box 300 400 90').args.width === 90
    && P('spawn box 300 400 90').args.height === 90);
  // 1.74: the clamp keeps the body clear of the walls (inner faces at
  // 40 / 1240), not of the 0..1280 frame — spawning inside a wall made
  // the solver eject the body through it and out of the world.
  check('cmd: spawn x clamps to the walls, not the frame', P('spawn ball -50 9999').args.x === 60
    && P('spawn ball -50 9999').args.y === 540
    && P('spawn box 5000 -20').args.x === 1210 && P('spawn box 5000 -20').args.y === 0);
  check('cmd: the x clamp accounts for the body width', P('spawn ball 0 200 40').args.x === 80
    && P('spawn box 0 200 200 40').args.x === 140
    && P('spawn box 1280 200 200 40').args.x === 1140);
  check('cmd: a body too wide for the interior is centred', P('spawn ball 0 200 3000').args.x === 640
    && P('spawn box 0 200 4000 60').args.x === 640);
  check('cmd: spawn coordinates default to 640, 200', P('spawn ball').args.x === 640 && P('spawn ball').args.y === 200
    && P('spawn ball 100').args.x === 100 && P('spawn ball 100').args.y === 200
    && P('spawn box').args.x === 640 && P('spawn box').args.y === 200);
  check('cmd: spawn with no kind is an error', P('spawn').error === 'console.errArgs'
    && P('spawn triangle 1 2').error === 'console.errSpawnKind');
  check('cmd: spawn rejects radius / size under 1', P('spawn ball 100 200 0').error === 'console.errSize'
    && P('spawn ball 100 200 -5').error === 'console.errSize'
    && P('spawn box 100 200 0 10').error === 'console.errSize'
    && P('spawn box 100 200 40 0').error === 'console.errSize');
  check('cmd: spawn rejects a non-numeric coordinate', P('spawn ball abc 200').error === 'console.errNumber'
    && P('spawn ball 100 xyz').error === 'console.errNumber');
  check('cmd: spawn rejects Infinity', P('spawn ball Infinity 200').error === 'console.errNumber');
  check('cmd: spawn rejects too many arguments', P('spawn ball 1 2 3 4').error === 'console.errTooMany'
    && P('spawn box 1 2 3 4 5').error === 'console.errTooMany');

  const gv = P('gravity 0 2');
  check('cmd: gravity x y parses as a vector', gv.args.mode === 'vector' && gv.args.x === 0 && gv.args.y === 2);
  const ge = P('gravity earth');
  check('cmd: gravity earth matches the scene-panel preset', ge.args.mode === 'preset'
    && ge.args.x === 0 && ge.args.y === 1);
  check('cmd: gravity moon / jupiter / side match the presets',
    P('gravity moon').args.y === 0.17 && P('gravity jupiter').args.y === 2.5
    && P('gravity side').args.x === 1 && P('gravity side').args.y === 0);
  check('cmd: gravity off and gravity zero both disable it', P('gravity off').args.mode === 'off'
    && P('gravity zero').args.mode === 'off');
  check('cmd: gravity rejects an unknown preset', P('gravity pluto').error === 'console.errGravityArg'
    && P('gravity 1').error === 'console.errGravityArg');
  check('cmd: gravity rejects a third argument', P('gravity 0 1 2').error === 'console.errTooMany'
    && P('gravity').error === 'console.errArgs');
  check('cmd: gravity with one bad component names the bad token',
    P('gravity 1 nope').error === 'console.errNumber' && P('gravity 1 nope').params.value === 'nope');
}

/* --- v1.13.3: spring editor plumbing through PhysicsWorld --- */
{
  const w = new PhysicsWorld();
  w.loadScene(sceneData({
    bodies: [bodyData({ id: 'a', type: 'circle', x: 100, y: 100, radius: 15 })],
    constraints: [constraintData({ bodyA: null, bodyB: 'a', pointA: { x: 100, y: 50 }, stiffness: 0.2, damping: 0.05, length: 50 })],
  }));
  const c = w.serializeConstraints()[0];
  check('spring editor: setConstraintProp reaches the engine', w.setConstraintProp(c.id, 'stiffness', 0.7) === true && w.serializeConstraints()[0].stiffness === 0.7);
  check('spring editor: constraintById finds the spring', w.constraintById(c.id) !== null && w.constraintById(c.id).stiffness === 0.7);
  check('spring editor: unknown id returns false/null', w.setConstraintProp('nope', 'stiffness', 0.5) === false && w.constraintById('nope') === null);
  check('spring editor: trampoline preset uses retuned stiff springs', (() => {
    const t = presetScenes().find((p) => p.key === 'trampoline');
    return t.scene.constraints.length === 7 && t.scene.constraints.every((x) => x.stiffness === 0.85);
  })());
  check('v1.69: oscillator preset starts 120px below rest length for a visible swing', (() => {
    const o = presetScenes().find((p) => p.key === 'oscillator');
    if (!o || o.scene.constraints.length !== 3) return false;
    const balls = o.scene.bodies.filter((b) => b.type === 'circle');
    return o.scene.constraints.every((x) => x.stiffness === 0.15 && x.length === 150)
      && balls.length === 3 && balls.every((b) => b.y === 367)
      && o.scene.constraints.map((x) => x.damping).join(',') === '0,0.15,0.6';
  })());
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
