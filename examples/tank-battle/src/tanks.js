// Gameplay: player, enemy AI, bullets, powerups, effects. Units: px + ms.
//
// AI model (why it looks deliberate and never jitters):
//   * a Dijkstra flow field is built on the tile grid (bricks are expensive
//     ground, so a tank prefers a detour but will shoot a hole when it is much
//     shorter). Fields are cached per level and refreshed a few times a second.
//   * an enemy hull only ever travels tile-centre -> tile-centre, so it is always
//     lane-aligned when it has to turn. Facing (`dir`) is decoupled from travel
//     (`ai.moveDir`): a tank can aim at you while still rolling down its lane.
//   * blocked by a hull for too long -> it backs up to the previous centre and
//     soft-avoids that direction. No in-place direction grinding, no corner park.
import { TILE, VIEW_W, VIEW_H, PALETTE, TANK, RULES, SCORE } from './config.js';
import {
  createLevel, codeAt, tankBlocked, bulletHit, smash, fortifyBase,
  T_BRICK, T_STEEL, T_WATER, T_BASE,
} from './level.js';
import { sfx } from './audio.js';

const VEC = { up: { x: 0, y: -1 }, right: { x: 1, y: 0 }, down: { x: 0, y: 1 }, left: { x: -1, y: 0 } };
const ROT = { up: 0, right: Math.PI / 2, down: Math.PI, left: -Math.PI / 2 };
const DIRS = ['up', 'right', 'down', 'left'];
// Same order as DIRS — used by the flow field without allocating [dx,dy] pairs.
const DIR_DX = [0, 1, 0, -1];
const DIR_DY = [-1, 0, 1, 0];
const OPP = { up: 'down', down: 'up', left: 'right', right: 'left' };
const KEY_DIR = {
  arrowup: 'up', arrowright: 'right', arrowdown: 'down', arrowleft: 'left',
  w: 'up', d: 'right', s: 'down', a: 'left',
};

const ENEMY_SPEC = {
  basic: { hp: 1, speed: TANK.enemySpeed, score: SCORE.basic, fire: TANK.enemyFireCooldown },
  fast: { hp: 1, speed: TANK.fastSpeed, score: SCORE.fast, fire: TANK.enemyFireCooldown * 1.15 },
  power: { hp: 1, speed: TANK.enemySpeed, score: SCORE.power, fire: TANK.enemyFireCooldown * 0.78 },
  armor: { hp: 3, speed: TANK.enemySpeed * 0.82, score: SCORE.armor, fire: TANK.enemyFireCooldown * 0.9 },
};

const POWERUP_KINDS = ['star', 'grenade', 'helmet', 'shovel', 'life', 'clock'];
const POWERUP_TTL = 12000;
const POWERUP_BLINK_MS = 3000;
const POWERUP_PICK_R = 13;       // matches the 26px icon box drawn in drawPowerups
const STAR_SHIELD_MS = 8000;
const FORTIFY_MS = 15000;
const FREEZE_MS = 6000;
const DROP_CHANCE = 0.2;

// ---- tuning knobs that are specific to tanks.js (config.js is frozen) ----
const STEP = 4;                  // max px per collision sub-step
const NAV_DIG = 5;              // path cost of shooting through one brick (~5 tiles)
const NAV_TTL_MS = 320;         // flow-field refresh period
const NAV_MIN_TTL_MS = 140;     // ...but never rebuild faster than this
const CORNER_ASSIST_PX = 15;    // max lane slide when a hull is wedged on a corner
const BACKOFF_MS = 420;         // blocked this long -> back up and re-route
const POWER_AIM_HOLD_MS = 360;  // 'power' tanks hold the firing line they just found
const BASE_SHOT_RANGE = TILE * 7; // never snipe the eagle from across the map (unfair / unwinnable)
const BLIND_FIRE_PX = TILE * 5;   // only spend a shell at nothing if something is this close
const EFFECT_CAP = 56;          // hard cap on live effect objects
const FX_POOL_CAP = 32;         // recycled effect objects kept around
const MAX_SPEED_EPS = 0.001;

/* ------------------------------------------------------------------ utils */

const clampInt = (v, lo, hi) => Math.min(hi, Math.max(lo, v | 0));
const rnd = () => Math.random();
const pickOne = (arr) => arr[(rnd() * arr.length) | 0];
const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
const tileCenter = (g) => g * TILE + TILE / 2;
const laneCenter = (v) => (Math.floor(v / TILE) + 0.5) * TILE;

function clearList(game, key) {
  if (Array.isArray(game[key])) game[key].length = 0;
  else game[key] = [];
}

function sweep(arr, dead) {
  for (let i = arr.length - 1; i >= 0; i--) if (dead(arr[i])) arr.splice(i, 1);
}

function heldDirs(game) {
  const out = [];
  const keys = game && game.keys;
  if (!keys || typeof keys.forEach !== 'function') return out;
  for (const k of keys) {
    const d = KEY_DIR[String(k).toLowerCase()];
    if (d && out.indexOf(d) === -1) out.push(d);
  }
  return out;
}

function countsBullets(game, owner, src) {
  let n = 0;
  for (const b of game.bullets) {
    if (!b.alive || b.owner !== owner) continue;
    if (src && b.src !== src) continue;
    n++;
  }
  return n;
}

/* -------------------------------------------------------------- nav fields */

// Binary heap scratch. Fields are rebuilt a few times a second on a 676-tile
// grid, so this must not allocate per call.
const heapIds = [];
const heapKeys = [];
let heapN = 0;
let heapTopId = -1;
let heapTopKey = 0;

function heapPush(id, key) {
  let i = heapN++;
  while (i > 0) {
    const p = (i - 1) >> 1;
    if (heapKeys[p] <= key) break;
    heapIds[i] = heapIds[p];
    heapKeys[i] = heapKeys[p];
    i = p;
  }
  heapIds[i] = id;
  heapKeys[i] = key;
}

function heapPop() {
  heapTopId = heapIds[0];
  heapTopKey = heapKeys[0];
  const last = --heapN;
  if (last > 0) {
    const id = heapIds[last], key = heapKeys[last];
    let i = 0;
    for (;;) {
      const l = i * 2 + 1;
      if (l >= last) break;
      const r = l + 1;
      const c = r < last && heapKeys[r] < heapKeys[l] ? r : l;
      if (heapKeys[c] >= key) break;
      heapIds[i] = heapIds[c];
      heapKeys[i] = heapKeys[c];
      i = c;
    }
    heapIds[i] = id;
    heapKeys[i] = key;
  }
}

// Dijkstra from one goal tile. Brick tiles cost NAV_DIG so an enemy walks around
// a wall when the detour is short, and shoots through it when it is not.
function buildFlow(level, gx, gy) {
  const cols = level.cols | 0, rows = level.rows | 0, n = cols * rows;
  const dist = new Float32Array(n).fill(Infinity);
  if (gx < 0 || gy < 0 || gx >= cols || gy >= rows) return dist;
  const grid = level.grid;
  const start = gy * cols + gx;
  dist[start] = 0;
  heapN = 0;
  heapPush(start, 0);
  while (heapN > 0) {
    heapPop();
    const cur = heapTopId, cd = heapTopKey;
    if (cd > dist[cur]) continue;
    const cx = cur % cols, cy = (cur / cols) | 0;
    for (let d = 0; d < 4; d++) {
      const nx = cx + DIR_DX[d], ny = cy + DIR_DY[d];
      if (nx < 0 || ny < 0 || nx >= cols || ny >= rows) continue;
      const ni = ny * cols + nx;
      const code = grid[ni];
      let cost;
      if (code === T_BRICK) cost = NAV_DIG;
      else if (code === T_STEEL || code === T_WATER || code === T_BASE) continue;
      else cost = 1;
      const nd = cd + cost;
      if (nd < dist[ni]) {
        dist[ni] = nd;
        heapPush(ni, nd);
      }
    }
  }
  return dist;
}

// level object -> { epoch, player, base } slots
const NAV = new WeakMap();
let navEpoch = 0; // bumped whenever a shell changes the maze

function flowField(game, kind, gx, gy) {
  const level = game.level;
  if (!level) return null;
  let nav = NAV.get(level);
  if (!nav) {
    nav = { epoch: -1, player: null, base: null };
    NAV.set(level, nav);
  }
  if (nav.epoch !== navEpoch) {
    nav.epoch = navEpoch;
    nav.player = null;
    nav.base = null;
  }
  const slot = kind === 'base' ? nav.base : nav.player;
  const now = performance.now();
  if (slot) {
    const sameGoal = slot.gx === gx && slot.gy === gy;
    if (sameGoal && now - slot.at < NAV_TTL_MS) return slot.dist;
    if (!sameGoal && now - slot.at < NAV_MIN_TTL_MS) return slot.dist;
  }
  const dist = buildFlow(level, gx, gy);
  const next = { dist, gx, gy, at: now };
  if (kind === 'base') nav.base = next;
  else nav.player = next;
  return dist;
}

/* ------------------------------------------------------------ tank builder */

function makePlayer(game, x, y) {
  const lvl = clampInt(game.playerLevel || 1, 1, 3);
  return {
    kind: 'player', variant: 'player', x, y, dir: 'up', half: TANK.half,
    speed: TANK.playerSpeed, hp: 1,
    maxBullets: lvl >= 2 ? 2 : 1,
    bulletSpeed: TANK.bulletSpeed,
    fireCooldown: TANK.playerFireCooldown,
    cooldownLeft: 0, shieldMs: TANK.spawnShieldMs, spawnMs: 350,
    alive: true, ai: null, fireBuffer: 0,
  };
}

function newAI(x, y) {
  return {
    state: 'idle',       // 'idle' = choose a route, 'move' = rolling to a tile centre
    moveDir: 'down',
    tx: x, ty: y,        // current waypoint (a tile centre)
    goal: 'player',      // 'player' | 'base'
    goalIn: 500 + rnd() * 900,
    decideIn: 0,
    blockedMs: 0,
    avoidDir: null,
    avoidTtl: 0,
    aimDir: null,
    aimIn: 0,
    aimHold: 0,
    remoteBase: null,    // direction that would hit the eagle from out of range
    digDir: null,        // face-and-shoot direction when the route runs through brick
  };
}

function makeEnemy(game, variant, x, y) {
  const spec = ENEMY_SPEC[variant] || ENEMY_SPEC.basic;
  return {
    kind: 'enemy', variant, x, y, dir: 'down', half: TANK.half,
    speed: spec.speed, hp: spec.hp, maxHp: spec.hp,
    maxBullets: TANK.enemyMaxBullets,
    bulletSpeed: TANK.bulletSpeed * 0.82,
    fireCooldown: spec.fire,
    cooldownLeft: 420 + rnd() * 500,
    shieldMs: TANK.spawnShieldMs, spawnMs: 650,
    alive: true, ai: newAI(x, y),
  };
}

/* -------------------------------------------------------------- collisions */

function overlapsTank(o, half, x, y) {
  return Math.abs(o.x - x) < o.half + half - 3 && Math.abs(o.y - y) < o.half + half - 3;
}

// Never allocates: called for every movement sub-step of every tank.
function tankBlockedAt(game, t, x, y) {
  if (x - t.half < 0 || y - t.half < 0 || x + t.half > VIEW_W || y + t.half > VIEW_H) return true;
  if (tankBlocked(game.level, x, y, t.half)) return true;
  const p = game.player;
  if (p && p !== t && p.alive && overlapsTank(p, t.half, x, y)) return true;
  const en = game.enemies;
  if (en) {
    for (let i = 0; i < en.length; i++) {
      const o = en[i];
      if (!o || o === t || !o.alive) continue;
      if (overlapsTank(o, t.half, x, y)) return true;
    }
  }
  return false;
}

function tileHasTank(game, self, gx, gy) {
  const cx = tileCenter(gx), cy = tileCenter(gy);
  const p = game.player;
  if (p && p !== self && p.alive && overlapsTank(p, self.half, cx, cy)) return true;
  const en = game.enemies;
  if (en) {
    for (let i = 0; i < en.length; i++) {
      const o = en[i];
      if (!o || o === self || !o.alive) continue;
      if (overlapsTank(o, self.half, cx, cy)) return true;
    }
  }
  return false;
}

function freeSpot(game, x, y) {
  const probes = [
    [0, 0],
    [-TILE, 0], [TILE, 0], [0, -TILE], [0, TILE],
    [-TILE * 2, 0], [TILE * 2, 0], [-TILE, TILE], [TILE, TILE],
  ];
  for (const [dx, dy] of probes) {
    const nx = Math.min(VIEW_W - TANK.half, Math.max(TANK.half, x + dx));
    const ny = Math.min(VIEW_H - TANK.half, Math.max(TANK.half, y + dy));
    if (!tankBlockedAt(game, { half: TANK.half, x, y }, nx, ny)) return { x: nx, y: ny };
  }
  return { x, y };
}

/* ------------------------------------------------------------ player motion */

// Turning: prefer the lane centre (16 + 32k) so a 28px hull can enter a 32px
// corridor. Capped at 5px so the nudge is invisible; anything bigger is handled
// by assistCorner() as a slide once the hull actually gets wedged.
function snapPlayerTurn(game, p, dir) {
  const axis = (dir === 'up' || dir === 'down') ? 'x' : 'y';
  const cur = p[axis];
  const lane = laneCenter(cur);
  const cands = [];
  if (Math.abs(lane - cur) <= 5) cands.push(lane);
  cands.push(cur);
  for (const c of cands) {
    const nx = axis === 'x' ? c : p.x;
    const ny = axis === 'y' ? c : p.y;
    if (!tankBlockedAt(game, p, nx, ny)) {
      p[axis] = c;
      break;
    }
  }
  p.dir = dir;
}

// Corner assist: when the held direction is fully blocked, slide sideways toward
// the nearest lane centre — but only if that unlocks the forward step. This is
// the classic "my tank cannot enter the gap" fix.
function assistCorner(game, p, dt) {
  const v = VEC[p.dir];
  if (!v) return 0;
  const perp = (p.dir === 'left' || p.dir === 'right') ? 'y' : 'x';
  const cur = p[perp];
  const target = laneCenter(cur);
  let delta = target - cur;
  if (Math.abs(delta) < 0.4) return 0;
  const sign = delta > 0 ? 1 : -1;
  delta = Math.min(Math.abs(delta), CORNER_ASSIST_PX) * sign;

  // only slide when it actually makes progress possible
  const px = perp === 'x' ? p.x + delta : p.x;
  const py = perp === 'y' ? p.y + delta : p.y;
  if (tankBlockedAt(game, p, px, py)) return 0;
  if (tankBlockedAt(game, p, px + v.x * STEP, py + v.y * STEP)) return 0;

  let rem = Math.min(Math.abs(delta), (p.speed * dt) / 1000);
  let applied = 0;
  while (rem > MAX_SPEED_EPS) {
    const s = Math.min(STEP, rem);
    const nx = perp === 'x' ? p.x + sign * s : p.x;
    const ny = perp === 'y' ? p.y + sign * s : p.y;
    if (tankBlockedAt(game, p, nx, ny)) break;
    p.x = nx;
    p.y = ny;
    rem -= s;
    applied += s;
  }
  return applied;
}

function movePlayerHull(game, p, dt) {
  const v = VEC[p.dir];
  if (!v) return 0;
  let rem = (p.speed || TANK.playerSpeed) * dt / 1000;
  let moved = 0;
  while (rem > MAX_SPEED_EPS) {
    const s = Math.min(STEP, rem);
    const nx = p.x + v.x * s;
    const ny = p.y + v.y * s;
    if (tankBlockedAt(game, p, nx, ny)) break;
    p.x = nx;
    p.y = ny;
    rem -= s;
    moved += s;
  }
  if (moved < MAX_SPEED_EPS) assistCorner(game, p, dt);
  return moved;
}

/* ------------------------------------------------------------- enemy motion */

// Rolls to ai.tx/ai.ty (a tile centre). Returns true on arrival.
function moveEnemyHull(game, e, dt) {
  const ai = e.ai;
  const v = VEC[ai.moveDir] || VEC.down;
  const horiz = v.x !== 0;
  let rem = (e.speed || TANK.enemySpeed) * dt / 1000;
  let moved = 0;
  while (rem > MAX_SPEED_EPS) {
    const axisLeft = horiz ? Math.abs(ai.tx - e.x) : Math.abs(ai.ty - e.y);
    if (axisLeft < MAX_SPEED_EPS) break;
    const s = Math.min(STEP, rem, axisLeft);
    const nx = e.x + v.x * s;
    const ny = e.y + v.y * s;
    if (tankBlockedAt(game, e, nx, ny)) {
      ai.blockedMs += dt;
      return false;
    }
    e.x = nx;
    e.y = ny;
    rem -= s;
    moved += s;
  }
  const offX = Math.abs(e.x - ai.tx);
  const offY = Math.abs(e.y - ai.ty);
  if (offX < 0.01 && offY < 0.01) {
    e.x = ai.tx;
    e.y = ai.ty;
    ai.blockedMs = 0;
    return true;
  }
  ai.blockedMs = moved > MAX_SPEED_EPS ? 0 : ai.blockedMs + dt;
  return false;
}

// Back up to the centre behind the hull (always free: we came from there) and
// remember to avoid that direction for a moment, so it cannot ping-pong.
function enemyReverse(game, e) {
  const ai = e.ai;
  const back = OPP[ai.moveDir] || 'up';
  ai.avoidDir = ai.moveDir;
  ai.avoidTtl = 1600;
  ai.moveDir = back;
  ai.blockedMs = 0;
  ai.digDir = null;
  if (back === 'left' || back === 'right') {
    ai.ty = laneCenter(e.y);
    let tx = laneCenter(e.x);
    if (back === 'left' ? tx >= e.x - 0.5 : tx <= e.x + 0.5) tx += back === 'left' ? -TILE : TILE;
    ai.tx = tx;
  } else {
    ai.tx = laneCenter(e.x);
    let ty = laneCenter(e.y);
    if (back === 'up' ? ty >= e.y - 0.5 : ty <= e.y + 0.5) ty += back === 'up' ? -TILE : TILE;
    ai.ty = ty;
  }
  ai.state = 'move';
}

/* ------------------------------------------------------------------ firing */

function fire(game, t, owner) {
  if (!t || !t.alive || !game.level) return false;
  if ((t.cooldownLeft || 0) > 0) return false;
  const max = owner === 'player' ? (clampInt(game.playerLevel, 1, 3) >= 2 ? 2 : 1) : (t.maxBullets || 1);
  if (countsBullets(game, owner, owner === 'player' ? null : t) >= max) return false;
  const v = VEC[t.dir] || VEC.up;
  const off = t.half + 3;
  const power = owner === 'player' ? (clampInt(game.playerLevel, 1, 3) >= 3 ? 2 : 1) : 1;
  game.bullets.push({
    x: t.x + v.x * off, y: t.y + v.y * off,
    dir: t.dir, speed: t.bulletSpeed || TANK.bulletSpeed,
    owner, power, alive: true, src: t,
  });
  t.cooldownLeft = t.fireCooldown || TANK.playerFireCooldown;
  addMuzzle(game, t, v);
  try { sfx('shoot'); } catch { /* audio is optional for headless runs */ }
  return true;
}

/* ----------------------------------------------------------------- effects */

const fxPool = [];

function releaseFx(game, index) {
  const fx = game.effects[index];
  if (fx && fxPool.length < FX_POOL_CAP) fxPool.push(fx);
  game.effects.splice(index, 1);
}

// Recycles a pooled object; returns null when the cap is hit (cosmetics are
// always the first thing dropped under load, never gameplay state).
function acquireFx(game) {
  if (!Array.isArray(game.effects)) game.effects = [];
  if (game.effects.length >= EFFECT_CAP) {
    let oldest = -1, oldestP = -1;
    for (let i = 0; i < game.effects.length; i++) {
      const fx = game.effects[i];
      if (fx.kind === 'score') continue;
      const p = fx.t / fx.ttl;
      if (p > oldestP) { oldestP = p; oldest = i; }
    }
    if (oldest < 0) return null;
    releaseFx(game, oldest);
  }
  const fx = fxPool.pop();
  if (fx) {
    // wipe every field so a recycled object cannot leak stale data
    fx.kind = ''; fx.x = 0; fx.y = 0; fx.t = 0; fx.ttl = 400;
    fx.dir = null; fx.big = false; fx.text = ''; fx.value = 0;
    fx.seed = rnd() * 6.28; fx.color = null; fx.tier = 1;
    game.effects.push(fx);
    return fx;
  }
  const fresh = {
    kind: '', x: 0, y: 0, t: 0, ttl: 400,
    dir: null, big: false, text: '', value: 0,
    seed: rnd() * 6.28, color: null, tier: 1,
  };
  game.effects.push(fresh);
  return fresh;
}

function addEffect(game, kind, x, y, ttl, opts) {
  const fx = acquireFx(game);
  if (!fx) return null;
  fx.kind = kind;
  fx.x = x;
  fx.y = y;
  fx.ttl = ttl;
  fx.big = !!(opts && opts.big);
  fx.dir = (opts && opts.dir) || null;
  fx.color = (opts && opts.color) || null;
  fx.tier = (opts && opts.tier) || 1;
  fx.text = (opts && opts.text) || '';
  fx.value = (opts && opts.value) || 0;
  return fx;
}

function addSpark(game, x, y, tier) {
  addEffect(game, 'spark', x, y, 200 + 70 * (tier || 1), { tier: tier || 1 });
}

function addExplosion(game, x, y, big) {
  addEffect(game, 'explosion', x, y, big ? 640 : 460, { big: !!big, seed: rnd() * 6.28 });
}

function addScorePop(game, x, y, value) {
  addEffect(game, 'score', x, y, 820, { text: '+' + value, value });
}

function addMuzzle(game, t, v) {
  const off = t.half + 8;
  addEffect(game, 'muzzle', t.x + v.x * off, t.y + v.y * off, 110, { dir: t.dir });
}

function addPickupBurst(game, x, y, color) {
  addEffect(game, 'pickup', x, y, 520, { color: color || PALETTE.accent });
}

function addShieldRing(game, x, y) {
  addEffect(game, 'shield', x, y, 240, { color: PALETTE.shield });
}

/* ------------------------------------------------------------------ spawns */

// Weighted per stage. Stage 1 is readable fodder, stage 2 introduces the
// shooter, stage 3 leans on armour that walks at the eagle.
const SPAWN_TABLE = [
  null,
  { basic: 46, fast: 24, power: 18, armor: 12 },
  { basic: 28, fast: 28, power: 26, armor: 18 },
  { basic: 14, fast: 28, power: 28, armor: 30 },
];
const REMAIN_KEYS = ['basic', 'fast', 'power', 'armor'];

function pickVariant(game) {
  const stage = clampInt(game.stage || 1, 1, 9);
  const table = SPAWN_TABLE[Math.min(3, stage)] || SPAWN_TABLE[3];
  const left = (game.queued | 0) + (game.enemies ? game.enemies.length : 0);
  const frac = left / Math.max(1, RULES.enemiesPerStage);

  const heat = { basic: 1, fast: 1, power: 1, armor: 1 };
  // Opening of stage 1: no armour, so the first minute stays fair.
  if (stage === 1 && (game.time || 0) < 7000) {
    heat.power = 0.35;
    heat.armor = 0;
  }
  // End of a stage: the signature type of that stage comes at you.
  if (frac <= 0.34) {
    heat.basic *= 0.6;
    heat.power *= 1.3;
    heat.armor *= stage >= 3 ? 2.1 : 1.3;
  }
  // Never three of a kind in a row.
  const hist = game.spawnHistory || (game.spawnHistory = []);
  const last = hist[hist.length - 1];
  const prev = hist[hist.length - 2];
  if (last && last === prev && heat[last] != null) heat[last] *= 0.25;

  let sum = 0;
  for (const k of REMAIN_KEYS) sum += table[k] * heat[k];
  let roll = rnd() * sum;
  let pick = 'basic';
  for (const k of REMAIN_KEYS) {
    roll -= table[k] * heat[k];
    if (roll <= 0) { pick = k; break; }
    pick = k;
  }
  hist.push(pick);
  if (hist.length > 4) hist.shift();
  return pick;
}

function spawnTick(game, dt) {
  const interval = RULES.spawnIntervalMs;
  game.spawnTimer = (game.spawnTimer || 0) + dt;
  if ((game.queued | 0) <= 0) return;
  if (game.enemies.length >= RULES.maxOnField) return;
  if (game.spawnTimer < interval) return;

  const spawns = (game.level && game.level.enemySpawns) || [];
  if (!spawns.length) return;
  const cycle = game.spawnCycle | 0;
  let spot = null, used = -1;
  for (let i = 0; i < spawns.length; i++) {
    const idx = (cycle + i) % spawns.length;
    const s = spawns[idx];
    if (!s) continue;
    if (tankBlockedAt(game, { half: TANK.half, x: s.x, y: s.y }, s.x, s.y)) continue;
    spot = s; used = idx; break;
  }
  if (!spot) { game.spawnTimer = interval - 250; return; } // try again shortly

  const variant = pickVariant(game);
  const e = makeEnemy(game, variant, spot.x, spot.y);
  // Spawn lane: roll into the field (the AI re-routes at the first centre).
  e.dir = 'down';
  e.ai.moveDir = 'down';
  e.ai.tx = spot.x;
  e.ai.ty = spot.y + TILE;
  e.ai.state = 'move';
  e.ai.decideIn = 0;
  game.enemies.push(e);
  game.queued = Math.max(0, (game.queued | 0) - 1);
  game.spawnTimer = 0;
  game.spawnCycle = (used + 1) % spawns.length;
  addEffect(game, 'spark', spot.x, spot.y, 320, { tier: 2 });
}

/* ---------------------------------------------------------------- powerups */

// Snap a drop onto a free tile centre, never on the eagle or inside terrain.
function safeDropSpot(game, x, y) {
  const level = game.level;
  if (!level) return null;
  const base = level.base || { gx: -99, gy: -99 };
  let fallback = null;
  for (let ring = 0; ring < 3; ring++) {
    const r = ring * TILE;
    for (let i = 0; i < 8; i++) {
      const a = (i / 8) * Math.PI * 2 + ring * 0.4;
      const gx = Math.floor((x + Math.cos(a) * r) / TILE);
      const gy = Math.floor((y + Math.sin(a) * r) / TILE);
      if (gx < 0 || gy < 0 || gx >= level.cols || gy >= level.rows) continue;
      const code = codeAt(level, gx, gy);
      if (code === T_BRICK || code === T_STEEL || code === T_WATER || code === T_BASE) continue;
      if (Math.abs(gx - base.gx) <= 2 && Math.abs(gy - base.gy) <= 2) continue;
      const spot = { x: tileCenter(gx), y: tileCenter(gy) };
      if (ring === 0) return spot;
      if (!fallback) fallback = spot;
    }
  }
  return fallback;
}

function dropPowerup(game, x, y) {
  const spot = safeDropSpot(game, x, y);
  if (!spot) return;
  const kind = pickOne(POWERUP_KINDS);
  game.powerups.push({ x: spot.x, y: spot.y, kind, ttl: POWERUP_TTL, t: 0 });
}

const POWERUP_COLOR = {
  star: '#fbbf24', grenade: '#f43f5e', helmet: '#67e8f9',
  shovel: '#c2853f', life: '#22c55e', clock: '#c084fc',
};

export function applyPowerup(game, kind) {
  if (!game || POWERUP_KINDS.indexOf(kind) === -1) return;
  const p = game.player;
  const px = p ? p.x : VIEW_W / 2;
  const py = p ? p.y : VIEW_H / 2;
  game.score = (game.score | 0) + SCORE.powerup;
  addScorePop(game, px, py - 16, SCORE.powerup);
  addPickupBurst(game, px, py, POWERUP_COLOR[kind]);
  try { sfx('powerup'); } catch { /* no audio */ }

  switch (kind) {
    case 'star':
      game.playerLevel = clampInt((game.playerLevel || 1) + 1, 1, 3);
      if (p) p.maxBullets = game.playerLevel >= 2 ? 2 : 1;
      addSpark(game, px, py, 2);
      break;
    case 'grenade': {
      const victims = (game.enemies || []).filter((e) => e && e.alive);
      for (const e of victims) killEnemy(game, e, true);
      addExplosion(game, px, py, true);
      game.shake = Math.max(game.shake || 0, 10);
      break;
    }
    case 'helmet':
      if (p) {
        p.shieldMs = STAR_SHIELD_MS;
        addShieldRing(game, px, py);
      }
      break;
    case 'shovel':
      if (game.level) fortifyBase(game.level, true);
      game.fortifyMs = FORTIFY_MS;
      break;
    case 'life':
      game.lives = (game.lives | 0) + 1;
      break;
    case 'clock':
      game.freezeMs = FREEZE_MS;
      break;
    default:
      break;
  }
}

function updatePowerups(game, dt) {
  const p = game.player;
  for (const pu of game.powerups) {
    pu.ttl -= dt;
    pu.t = (pu.t || 0) + dt;
    if (pu.ttl <= 0) continue;
    if (!p || !p.alive) continue;
    if (Math.abs(pu.x - p.x) < p.half + POWERUP_PICK_R && Math.abs(pu.y - p.y) < p.half + POWERUP_PICK_R) {
      applyPowerup(game, pu.kind);
      pu.ttl = 0;
    }
  }
  sweep(game.powerups, (pu) => pu.ttl <= 0);
}

/* ------------------------------------------------------------- enemy death */

function killEnemy(game, e, credit) {
  if (!e || !e.alive) return;
  e.alive = false;
  addExplosion(game, e.x, e.y, e.variant === 'armor');
  for (let i = 0; i < (e.variant === 'armor' ? 3 : 2); i++) {
    addSpark(game, e.x + (rnd() * 2 - 1) * 12, e.y + (rnd() * 2 - 1) * 12, 2);
  }
  game.shake = Math.max(game.shake || 0, e.variant === 'armor' ? 7 : 5);
  if (credit) {
    const spec = ENEMY_SPEC[e.variant] || ENEMY_SPEC.basic;
    game.score = (game.score | 0) + spec.score;
    addScorePop(game, e.x, e.y - 14, spec.score);
    if (rnd() < DROP_CHANCE) dropPowerup(game, e.x, e.y);
  }
  try { sfx('explode'); } catch { /* no audio */ }
}

function damageEnemy(game, e, bullet) {
  if (!e || !e.alive) return;
  e.hp -= 1;
  if (e.hp <= 0) {
    killEnemy(game, e, true);
  } else {
    addSpark(game, bullet.x, bullet.y, 1);
    e.hp = Math.max(0, e.hp);
    try { sfx('hit'); } catch { /* no audio */ }
  }
}

/* ------------------------------------------------------------ player death */

function killPlayer(game) {
  const p = game.player;
  if (!p || !p.alive) return;
  p.alive = false;
  addExplosion(game, p.x, p.y, true);
  game.shake = Math.max(game.shake || 0, 9);
  try { sfx('explode'); } catch { /* no audio */ }
  game.lives = (game.lives | 0) - 1;
  if (game.lives < 0) {
    game.mode = 'gameover';
    try { sfx('gameover'); } catch { /* no audio */ }
    return;
  }
  respawnPlayer(game);
}

export function respawnPlayer(game) {
  if (!game) return null;
  const spawn = (game.level && game.level.playerSpawn) || { x: VIEW_W / 2, y: VIEW_H - TILE * 1.5 };
  const spot = freeSpot(game, spawn.x, spawn.y);
  const p = makePlayer(game, spot.x, spot.y);
  p.shieldMs = TANK.spawnShieldMs;
  p.spawnMs = 350;
  game.player = p;
  if ((game.lives | 0) < 0) {
    p.alive = false;
    game.mode = 'gameover';
  }
  return p;
}

/* ------------------------------------------------------------------ bullets */

function bulletInView(b) {
  return b.x >= -8 && b.y >= -8 && b.x <= VIEW_W + 8 && b.y <= VIEW_H + 8;
}

// Shell box = hull box + 2px shell radius: what you see is what gets hit.
function bulletHitTank(game, b) {
  const h = (t) => Math.abs(b.x - t.x) <= t.half + 2 && Math.abs(b.y - t.y) <= t.half + 2;
  if (b.owner === 'player') {
    for (const e of game.enemies) {
      if (!e || !e.alive) continue;
      if (h(e)) return e;
    }
    return null;
  }
  const p = game.player;
  return p && p.alive && h(p) ? p : null;
}

function collideBullet(game, b, span) {
  if (!bulletInView(b)) { b.alive = false; return; }

  // 1) opposing shells cancel each other
  for (const o of game.bullets) {
    if (o === b || !o.alive || o.owner === b.owner) continue;
    if (Math.abs(o.x - b.x) <= 9 && Math.abs(o.y - b.y) <= 9) {
      o.alive = false;
      b.alive = false;
      addSpark(game, (o.x + b.x) / 2, (o.y + b.y) / 2, 2);
      try { sfx('hit'); } catch { /* no audio */ }
      return;
    }
  }

  // 2) terrain — the travel axis goes to level.js so a fast shell cannot tunnel
  const hit = game.level ? bulletHit(game.level, b.x, b.y, b.dir, (span || STEP) + 2) : null;
  if (hit) {
    b.alive = false;
    if (hit.code === T_BASE) {
      if (b.owner === 'enemy') {
        smash(game.level, hit.gx, hit.gy, 2);
        game.level.baseAlive = false;
        game.baseBroken = true;
        const ex = tileCenter(hit.gx), ey = tileCenter(hit.gy);
        addExplosion(game, ex, ey, true);
        addExplosion(game, ex, ey - TILE * 0.5, true);
        game.shake = Math.max(game.shake || 0, 12);
        try { sfx('explode'); } catch { /* no audio */ }
      } else {
        addSpark(game, b.x, b.y, 1); // own base is safe from own shells
        try { sfx('hit'); } catch { /* no audio */ }
      }
      return;
    }
    const broke = smash(game.level, hit.gx, hit.gy, b.power || 1);
    if (broke) navEpoch++; // the maze changed: every flow field is now stale
    addSpark(game, b.x, b.y, broke ? 2 : 1);
    try { sfx('hit'); } catch { /* no audio */ }
    return;
  }

  // 3) hulls
  const t = bulletHitTank(game, b);
  if (!t) return;
  b.alive = false;
  if (t.shieldMs > 0) {
    addShieldRing(game, b.x, b.y);
    try { sfx('hit'); } catch { /* no audio */ }
    return;
  }
  if (b.owner === 'player') {
    damageEnemy(game, t, b);
    return;
  }
  addSpark(game, b.x, b.y, 2);
  killPlayer(game);
}

function updateBullets(game, dt) {
  for (const b of game.bullets) {
    if (!b.alive) continue;
    const v = VEC[b.dir] || VEC.up;
    let rem = (b.speed || TANK.bulletSpeed) * dt / 1000;
    while (rem > 0 && b.alive) {
      const s = Math.min(STEP, rem);
      rem -= s;
      b.x += v.x * s;
      b.y += v.y * s;
      collideBullet(game, b, s);
    }
  }
  sweep(game.bullets, (b) => !b.alive);
}

/* ---------------------------------------------------------------- enemy AI */

function pickGoalKind(game, e) {
  const p = game.player;
  const baseOk = !!(game.level && game.level.base) && !game.baseBroken;
  if (!p || !p.alive) return 'base';
  if (!baseOk) return 'player';
  // Stage-1 opening: hunt the player, never the eagle. An idle start must not
  // lose the base in ten seconds to the first tank on the eagle's column.
  if (clampInt(game.stage || 1, 1, 9) === 1 && (game.time || 0) < 18000) return 'player';
  switch (e.variant) {
    case 'fast': return rnd() < 0.85 ? 'player' : 'base';
    case 'power': return rnd() < 0.72 ? 'player' : 'base';
    case 'armor': return rnd() < 0.66 ? 'base' : 'player';
    default: return rnd() < 0.5 ? 'player' : 'base';
  }
}

function goalTile(game, e) {
  const level = game.level;
  const base = level && level.base;
  const p = game.player;
  if (e.ai.goal === 'player' && p && p.alive) {
    return { kind: 'player', gx: Math.floor(p.x / TILE), gy: Math.floor(p.y / TILE) };
  }
  if (base) return { kind: 'base', gx: base.gx, gy: base.gy };
  if (p && p.alive) return { kind: 'player', gx: Math.floor(p.x / TILE), gy: Math.floor(p.y / TILE) };
  return null;
}

// A brick-free line from the muzzle to the target (water and trees do not stop
// a shell, so they must not stop the AI either).
function losClear(game, x0, y0, x1, y1) {
  const level = game.level;
  if (!level) return true;
  const dx = x1 - x0, dy = y1 - y0;
  const len = Math.hypot(dx, dy);
  if (len < STEP) return true;
  const steps = Math.min(96, Math.ceil(len / 9));
  const sx = dx / steps, sy = dy / steps;
  for (let i = 1; i < steps; i++) {
    if (bulletHit(level, x0 + sx * i, y0 + sy * i)) return false;
  }
  return true;
}

function aimLine(game, e, tx, ty) {
  if (!isFinite(tx) || !isFinite(ty)) return null;
  const LANE = 9;
  if (Math.abs(e.x - tx) <= LANE && Math.abs(ty - e.y) > e.half + 6) {
    const dir = ty < e.y ? 'up' : 'down';
    const my = e.y + (dir === 'up' ? -e.half : e.half);
    return losClear(game, e.x, my, tx, ty) ? dir : null;
  }
  if (Math.abs(e.y - ty) <= LANE && Math.abs(tx - e.x) > e.half + 6) {
    const dir = tx < e.x ? 'left' : 'right';
    const mx = e.x + (dir === 'left' ? -e.half : e.half);
    return losClear(game, mx, e.y, tx, ty) ? dir : null;
  }
  return null;
}

// First terrain hit straight ahead (null when the lane is open that far).
// Drives both "is a blind shot worth it" and the hull's own digging.
function laneHitAhead(game, e, maxPx) {
  const v = VEC[e.dir] || VEC.up;
  for (let d = e.half + 6; d <= maxPx; d += 12) {
    const h = bulletHit(game.level, e.x + v.x * d, e.y + v.y * d);
    if (h) return h;
  }
  return null;
}

// Called only when the hull sits exactly on a tile centre.
function enemyDecide(game, e) {
  const ai = e.ai;
  const level = game.level;
  if (!level) { ai.state = 'idle'; ai.decideIn = 300; return; }
  if (ai.goalIn <= 0) {
    ai.goal = pickGoalKind(game, e);
    ai.goalIn = 1400 + rnd() * 1600;
  }
  const goal = goalTile(game, e);
  if (!goal) { ai.state = 'idle'; ai.decideIn = 300; return; }

  const dist = flowField(game, goal.kind, goal.gx, goal.gy);
  const cols = level.cols | 0, rows = level.rows | 0;
  const tgx = Math.floor(e.x / TILE), tgy = Math.floor(e.y / TILE);

  let bestDir = null, bestCost = Infinity, bestX = 0, bestY = 0;
  let digDir = null, digCost = Infinity;
  let anyDir = null, anyX = 0, anyY = 0;

  for (let d = 0; d < 4; d++) {
    const nx = tgx + DIR_DX[d], ny = tgy + DIR_DY[d];
    if (nx < 0 || ny < 0 || nx >= cols || ny >= rows) continue;
    const code = codeAt(level, nx, ny);
    const dir = DIRS[d];

    if (code === T_BRICK) {
      const cd = dist ? dist[ny * cols + nx] : Infinity;
      if (isFinite(cd) && cd < digCost) { digCost = cd; digDir = dir; }
      continue;
    }
    // The eagle itself: when it is the objective, standing next to it IS the
    // destination. Treat it like the cheapest possible dig so the hull stops,
    // faces it and fires instead of sliding past the bunker forever.
    if (code === T_BASE) {
      if (ai.goal === 'base' && digCost > 0) { digCost = 0; digDir = dir; }
      continue;
    }
    if (code === T_STEEL || code === T_WATER) continue;
    if (tileHasTank(game, e, nx, ny)) continue;
    if (!anyDir) { anyDir = dir; anyX = nx; anyY = ny; }

    const cd = dist ? dist[ny * cols + nx] : Infinity;
    if (!isFinite(cd)) continue;
    let cost = cd;
    if (dir === OPP[ai.moveDir]) cost += 0.75;                 // keep rolling if tied
    if (ai.avoidTtl > 0 && dir === ai.avoidDir) cost += 9;      // just backed out of there
    if (cost < bestCost) { bestCost = cost; bestDir = dir; bestX = nx; bestY = ny; }
  }

  // Route runs through a brick and that is clearly shorter: stop and dig.
  const digBias = e.variant === 'armor' ? 6 : 1.5;
  if (digDir && digCost < bestCost + digBias) {
    ai.state = 'idle';
    ai.digDir = digDir;
    ai.decideIn = 200;
    if (ai.aimDir !== digDir) e.dir = digDir;
    return;
  }
  ai.digDir = null;

  if (bestDir) {
    ai.state = 'move';
    ai.moveDir = bestDir;
    ai.tx = tileCenter(bestX);
    ai.ty = tileCenter(bestY);
    ai.blockedMs = 0;
    if (!ai.aimDir) e.dir = bestDir;
    return;
  }

  // Boxed in by terrain/hulls: take any free neighbour rather than park here.
  if (anyDir) {
    ai.state = 'move';
    ai.moveDir = anyDir;
    ai.tx = tileCenter(anyX);
    ai.ty = tileCenter(anyY);
    ai.blockedMs = 0;
    if (!ai.aimDir) e.dir = anyDir;
    return;
  }

  ai.state = 'idle';
  ai.decideIn = 180 + rnd() * 220;
}

function baseCenter(game) {
  const base = game.level && game.level.base;
  return base ? { x: tileCenter(base.gx), y: tileCenter(base.gy) } : null;
}

function updateEnemies(game, dt) {
  const frozen = (game.freezeMs || 0) > 0;
  const p = game.player;
  const targetPlayer = p && p.alive ? { x: p.x, y: p.y } : null;
  const targetBase = baseCenter(game);

  for (const e of game.enemies) {
    if (!e || !e.alive) continue;
    if (e.shieldMs > 0) e.shieldMs = Math.max(0, e.shieldMs - dt);
    if (e.spawnMs > 0) e.spawnMs = Math.max(0, e.spawnMs - dt);
    if (e.cooldownLeft > 0) e.cooldownLeft = Math.max(0, e.cooldownLeft - dt);
    if (frozen) continue;
    if (e.spawnMs > 0) continue;

    const ai = e.ai || (e.ai = newAI(e.x, e.y));
    if (ai.goalIn > 0) ai.goalIn -= dt;
    if (ai.avoidTtl > 0) ai.avoidTtl -= dt;
    if (ai.aimHold > 0) ai.aimHold -= dt;

    // firing line, re-checked ~11x/s per tank
    ai.aimIn -= dt;
    if (ai.aimIn <= 0) {
      ai.aimIn = 90;
      // A tank that happens to sit on the eagle's column/row must not delete the
      // base from twenty tiles away: that is a coin flip, not a fight. It has to
      // come into range first.
      const baseAim = targetBase ? aimLine(game, e, targetBase.x, targetBase.y) : null;
      const dBase = targetBase
        ? Math.max(Math.abs(e.x - targetBase.x), Math.abs(e.y - targetBase.y))
        : Infinity;
      ai.remoteBase = baseAim && dBase > BASE_SHOT_RANGE ? baseAim : null;
      let tgt = null;
      if (ai.goal === 'base' && targetBase && !ai.remoteBase) tgt = targetBase;
      else tgt = targetPlayer || targetBase;
      ai.aimDir = tgt ? aimLine(game, e, tgt.x, tgt.y) : null;
      if (ai.aimDir && ai.remoteBase && ai.aimDir === ai.remoteBase) ai.aimDir = null;
    }
    if (ai.aimDir) e.dir = ai.aimDir;

    if (e.cooldownLeft <= 0) {
      if (ai.aimDir) {
        fire(game, e, 'enemy');
        if (e.variant === 'power') ai.aimHold = POWER_AIM_HOLD_MS; // power holds the angle
      } else if (ai.digDir) {
        e.dir = ai.digDir;
        fire(game, e, 'enemy');
      } else {
        // Blind fire is reserved for "something real is right there": a wall to
        // chew through or a hull in the lane. Firing into a 20-tile open lane
        // only ever produced random eagle kills.
        const rate = e.variant === 'fast' ? 1.4 : 0.35; // fast harasses while driving
        if (rnd() < rate * (dt / 1000)) {
          if (ai.moveDir) e.dir = ai.moveDir;
          if (laneHitAhead(game, e, BLIND_FIRE_PX) && !(ai.remoteBase && e.dir === ai.remoteBase)) {
            fire(game, e, 'enemy');
          }
        }
      }
    }

    // movement
    if (ai.aimHold > 0) continue; // power tanks stand still on their firing line
    if (ai.state === 'move') {
      if (moveEnemyHull(game, e, dt)) { ai.state = 'idle'; ai.decideIn = 0; }
      else if (ai.blockedMs > BACKOFF_MS) enemyReverse(game, e);
    } else if (ai.decideIn > 0) {
      ai.decideIn -= dt;
    } else {
      enemyDecide(game, e);
    }
  }
}

/* ------------------------------------------------------------- player tick */

function updatePlayer(game, dt) {
  const p = game.player;
  if (!p || !p.alive) return;
  if (p.cooldownLeft > 0) p.cooldownLeft = Math.max(0, p.cooldownLeft - dt);
  if (p.shieldMs > 0) p.shieldMs = Math.max(0, p.shieldMs - dt);
  if (p.spawnMs > 0) p.spawnMs = Math.max(0, p.spawnMs - dt);

  const dirs = heldDirs(game);
  if (dirs.length) {
    const dir = dirs.indexOf(p.dir) !== -1 ? p.dir : dirs[dirs.length - 1];
    if (dir !== p.dir) snapPlayerTurn(game, p, dir);
    movePlayerHull(game, p, dt);
  }

  // fire on the edge key only: input.js puts ' ' in pressed per keydown.
  // A short buffer keeps a tap pressed during cooldown from being eaten, and a
  // *held* fire key (keyboard auto-repeat or the touch pad) keeps the buffer
  // topped up so holding really does mean hold-to-shoot.
  const keys = game.keys;
  const heldFire = !!keys && typeof keys.has === 'function' && (keys.has(' ') || keys.has('fire'));
  if (game.pressed && (game.pressed.has(' ') || game.pressed.has('fire'))) p.fireBuffer = 170;
  else if (heldFire) p.fireBuffer = Math.max(p.fireBuffer, 40);
  if (p.fireBuffer > 0) {
    p.fireBuffer = Math.max(0, p.fireBuffer - dt);
    if (p.cooldownLeft <= 0 && fire(game, p, 'player')) p.fireBuffer = 0;
  }
}

/* ------------------------------------------------------------------ effects */

function updateEffects(game, dt) {
  const list = game.effects;
  for (let i = list.length - 1; i >= 0; i--) {
    const fx = list[i];
    fx.t += dt;
    if (fx.t >= fx.ttl) {
      const dead = list[i];
      list.splice(i, 1);
      if (fxPool.length < FX_POOL_CAP) fxPool.push(dead);
    }
  }
}

/* ------------------------------------------------------------------ outcome */

function checkOutcome(game) {
  if (game.baseBroken || (game.lives | 0) < 0) {
    if (game.mode !== 'gameover') {
      game.mode = 'gameover';
      try { sfx('gameover'); } catch { /* no audio */ }
    }
    return;
  }
  const playerAlive = game.player && game.player.alive;
  if ((game.queued | 0) === 0 && game.enemies.length === 0 && !game.baseBroken && playerAlive) {
    if (!game.stageClearAwarded) {
      game.stageClearAwarded = true;
      game.score = (game.score | 0) + SCORE.stageClear;
    }
    game.mode = 'stageclear';
    try { sfx('stageclear'); } catch { /* no audio */ }
  }
}

/* -------------------------------------------------------------------- stage */

export function resetStage(game, stage) {
  if (!game) return;
  const st = Math.max(1, stage | 0 || 1);
  game.stage = st;
  game.level = createLevel(st);
  game.time = 0;
  game.baseBroken = false;
  game.queued = RULES.enemiesPerStage;
  clearList(game, 'enemies');
  clearList(game, 'bullets');
  clearList(game, 'powerups');
  clearList(game, 'effects');
  game.freezeMs = 0;
  game.fortifyMs = 0;
  game.spawnTimer = RULES.spawnIntervalMs; // first spawn lands on the first tick
  game.spawnCycle = 0;
  game.spawnHistory = [];
  game.stageClearAwarded = false;
  game.playerLevel = clampInt(game.playerLevel || 1, 1, 3);
  if (game.level && game.level.baseAlive === false) game.level.baseAlive = true;
  navEpoch++; // level object may be reused/cached by level.js

  const spawn = (game.level && game.level.playerSpawn) || { x: VIEW_W / 2, y: VIEW_H - TILE * 1.5 };
  game.player = makePlayer(game, spawn.x, spawn.y);
  game.player.shieldMs = TANK.spawnShieldMs;
  // NOTE: game.mode is owned by main.js — resetStage never writes it.
}

/* ------------------------------------------------------------------- update */

export function updateGameplay(game, dt) {
  if (!game || !game.level || !game.player) return;
  if (!(dt > 0)) return;
  const step = Math.min(dt, 100);
  game.time = (game.time || 0) + step;

  if ((game.freezeMs || 0) > 0) {
    game.freezeMs -= step;
    if (game.freezeMs <= 0) game.freezeMs = 0;
  }
  if ((game.fortifyMs || 0) > 0) {
    game.fortifyMs -= step;
    if (game.fortifyMs <= 0) {
      game.fortifyMs = 0;
      if (game.level) fortifyBase(game.level, false);
    }
  }

  if (!Array.isArray(game.bullets)) game.bullets = [];
  if (!Array.isArray(game.enemies)) game.enemies = [];
  if (!Array.isArray(game.powerups)) game.powerups = [];
  if (!Array.isArray(game.effects)) game.effects = [];

  spawnTick(game, step);
  updateEnemies(game, step);
  updatePlayer(game, step);
  updateBullets(game, step);
  sweep(game.enemies, (e) => !e || !e.alive);
  updatePowerups(game, step);
  updateEffects(game, step);
  checkOutcome(game);
}

/* ----------------------------------------------------------------- drawing */

function tankColors(variant) {
  switch (variant) {
    case 'player': return [PALETTE.player, PALETTE.playerDark, '#a5f3fc'];
    case 'fast': return [PALETTE.enemyFast, '#3f6212', '#d9f99d'];
    case 'power': return [PALETTE.enemyPower, '#6d28d9', '#e9d5ff'];
    case 'armor': return [PALETTE.enemyArmor, '#9a3412', '#fdba74'];
    default: return [PALETTE.enemy, '#9f1239', '#fda4af'];
  }
}

function drawTank(ctx, t, game, time) {
  const [main, dark, light] = tankColors(t.variant);
  const spawning = (t.spawnMs || 0) > 0;
  ctx.save();
  ctx.translate(Math.round(t.x), Math.round(t.y));

  const showBody = !spawning || Math.floor(time / 70) % 2 === 0;
  if (showBody) {
    ctx.save();
    ctx.rotate(ROT[t.dir] || 0);

    // tracks + treads
    ctx.fillStyle = dark;
    ctx.fillRect(-14, -14, 5, 28);
    ctx.fillRect(9, -14, 5, 28);
    ctx.fillStyle = 'rgba(11,15,23,0.72)';
    for (let i = 0; i < 4; i++) {
      ctx.fillRect(-14, -11 + i * 7, 5, 2);
      ctx.fillRect(9, -11 + i * 7, 5, 2);
    }

    // hull
    ctx.fillStyle = main;
    ctx.fillRect(-9, -12, 18, 24);
    ctx.fillStyle = dark;
    ctx.fillRect(-6, -9, 12, 17);

    // turret + barrel
    ctx.fillStyle = main;
    ctx.fillRect(-6, -7, 12, 12);
    ctx.fillRect(-2, -18, 4, 12);
    ctx.fillStyle = light;
    ctx.fillRect(-1, -18, 2, 10);
    ctx.fillStyle = dark;
    ctx.fillRect(-3, -3, 6, 5);

    // variant marks
    ctx.fillStyle = light;
    if (t.variant === 'armor') {
      ctx.fillRect(-9, -12, 18, 2);
      ctx.fillRect(-9, 10, 18, 2);
      ctx.fillRect(-9, -12, 2, 24);
    } else if (t.variant === 'power') {
      ctx.fillRect(-1, -12, 2, 3);
      ctx.fillRect(-1, 9, 2, 3);
    } else if (t.variant === 'fast') {
      ctx.fillRect(-9, -12, 4, 2);
      ctx.fillRect(5, -12, 4, 2);
    }
    ctx.restore();
  }

  // star power pips (never rotated)
  if (t.kind === 'player') {
    const lvl = clampInt(game.playerLevel || 1, 1, 3);
    if (lvl >= 2) {
      ctx.fillStyle = PALETTE.bullet;
      const spots = lvl >= 3 ? [-6, 6] : [0];
      for (const ox of spots) {
        ctx.fillRect(ox - 1, 15, 3, 2);
        ctx.fillRect(ox - 2, 17, 5, 2);
      }
    }
  }

  // shield / spawn ring
  if ((t.shieldMs || 0) > 0 || spawning) {
    const pulse = 0.5 + 0.35 * Math.sin(time / 90 + t.x * 0.05);
    ctx.globalAlpha = Math.max(0.18, pulse);
    ctx.strokeStyle = PALETTE.shield;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(0, 0, 18, 0, Math.PI * 2);
    ctx.stroke();
    if ((t.shieldMs || 0) > 0) {
      ctx.globalAlpha = 0.22;
      ctx.beginPath();
      ctx.arc(0, 0, 13, 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.globalAlpha = 1;
  }

  // armour hp pips
  if (t.kind === 'enemy' && t.hp > 1) {
    ctx.fillStyle = PALETTE.danger;
    for (let i = 0; i < t.hp; i++) ctx.fillRect(-6 + i * 4, -21, 3, 3);
  }
  ctx.restore();
}

function drawBullets(ctx, game) {
  for (const b of game.bullets) {
    if (!b.alive) continue;
    const x = Math.round(b.x), y = Math.round(b.y);
    const v = VEC[b.dir] || VEC.up;
    ctx.fillStyle = PALETTE.bullet;
    ctx.globalAlpha = 0.28;
    ctx.fillRect(x - 5 + v.x * 3, y - 5 + v.y * 3, 10, 10);
    ctx.globalAlpha = 0.6;
    ctx.fillRect(x - 3 + v.x * 2, y - 3 + v.y * 2, 6, 6);
    ctx.globalAlpha = 1;
    ctx.fillStyle = '#fffbeb';
    ctx.fillRect(x - 1 + v.x * 3, y - 1 + v.y * 3, 3, 3);
  }
  ctx.globalAlpha = 1;
}

function iconStar(ctx, col) {
  ctx.fillStyle = col;
  ctx.beginPath();
  for (let i = 0; i < 10; i++) {
    const a = -Math.PI / 2 + i * Math.PI / 5;
    const r = i % 2 ? 3.4 : 8;
    const x = Math.cos(a) * r, y = Math.sin(a) * r;
    if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
  }
  ctx.closePath();
  ctx.fill();
}

function drawPowerupIcon(ctx, kind, col) {
  switch (kind) {
    case 'star':
      iconStar(ctx, col);
      break;
    case 'grenade':
      ctx.fillStyle = col;
      ctx.beginPath();
      ctx.arc(0, 1.5, 6, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = col;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(3, -4);
      ctx.lineTo(6, -8);
      ctx.stroke();
      ctx.fillStyle = '#fde047';
      ctx.fillRect(5, -10, 3, 3);
      break;
    case 'helmet':
      ctx.fillStyle = col;
      ctx.beginPath();
      ctx.arc(0, 1, 7, Math.PI, Math.PI * 2);
      ctx.lineTo(7, 1);
      ctx.closePath();
      ctx.fill();
      ctx.fillRect(-8, 1, 16, 3);
      break;
    case 'shovel':
      ctx.strokeStyle = col;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(0, -9);
      ctx.lineTo(0, 0);
      ctx.stroke();
      ctx.fillStyle = col;
      ctx.beginPath();
      ctx.moveTo(-7, 0);
      ctx.lineTo(7, 0);
      ctx.lineTo(0, 8);
      ctx.closePath();
      ctx.fill();
      break;
    case 'life':
      ctx.fillStyle = col;
      ctx.beginPath();
      ctx.arc(-3.5, -3, 4, 0, Math.PI * 2);
      ctx.arc(3.5, -3, 4, 0, Math.PI * 2);
      ctx.fill();
      ctx.beginPath();
      ctx.moveTo(-7.2, -1.5);
      ctx.lineTo(7.2, -1.5);
      ctx.lineTo(0, 8);
      ctx.closePath();
      ctx.fill();
      break;
    case 'clock':
      ctx.strokeStyle = col;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(0, 0, 7, 0, Math.PI * 2);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(0, 0);
      ctx.lineTo(0, -4.5);
      ctx.moveTo(0, 0);
      ctx.lineTo(3.5, 1.5);
      ctx.stroke();
      break;
    default:
      break;
  }
}

function drawPowerups(ctx, game, time) {
  for (const pu of game.powerups) {
    if (pu.ttl <= 0) continue;
    const col = POWERUP_COLOR[pu.kind] || PALETTE.accent;
    const bob = Math.sin(time / 260 + pu.x * 0.07) * 1.5;
    // last 3s: blink faster as it gets closer to vanishing
    let blink = 1;
    if (pu.ttl < POWERUP_BLINK_MS) {
      const urgency = 1 - pu.ttl / POWERUP_BLINK_MS;
      const rate = 110 - 55 * urgency;
      blink = 0.3 + 0.7 * Math.abs(Math.sin(time / rate));
    }
    ctx.save();
    ctx.globalAlpha = blink;
    ctx.translate(Math.round(pu.x), Math.round(pu.y + bob));

    // soft halo so it reads on both brick and brick-dark backgrounds
    ctx.globalAlpha = blink * 0.18;
    ctx.fillStyle = col;
    ctx.beginPath();
    ctx.arc(0, 0, 17 + Math.sin(time / 220) * 1.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.globalAlpha = blink;

    ctx.fillStyle = 'rgba(11,15,23,0.92)';
    ctx.fillRect(-13, -13, 26, 26);
    ctx.strokeStyle = col;
    ctx.lineWidth = 2;
    ctx.strokeRect(-12, -12, 24, 24);
    ctx.globalAlpha = blink * 0.55;
    ctx.fillStyle = col;
    ctx.fillRect(-13, -13, 4, 2);
    ctx.fillRect(9, -13, 4, 2);
    ctx.fillRect(-13, 11, 4, 2);
    ctx.fillRect(9, 11, 4, 2);
    ctx.globalAlpha = blink;

    drawPowerupIcon(ctx, pu.kind, col);
    ctx.restore();
    ctx.globalAlpha = 1;
  }
}

function drawExplosion(ctx, fx, k, fade) {
  const big = fx.big;
  const R = big ? 38 : 26;

  // 1) white core flash
  if (k < 0.24) {
    const f = 1 - k / 0.24;
    ctx.globalAlpha = f * 0.9;
    ctx.fillStyle = '#fff7ed';
    ctx.beginPath();
    ctx.arc(fx.x, fx.y, (big ? 15 : 10) * (0.5 + k * 2.2), 0, Math.PI * 2);
    ctx.fill();
  }

  // 2) shock rings
  const r = 5 + R * k;
  ctx.globalAlpha = fade * 0.95;
  ctx.strokeStyle = k < 0.35 ? '#fef3c7' : '#f97316';
  ctx.lineWidth = big ? 3.5 : 2.5;
  ctx.beginPath();
  ctx.arc(fx.x, fx.y, r, 0, Math.PI * 2);
  ctx.stroke();
  ctx.globalAlpha = fade * 0.55;
  ctx.strokeStyle = '#fbbf24';
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.arc(fx.x, fx.y, r * 0.55, 0, Math.PI * 2);
  ctx.stroke();

  // 3) staggered debris (derived from the index — no particle objects)
  for (let i = 0; i < 8; i++) {
    const delay = (i % 3) * 0.08;
    const kk = clamp01((k - delay) / 0.75);
    if (kk <= 0) continue;
    const a = i * Math.PI / 4 + fx.seed;
    const d = R * kk;
    const s = Math.max(1, Math.round(3 * (1 - kk)));
    ctx.globalAlpha = (1 - kk) * 0.9;
    ctx.fillStyle = kk < 0.5 ? '#fbbf24' : '#f97316';
    ctx.fillRect(Math.round(fx.x + Math.cos(a) * d) - s, Math.round(fx.y + Math.sin(a) * d) - s, s * 2, s * 2);
  }

  // 4) smoke puffs, big blasts only
  if (big) {
    for (let i = 0; i < 3; i++) {
      const kk = clamp01((k - 0.12 - i * 0.1) / 0.8);
      if (kk <= 0) continue;
      ctx.globalAlpha = (1 - kk) * 0.16;
      ctx.fillStyle = '#94a3b8';
      ctx.beginPath();
      ctx.arc(fx.x + Math.cos(fx.seed + i * 2.1) * 12 * kk, fx.y + Math.sin(fx.seed + i * 2.1) * 12 * kk, 8 + 14 * kk, 0, Math.PI * 2);
      ctx.fill();
    }
  }
  ctx.globalAlpha = 1;
}

function drawEffects(ctx, game) {
  for (const fx of game.effects) {
    const k = clamp01(fx.t / fx.ttl);
    const fade = 1 - k;
    switch (fx.kind) {
      case 'score':
        ctx.save();
        ctx.globalAlpha = fade;
        ctx.fillStyle = '#fde047';
        ctx.font = 'bold 14px ui-monospace, SFMono-Regular, Menlo, monospace';
        ctx.textAlign = 'center';
        ctx.fillText(fx.text || '', Math.round(fx.x), Math.round(fx.y - k * 20));
        ctx.restore();
        break;
      case 'explosion':
        drawExplosion(ctx, fx, k, fade);
        break;
      case 'muzzle': {
        const v = VEC[fx.dir] || VEC.up;
        ctx.globalAlpha = fade * 0.95;
        ctx.fillStyle = '#fef9c3';
        ctx.beginPath();
        ctx.moveTo(fx.x + v.x * 6, fx.y + v.y * 6);
        ctx.lineTo(fx.x - v.y * 5 - v.x * 2, fx.y + v.x * 5 - v.y * 2);
        ctx.lineTo(fx.x + v.y * 5 - v.x * 2, fx.y - v.x * 5 - v.y * 2);
        ctx.closePath();
        ctx.fill();
        ctx.globalAlpha = 1;
        break;
      }
      case 'pickup': {
        const col = fx.color || PALETTE.accent;
        ctx.globalAlpha = fade * 0.9;
        ctx.strokeStyle = col;
        ctx.lineWidth = 2;
        ctx.strokeRect(fx.x - (6 + 18 * k), fx.y - (6 + 18 * k), (6 + 18 * k) * 2, (6 + 18 * k) * 2);
        ctx.fillStyle = col;
        for (let i = 0; i < 6; i++) {
          const a = i * Math.PI / 3 + fx.seed;
          const d = 10 + 22 * k;
          ctx.fillRect(Math.round(fx.x + Math.cos(a) * d) - 1, Math.round(fx.y + Math.sin(a) * d - k * 12) - 1, 3, 3);
        }
        ctx.globalAlpha = 1;
        break;
      }
      case 'shield': {
        const col = fx.color || PALETTE.shield;
        ctx.globalAlpha = fade * 0.9;
        ctx.strokeStyle = col;
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(fx.x, fx.y, 6 + 14 * k, 0, Math.PI * 2);
        ctx.stroke();
        ctx.globalAlpha = 1;
        break;
      }
      default: {
        // spark: a bright cross plus expanding ring, sized by tier
        const t = fx.tier || 1;
        const r = (2 + 9 * k) * (0.8 + t * 0.25);
        ctx.globalAlpha = fade * 0.9;
        ctx.strokeStyle = '#fde68a';
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.arc(fx.x, fx.y, r, 0, Math.PI * 2);
        ctx.stroke();
        ctx.fillStyle = '#fef3c7';
        ctx.fillRect(Math.round(fx.x) - 1, Math.round(fx.y) - 1, 3, 3);
        ctx.globalAlpha = fade * 0.7;
        const arm = 3 + r;
        ctx.fillRect(Math.round(fx.x - arm), Math.round(fx.y) - 1, arm, 2);
        ctx.fillRect(Math.round(fx.x) + 2, Math.round(fx.y) - 1, arm, 2);
        ctx.fillRect(Math.round(fx.x) - 1, Math.round(fx.y - arm), 2, arm);
        ctx.fillRect(Math.round(fx.x) - 1, Math.round(fx.y) + 2, 2, arm);
        ctx.globalAlpha = 1;
        break;
      }
    }
  }
  ctx.globalAlpha = 1;
}

export function drawGameplay(ctx, game) {
  if (!ctx || !game) return;
  const time = game.time || 0;
  drawPowerups(ctx, game, time);
  if (game.player && game.player.alive) drawTank(ctx, game.player, game, time);
  if (game.enemies) for (const e of game.enemies) if (e && e.alive) drawTank(ctx, e, game, time);
  drawBullets(ctx, game);
  if (game.effects) drawEffects(ctx, game);
}
