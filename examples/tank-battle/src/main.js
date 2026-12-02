// Shell + main loop. Owns canvas sizing, RAF, fixed-step simulation, mode machine,
// feel layers (screen shake / hitstop / muzzle flash / recoil punch), hi-score, call order.
import { VIEW_W, VIEW_H, RULES, PALETTE } from './config.js';
import { createLevel, drawGround, drawCover } from './level.js';
import { resetStage, updateGameplay, drawGameplay } from './tanks.js';
import { mountHud, updateHud, drawOverlay } from './hud.js';
import { initAudio, sfx, toggleMute, setAudioPaused } from './audio.js';
import { attachInput } from './input.js';

const HISCORE_KEY = 'tank-battle-hiscore';
const MAX_DPR = 2;

/* ---------------- timing ---------------- */

// Fixed physics step. 120Hz looks smoother than 60Hz for a 140px/s tank and divides
// evenly into 60Hz displays (2 steps/frame); 120/144Hz displays just get 1 or 0.
const STEP_MS = 1000 / 120;
// Hard ceiling on catch-up work per frame: 8 steps = 66ms of sim. Prevents the
// spiral of death and, with a fixed dt, makes tunnelling impossible by construction.
const MAX_STEPS_PER_FRAME = 8;
// Any single frame longer than this is a stall (tab switch, debugger, GC pause):
// we simulate a bounded slice and throw the rest away so nothing teleports.
const MAX_FRAME_MS = 120;

/* ---------------- feel tuning (all magnitudes live here) ---------------- */

const FEEL = {
  shakeScale: 1,        // multiplier on game.shake (px); 0 disables shake entirely
  shakeMaxPx: 10,       // clamp, so a stacked explosion cannot throw the camera
  hitstopSmallMs: 34,   // bullet-on-tank
  hitstopMediumMs: 52,  // tank destroyed
  hitstopBigMs: 70,     // base hit / player death
  hitstopMaxMs: 80,     // hard cap from the brief
  punchPx: 3.2,         // camera kick on player fire
  punchMs: 90,
  muzzleMs: 75,
  fireBufferMs: 140,    // an early fire press is remembered this long
};

const reduceQuery = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;
let motionOK = !(reduceQuery && reduceQuery.matches);
if (reduceQuery && typeof reduceQuery.addEventListener === 'function') {
  reduceQuery.addEventListener('change', (e) => {
    motionOK = !e.matches;
    if (!motionOK) {
      game.shake = 0;
      feel.punchLeft = 0;
      feel.hitstopLeft = 0;
    }
  });
}

const canvas = document.getElementById('game');
const hudRoot = document.getElementById('hud');
const ctx = canvas.getContext('2d', { alpha: false });

/* ---------------- state ---------------- */

const game = {
  mode: 'title', // title | playing | paused | stageclear | gameover | victory
  stage: 1,
  score: 0,
  hiScore: loadHiScore(),
  lives: RULES.lives,
  time: 0,
  level: null,
  baseBroken: false,
  player: null,
  enemies: [],
  bullets: [],
  powerups: [],
  effects: [],
  queued: 0,
  playerLevel: 1,
  keys: new Set(),
  pressed: new Set(),
  shake: 0,
  shakeScale: FEEL.shakeScale, // configurable from the console / other modules
};

// A level to render behind the title / overlays before the run starts.
try {
  game.level = createLevel(1);
} catch (err) {
  console.warn('[main] createLevel failed, empty field', err);
}

/* ---------------- canvas sizing ---------------- */

let dpr = 1;

function resize() {
  dpr = Math.min(window.devicePixelRatio || 1, MAX_DPR);
  const w = Math.round(VIEW_W * dpr);
  const h = Math.round(VIEW_H * dpr);
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
  canvas.style.aspectRatio = '1 / 1';
}

resize();
window.addEventListener('resize', resize);

/* ---------------- hi-score ---------------- */

function loadHiScore() {
  try {
    const raw = window.localStorage.getItem(HISCORE_KEY);
    const n = Number.parseInt(raw ?? '', 10);
    return Number.isFinite(n) && n > 0 ? n : 0;
  } catch {
    return 0;
  }
}

let hiDirty = false;
let hiSavedAt = 0;

function saveHiScore() {
  try {
    // Monotonic merge: never let a stale tab write a lower score than is stored.
    const best = Math.max(loadHiScore(), game.hiScore);
    game.hiScore = best;
    window.localStorage.setItem(HISCORE_KEY, String(best));
    hiSavedAt = performance.now();
  } catch {
    /* storage blocked (private mode) — keep playing */
  }
  hiDirty = false;
}

/* ---------------- modes ---------------- */

let clearElapsed = 0; // ms spent on the stage-clear screen
const STAGE_CLEAR_AUTO_MS = 2000;

function resetClock() {
  acc = 0;
  feel.hitstopLeft = 0;
  feel.punchLeft = 0;
  last = performance.now();
}

function beginRun() {
  try { initAudio(); } catch { /* audio optional */ }
  game.score = 0;
  game.lives = RULES.lives;
  game.stage = 1;
  game.playerLevel = 1;
  game.time = 0;
  game.shake = 0;
  game.baseBroken = false;
  resetStage(game, 1);
  game.mode = 'playing';
  clearElapsed = 0;
  resetClock();
  feel.playerShots = 0;
  setAudioPaused(false);
  sfx('start');
}

function advanceStage() {
  const next = game.stage + 1;
  if (next > RULES.stages) {
    game.mode = 'victory';
    game.shake = 0;
    if (game.score > game.hiScore) { game.hiScore = game.score; hiDirty = true; }
    resetClock();
    return;
  }
  game.stage = next;
  game.time = 0;
  game.shake = 0;
  game.baseBroken = false;
  resetStage(game, next);
  game.mode = 'playing';
  clearElapsed = 0;
  resetClock();
  feel.playerShots = 0;
  sfx('start');
}

// Pause/unpause is the single funnel for P, Esc, blur, tab hide and the touch button.
function setMode(next) {
  if (game.mode === next) return;
  const wasPaused = game.mode === 'paused';
  game.mode = next;
  resetClock();
  if (next === 'paused') {
    game.keys.clear();
    setAudioPaused(true);
  } else if (wasPaused) {
    game.keys.clear();
    setAudioPaused(false);
  }
}

function handleKeys() {
  const p = game.pressed;
  const mode = game.mode;

  if (p.has('m')) toggleMute();

  if (p.has('r') && mode !== 'title') {
    beginRun();
    return;
  }

  if (p.has('p') || p.has('Escape')) {
    if (mode === 'playing') setMode('paused');
    else if (mode === 'paused') setMode('playing');
  }

  if (p.has('Enter')) {
    if (mode === 'title') beginRun();
    else if (mode === 'stageclear') advanceStage();
    else if (mode === 'gameover' || mode === 'victory') beginRun();
  }
}

/* ---------------- feel layer ---------------- */

const DIR_VEC = {
  up: { x: 0, y: -1, a: -Math.PI / 2 },
  down: { x: 0, y: 1, a: Math.PI / 2 },
  left: { x: -1, y: 0, a: Math.PI },
  right: { x: 1, y: 0, a: 0 },
};

const feel = {
  lastShake: 0,
  hitstopLeft: 0,
  punchLeft: 0,
  punchX: 0,
  punchY: 0,
  muzzleLeft: 0,
  muzzle: null, // { x, y, a }
  playerShots: 0, // bullets observed last frame, used to detect a new shot
};

function playerBullets(gameRef) {
  const list = gameRef.bullets;
  if (!Array.isArray(list)) return [];
  const out = [];
  for (let i = 0; i < list.length; i++) {
    const b = list[i];
    if (b && b.alive !== false && b.owner === 'player') out.push(b);
  }
  return out;
}

function armMuzzleFromState() {
  const p = game.player;
  if (!p) return;
  const v = DIR_VEC[p.dir] || DIR_VEC.up;
  feel.muzzle = { x: p.x + v.x * 20, y: p.y + v.y * 20, a: v.a };
  feel.muzzleLeft = FEEL.muzzleMs;
  feel.punchLeft = FEEL.punchMs;
  feel.punchX = -v.x * FEEL.punchPx;
  feel.punchY = -v.y * FEEL.punchPx;
}

// Runs once per frame, after the physics steps: reads the world, never writes gameplay state
// except game.shake (which main.js owns and decays).
function syncFeel(frameMs) {
  // 1. new player bullet => muzzle flash + camera kick
  const shots = playerBullets(game).length;
  if (shots > feel.playerShots) armMuzzleFromState();
  feel.playerShots = shots;

  // 2. a shake spike means tanks.js registered an impact: freeze a few ms for weight
  const shake = game.shake || 0;
  if (motionOK && shake > feel.lastShake + 1.5) {
    let ms = FEEL.hitstopSmallMs;
    if (shake >= 11) ms = FEEL.hitstopBigMs;
    else if (shake >= 8) ms = FEEL.hitstopMediumMs;
    feel.hitstopLeft = Math.min(FEEL.hitstopMaxMs, Math.max(feel.hitstopLeft, ms));
  }
  feel.lastShake = shake;

  // 3. real-time decay so the shake settles even while hitstop freezes the sim
  if (shake > 0) {
    const next = shake * Math.exp(-frameMs / 110);
    game.shake = next < 0.15 ? 0 : next;
  } else if (game.shake !== 0) {
    game.shake = 0;
  }

  if (feel.punchLeft > 0) feel.punchLeft = Math.max(0, feel.punchLeft - frameMs);
  if (feel.muzzleLeft > 0) feel.muzzleLeft = Math.max(0, feel.muzzleLeft - frameMs);
}

// Smooth pseudo-noise instead of per-frame Math.random(): a random offset every frame
// reads as "vibrating", a 2-sine beat reads as "force".
function cameraOffset(now) {
  let x = 0;
  let y = 0;
  const scale = Number.isFinite(game.shakeScale) ? game.shakeScale : FEEL.shakeScale;
  const amp = Math.min(game.shake || 0, FEEL.shakeMaxPx) * 0.9 * scale;
  if (motionOK && amp > 0.05) {
    const t = now / 1000;
    x += (Math.sin(t * 61.7) * 0.62 + Math.sin(t * 27.3 + 1.7) * 0.38) * amp;
    y += (Math.sin(t * 47.9 + 2.1) * 0.62 + Math.sin(t * 83.1 + 0.6) * 0.38) * amp;
  }
  if (motionOK && feel.punchLeft > 0) {
    const k = feel.punchLeft / FEEL.punchMs;
    x += feel.punchX * k;
    y += feel.punchY * k;
  }
  return { x, y };
}

function drawMuzzle(ctx) {
  const m = feel.muzzle;
  if (!m || feel.muzzleLeft <= 0) return;
  const k = feel.muzzleLeft / FEEL.muzzleMs; // 1 -> 0
  const scale = motionOK ? 1 : 0.55;

  ctx.save();
  ctx.globalCompositeOperation = 'lighter';
  ctx.translate(m.x, m.y);
  ctx.rotate(m.a);

  ctx.globalAlpha = 0.85 * k;
  ctx.fillStyle = '#f59e0b';
  ctx.beginPath();
  ctx.ellipse(4 * (1 - k), 0, (7 + 9 * k) * scale, (4.5 + 5.5 * k) * scale, 0, 0, Math.PI * 2);
  ctx.fill();

  ctx.globalAlpha = 0.95 * k;
  ctx.fillStyle = '#fef3c7';
  ctx.beginPath();
  ctx.ellipse(2 * (1 - k), 0, (3 + 4 * k) * scale, (2.4 + 2.6 * k) * scale, 0, 0, Math.PI * 2);
  ctx.fill();

  ctx.restore();
}

/* ---------------- draw ---------------- */

function drawFrame(now) {
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.fillStyle = PALETTE.bg;
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

  const cam = cameraOffset(now);
  const shifted = Math.abs(cam.x) > 0.01 || Math.abs(cam.y) > 0.01;
  if (shifted) {
    ctx.save();
    ctx.translate(cam.x, cam.y);
  }

  const groundTime = game.time > 0 ? game.time : now;

  // Contract order. `drawMuzzle` is this module's own layer: over the tanks
  // (so the flash is not hidden by the barrel) and under the cover so trees
  // still occlude it.
  drawGround(ctx, game.level, groundTime);
  drawGameplay(ctx, game);
  drawMuzzle(ctx);
  drawCover(ctx, game.level);

  if (shifted) ctx.restore();

  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  drawOverlay(ctx, game);
  updateHud(game);
}

/* ---------------- loop ---------------- */

let last = performance.now();
let acc = 0;
let started = false;
let totalSteps = 0;
let totalFrames = 0;
let dropouts = 0;
let lastFrameMs = 0;
const reported = new Set();

// One fixed-size physics step. Input edges (game.pressed) stay valid for the whole
// frame, so a 240Hz-burst of steps cannot double-fire a one-shot action.
function simulateStep() {
  const keys = game.keys;
  const fireHeld = !!(keys && typeof keys.has === 'function' && keys.has(' '));
  // Hold-to-fire for sources that never emit key repeats (the touch button): while the
  // fire key is held we keep the request alive, and the weapon cooldown throttles it.
  if (fireHeld) game.fireAt = performance.now();

  // Fire pre-buffer: a press that arrived up to FEEL.fireBufferMs ago is re-offered to
  // the gameplay layer until a player bullet actually exists, so tapping slightly
  // before the cooldown ends still shoots instead of being swallowed.
  const at = game.fireAt;
  if (typeof at === 'number' && at > 0) {
    if (performance.now() - at <= FEEL.fireBufferMs) game.pressed.add(' ');
    else game.fireAt = 0;
  }

  const before = playerBullets(game).length;
  updateGameplay(game, STEP_MS);
  const after = playerBullets(game).length;
  if (after > before && !fireHeld) game.fireAt = 0; // the buffered press was honoured
  totalSteps++;
}

function frame(now) {
  let frameMs = now - last;
  last = now;
  if (!Number.isFinite(frameMs) || frameMs < 0) frameMs = 0;
  if (frameMs > MAX_FRAME_MS) frameMs = MAX_FRAME_MS;
  lastFrameMs = frameMs;
  totalFrames++;

  handleKeys();

  if (game.mode === 'playing') {
    // hitstop: swallow real time without advancing the simulation
    let usable = frameMs;
    if (feel.hitstopLeft > 0) {
      const used = Math.min(feel.hitstopLeft, usable);
      feel.hitstopLeft -= used;
      usable -= used;
    }
    if (usable > 0) acc += usable;

    let steps = 0;
    while (acc >= STEP_MS && steps < MAX_STEPS_PER_FRAME) {
      simulateStep();
      acc -= STEP_MS;
      steps++;
      if (game.mode !== 'playing') break; // updateGameplay may end the stage
    }
    if (acc > STEP_MS * MAX_STEPS_PER_FRAME) { acc = 0; dropouts++; } // could not keep up

    if (game.score > game.hiScore) { game.hiScore = game.score; hiDirty = true; }
  } else {
    acc = 0;
    feel.hitstopLeft = 0;
  }

  if (game.mode === 'stageclear') {
    clearElapsed += frameMs;
    if (clearElapsed >= STAGE_CLEAR_AUTO_MS) advanceStage();
  }

  syncFeel(frameMs);

  if (hiDirty && (game.mode !== 'playing' || now - hiSavedAt > 800)) saveHiScore();

  try {
    drawFrame(now);
  } catch (err) {
    const msg = err && err.message ? err.message : String(err);
    if (!reported.has(msg)) {
      reported.add(msg);
      console.error('[main] draw error', err);
    }
  }

  game.pressed.clear();

  if (!started) {
    started = true;
    window.__game = game;
    window.__ready = true;
  }

  requestAnimationFrame(frame);
}

/* ---------------- pause on blur / hidden tab ---------------- */

function suspendForFocusLoss() {
  game.keys.clear();
  if (game.mode === 'playing') setMode('paused');
  else setAudioPaused(true);
  resetClock();
}

window.addEventListener('blur', suspendForFocusLoss);
window.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    if (game.mode === 'playing') setMode('paused');
    saveHiScore();
    resetClock();
  } else {
    // Coming back: forget every held key so a keyup that happened while we were
    // hidden cannot leave the tank driving forever.
    game.keys.clear();
    feel.hitstopLeft = 0;
    resetClock();
  }
});
window.addEventListener('pagehide', () => {
  game.keys.clear();
  if (hiDirty) saveHiScore();
});
window.addEventListener('beforeunload', () => { if (hiDirty) saveHiScore(); });
document.addEventListener('pointerdown', () => {
  try { initAudio(); } catch { /* audio optional */ }
}, { once: true });

/* ---------------- boot ---------------- */

mountHud(hudRoot);
attachInput(game, canvas);

window.__game = game;
window.__ready = true;
// Read-only probe used by the timing tests (steps/s must stay ~= 1000 / stepMs).
window.__timing = {
  stepMs: STEP_MS,
  get steps() { return totalSteps; },
  get frames() { return totalFrames; },
  get dropouts() { return dropouts; },
  get hitstopLeft() { return feel.hitstopLeft; },
  get lastFrameMs() { return lastFrameMs; },
};

requestAnimationFrame(frame);
