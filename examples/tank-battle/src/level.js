// Battlefield: 26x26 tile terrain, collision queries and all ground/cover rendering.
// Depends only on ./config.js. createLevel(stage) is pure + deterministic per stage.
//
// Layers (contract with main.js, unchanged):
//   drawGround(ctx, level, time)  -> floor, water, ice   (bottom)
//   ...gameplay...
//   drawCover(ctx, level)         -> brick, steel, eagle, tree canopy (top: trees hide tanks)
//
// Everything static is baked into two offscreen canvases per level (floor + cover) and
// blitted once per frame; only water/ice animation is drawn live.

import { TILE, COLS, ROWS, VIEW_W, VIEW_H, PALETTE } from './config.js';

export const T_EMPTY = 0, T_BRICK = 1, T_STEEL = 2, T_WATER = 3, T_TREE = 4, T_BASE = 5, T_ICE = 6;

// The eagle sits on the last row, so nothing can drive or shoot under it
// (the grid edge is one of its four walls). It is walled on every other side.
const BASE_GX = 12, BASE_GY = ROWS - 1;
// Player spawn sits left of the eagle, well outside the base defence ring.
const PLAYER_GX = 7, PLAYER_GY = BASE_GY;
const SPAWN_COLS = [0, 12, 24];

// Outer bunker: a 5-wide brick wall above the eagle plus 2 bricks on each side
// of it (BBBBB / BBEBB). Every in-grid approach crosses brick, and the centre of
// the wall is filled on purpose: a gap directly above the eagle would be a
// straight vertical lane into it.
const SHELL = [
  [-2, -1], [-1, -1], [0, -1], [1, -1], [2, -1],
  [-2, 0], [-1, 0], [1, 0], [2, 0],
];
// Shovel reinforcement: the classic 5 cells, a subset of the shell.
const SHIELD = [[-1, 0], [1, 0], [-1, -1], [0, -1], [1, -1]];
const SHOVEL_MS = 12000;

// Clear zones: nothing authored/generated may land here.
const SPAWN_CLEAR_ROWS = 3;      // top three rows of each enemy lane
const BASE_CLEAR = 2;            // tiles kept open around the bunker (brief requirement)

const SOLID = 1 << T_BRICK | 1 << T_STEEL | 1 << T_WATER | 1 << T_BASE;
// Tanks drive under trees and over ice; only water/rock/brick/eagle stop them.
const DRIVEABLE = 1 << T_EMPTY | 1 << T_TREE | 1 << T_ICE;

function isSolidCode(code) {
  return ((SOLID >>> code) & 1) === 1;
}

// ---------------------------------------------------------------- stage plans
// Authored in the "left half" space and mirrored about the 12|13 column pair,
// so both sides of the field are identical. Each entry: [gx, gy, w, h, code].

// Stage 1 — open drill field. Wide lanes, a handful of small blocks, ice strips.
const PLAN_OPEN = [
  [3, 4, 2, 2, T_BRICK], [7, 2, 2, 1, T_BRICK], [10, 5, 2, 2, T_STEEL],
  [1, 9, 2, 1, T_BRICK], [5, 10, 2, 2, T_BRICK],
  [2, 13, 2, 2, T_ICE], [6, 14, 3, 1, T_BRICK],
  [9, 18, 2, 2, T_STEEL],
  [2, 19, 2, 2, T_BRICK], [6, 20, 2, 1, T_BRICK], [1, 21, 2, 1, T_BRICK],
];

// Stage 2 — brick maze. Long straight walls with staggered one-tile doorways, so
// the field is corridors instead of clusters; almost no steel, so a player who
// cannot find the door can always blast one.
const PLAN_MAZE = [
  // vertical spines (mirrored: x -> 25 - x)
  [3, 2, 1, 5, T_BRICK], [6, 4, 1, 6, T_BRICK], [9, 2, 1, 4, T_BRICK],
  [3, 9, 1, 4, T_BRICK], [9, 8, 1, 5, T_BRICK], [6, 12, 1, 4, T_BRICK],
  [3, 15, 1, 5, T_BRICK], [6, 18, 1, 4, T_BRICK], [9, 17, 1, 3, T_BRICK],
  // horizontal walls with a doorway punched next to each spine
  [0, 7, 3, 1, T_BRICK], [4, 7, 2, 1, T_BRICK], [10, 6, 3, 1, T_BRICK],
  [0, 13, 2, 1, T_BRICK], [4, 14, 3, 1, T_BRICK],
  [1, 20, 2, 1, T_BRICK], [7, 16, 3, 1, T_BRICK],
  [5, 21, 1, 2, T_BRICK], [1, 22, 3, 1, T_BRICK],
  // two steel locks where the corridors cross
  [10, 11, 2, 1, T_STEEL], [1, 11, 2, 1, T_STEEL],
];

// Stage 3 — combined arms. Water ponds cut the field in two, tree groves kill
// long sight lines, steel keeps the ponds from being trivialised. Few bricks.
const PLAN_MIX = [
  [9, 3, 2, 2, T_STEEL], [0, 3, 1, 3, T_STEEL], [5, 5, 2, 1, T_BRICK],
  [2, 5, 6, 2, T_WATER],
  [1, 10, 6, 2, T_TREE], [8, 9, 1, 2, T_BRICK],
  [3, 12, 3, 2, T_WATER],
  [3, 16, 2, 2, T_STEEL], [8, 16, 4, 2, T_TREE],
  [0, 19, 3, 2, T_BRICK], [4, 20, 2, 1, T_BRICK], [9, 20, 2, 1, T_BRICK],
  [2, 22, 2, 2, T_TREE],
];

const PLANS = [null, PLAN_OPEN, PLAN_MAZE, PLAN_MIX];

// ---------------------------------------------------------------- helpers

function mulberry32(a) {
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hash2(gx, gy) {
  let h = (gx * 374761393 + gy * 668265263) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177) | 0;
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

function hashInt(gx, gy) {
  return Math.abs((gx * 2654435761 + gy * 40503) | 0);
}

// ---------------------------------------------------------------- connectivity

// 4-neighbour flood over tiles a tank can actually occupy. Bricks count as walls
// (the player may tunnel, but "reachable without shooting" is the strict case we
// guarantee). Returns a Uint8Array of visited tile indices.
function flood(grid, cols, rows, sx, sy) {
  const seen = new Uint8Array(cols * rows);
  const start = sy * cols + sx;
  if (!((DRIVEABLE >>> grid[start]) & 1)) return seen;
  const stack = [start];
  seen[start] = 1;
  while (stack.length) {
    const i = stack.pop();
    const x = i % cols, y = (i / cols) | 0;
    if (x > 0 && !seen[i - 1] && ((DRIVEABLE >>> grid[i - 1]) & 1)) { seen[i - 1] = 1; stack.push(i - 1); }
    if (x < cols - 1 && !seen[i + 1] && ((DRIVEABLE >>> grid[i + 1]) & 1)) { seen[i + 1] = 1; stack.push(i + 1); }
    if (y > 0 && !seen[i - cols] && ((DRIVEABLE >>> grid[i - cols]) & 1)) { seen[i - cols] = 1; stack.push(i - cols); }
    if (y < rows - 1 && !seen[i + cols] && ((DRIVEABLE >>> grid[i + cols]) & 1)) { seen[i + cols] = 1; stack.push(i + cols); }
  }
  return seen;
}

function spawnTiles(cols) {
  return SPAWN_COLS.map((gx) => ({ gx, gy: 0 }));
}

// True when the player spawn tile reaches every enemy spawn tile.
function connected(grid, cols, rows) {
  const seen = flood(grid, cols, rows, PLAYER_GX, PLAYER_GY);
  const st = spawnTiles(cols);
  for (let i = 0; i < st.length; i++) {
    if (!seen[st[i].gy * cols + st[i].gx]) return false;
  }
  return true;
}

// Last-resort repair: cheapest 4-neighbour path from the player to one spawn,
// counting brick/steel/water as "expensive", then flatten whatever it crosses.
// Deterministic, never touches the bunker shell or the eagle.
function carveTo(level, tx, ty) {
  const cols = level.cols, rows = level.rows, grid = level.grid;
  const n = cols * rows;
  const cost = new Float64Array(n);
  const dist = new Float64Array(n).fill(Infinity);
  const prev = new Int32Array(n).fill(-1);
  const done = new Uint8Array(n);
  const forbidden = new Uint8Array(n);
  const costOf = [1, 12, 60, 240, 1, 1e9, 1]; // by tile code

  for (let i = 0; i < SHELL.length; i++) {
    const gx = BASE_GX + SHELL[i][0], gy = BASE_GY + SHELL[i][1];
    if (gx >= 0 && gy >= 0 && gx < cols && gy < rows) forbidden[gy * cols + gx] = 1;
  }
  forbidden[BASE_GY * cols + BASE_GX] = 1;
  for (let i = 0; i < n; i++) cost[i] = costOf[grid[i]] || 1;

  const start = PLAYER_GY * cols + PLAYER_GX;
  dist[start] = 0;
  for (;;) {
    let u = -1, best = Infinity;
    for (let i = 0; i < n; i++) if (!done[i] && !forbidden[i] && dist[i] < best) { best = dist[i]; u = i; }
    if (u < 0) break;
    done[u] = 1;
    if (u === ty * cols + tx) break;
    const x = u % cols, y = (u / cols) | 0;
    const push = (v) => {
      if (done[v] || forbidden[v]) return;
      const nd = best + cost[v];
      if (nd < dist[v]) { dist[v] = nd; prev[v] = u; }
    };
    if (x > 0) push(u - 1);
    if (x < cols - 1) push(u + 1);
    if (y > 0) push(u - cols);
    if (y < rows - 1) push(u + cols);
  }

  const goal = ty * cols + tx;
  if (!Number.isFinite(dist[goal])) return false;
  for (let i = goal; i >= 0; i = prev[i]) {
    const c = grid[i];
    if (c === T_BRICK || c === T_STEEL || c === T_WATER) grid[i] = T_EMPTY;
    if (i === start) break;
  }
  return true;
}

function applyShell(grid, cols, rows) {
  grid[BASE_GY * cols + BASE_GX] = T_BASE;
  for (let i = 0; i < SHELL.length; i++) {
    const gx = BASE_GX + SHELL[i][0], gy = BASE_GY + SHELL[i][1];
    if (gx < 0 || gy < 0 || gx >= cols || gy >= rows) continue;
    grid[gy * cols + gx] = T_BRICK;
  }
}

// ---------------------------------------------------------------- level build

function buildGrid(st, thin) {
  const cols = COLS, rows = ROWS;
  const grid = new Uint8Array(cols * rows);
  const rnd = mulberry32((0x51f3 ^ (st * 0x9e37) ^ (thin * 0x2545)) >>> 0);

  const put = (gx, gy, c) => {
    if (gx < 0 || gy < 0 || gx >= cols || gy >= rows) return;
    grid[gy * cols + gx] = c;
  };
  const clearRect = (gx, gy, w, h) => {
    for (let y = gy; y < gy + h; y++) for (let x = gx; x < gx + w; x++) put(x, y, T_EMPTY);
  };

  // 1. authored plan, mirrored.
  const plan = PLANS[st];
  for (let i = 0; i < plan.length; i++) {
    const [gx, gy, w, h, c] = plan[i];
    for (let y = gy; y < gy + h; y++) {
      for (let x = gx; x < gx + w; x++) {
        put(x, y, c);
        put(cols - x - 1, y, c);
      }
    }
  }

  // 2. per-stage growth: extra terrain in a stage's own flavour, only where empty.
  const grow = {
    1: { n: 3, w: 1, sigma: 0, code: T_BRICK },   // stage 1 stays sparse
    2: { n: 6, w: 2, sigma: 0, code: T_BRICK },   // stage 2 thickens the maze
    3: { n: 4, w: 2, sigma: 0, code: T_TREE },    // stage 3 adds more canopy
  }[st];
  for (let i = 0; i < grow.n; i++) {
    const gx = 1 + Math.floor(rnd() * 10);
    const gy = 3 + Math.floor(rnd() * 16);
    const w = 1 + Math.floor(rnd() * grow.w);
    const h = 1 + Math.floor(rnd() * 2);
    const code = st === 3 && rnd() < 0.4 ? T_WATER : grow.code;
    for (const ox of [gx, cols - gx - w]) {
      for (let y = gy; y < gy + h; y++) {
        for (let x = ox; x < ox + w; x++) {
          if (x >= 0 && y >= 0 && x < cols && y < rows && grid[y * cols + x] === T_EMPTY) {
            grid[y * cols + x] = code;
          }
        }
      }
    }
  }

  // 3. guaranteed-open structures.
  //    Enemy lanes: a 3-wide, 3-tall pocket under every spawn so a tank always
  //    fits and can drive out.
  for (let i = 0; i < SPAWN_COLS.length; i++) {
    const c = SPAWN_COLS[i];
    clearRect(c - 1, 0, 3, SPAWN_CLEAR_ROWS);
  }
  //    Player pocket.
  clearRect(PLAYER_GX - 2, PLAYER_GY - 2, 5, 3);
  //    Base defence ring: two clear tiles on every side of the bunker, so the
  //    player always has room to park and shoot the attackers off the eagle.
  clearRect(BASE_GX - 2 - BASE_CLEAR, BASE_GY - BASE_CLEAR, 2 * BASE_CLEAR + 5, BASE_CLEAR + 1);

  // 4. thinning pass for retries: knock out cheap walls, never water/groves that
  //    carry the stage's identity, and never the reserved zones.
  if (thin > 0) {
    const removable = [];
    for (let i = 0; i < grid.length; i++) if (grid[i] === T_BRICK || grid[i] === T_STEEL) removable.push(i);
    for (let i = removable.length - 1; i > 0; i--) {
      const j = Math.floor(rnd() * (i + 1));
      const t = removable[i]; removable[i] = removable[j]; removable[j] = t;
    }
    const take = Math.min(removable.length, thin * 12);
    for (let i = 0; i < take; i++) grid[removable[i]] = T_EMPTY;
  }

  // 5. eagle + bunker shell (always last; nothing may overwrite them).
  applyShell(grid, cols, rows);
  return grid;
}

const MAX_ATTEMPTS = 8;

export function createLevel(stage) {
  const st = Math.min(3, Math.max(1, (stage | 0) || 1));
  const cols = COLS, rows = ROWS;
  const half = TILE / 2;

  let grid = null;
  let attempts = 0;

  // Generate, then prove the player spawn can reach all three enemy spawns.
  // Each retry removes a few walls (monotone: only ever easier), so this
  // converges instead of looping.
  for (let thin = 0; thin < MAX_ATTEMPTS; thin++) {
    attempts = thin + 1;
    const candidate = buildGrid(st, thin);
    if (connected(candidate, cols, rows)) { grid = candidate; break; }
    if (thin === MAX_ATTEMPTS - 2) grid = candidate; // remember the last one to carve
  }

  // Belt and braces: carve a corridor to anything still cut off.
  if (!grid) grid = buildGrid(st, 0);
  let carved = 0;
  for (let guard = 0; guard < 6; guard++) {
    const seen = flood(grid, cols, rows, PLAYER_GX, PLAYER_GY);
    const st2 = spawnTiles(cols);
    let fixed = false;
    for (let i = 0; i < st2.length; i++) {
      const { gx, gy } = st2[i];
      if (!seen[gy * cols + gx]) {
        if (carveTo({ cols, rows, grid }, gx, gy)) { carved++; fixed = true; }
      }
    }
    if (!fixed) break;
  }

  // Final guarantee: if carving still left something cut off (should not happen),
  // fall back to the conservative layout — an open field plus the bunker. Ugly
  // but always playable, and the spawn/base guarantees still hold.
  {
    const seen = flood(grid, cols, rows, PLAYER_GX, PLAYER_GY);
    const st2 = spawnTiles(cols);
    let ok = true;
    for (let i = 0; i < st2.length; i++) {
      if (!seen[st2[i].gy * cols + st2[i].gx]) ok = false;
    }
    if (!ok) {
      for (let i = 0; i < grid.length; i++) {
        const c = grid[i];
        if (c === T_BRICK || c === T_STEEL || c === T_WATER) grid[i] = T_EMPTY;
      }
      applyShell(grid, cols, rows);
      carved = -1; // signals "conservative fallback" in the diagnostics
    }
  }

  return {
    stage: st,
    cols,
    rows,
    grid,
    base: { gx: BASE_GX, gy: BASE_GY },
    baseAlive: true,
    playerSpawn: { x: PLAYER_GX * TILE + half, y: PLAYER_GY * TILE + half },
    enemySpawns: SPAWN_COLS.map((gx) => ({ x: gx * TILE + half, y: half })),
    fortifyMs: 0,
    fortified: new Uint8Array(0), // filled lazily by fortifyBase
    // diagnostics (harmless extras; nothing else reads them)
    genAttempts: attempts,
    genCarved: carved,
  };
}

// ---------------------------------------------------------------- queries

export function codeAt(level, gx, gy) {
  if (gx < 0 || gy < 0 || gx >= level.cols || gy >= level.rows) return T_STEEL;
  return level.grid[gy * level.cols + gx];
}

// Tile query for a tank-sized AABB centred on (x, y).
//
// Two tolerances, both classic Battle City behaviour:
//  * SKIN   — a hair of shrink on every side. Without it, a tank parked exactly
//             flush against a wall (float drift leaves it at 31.9999) reads as
//             overlapping that wall and can no longer move along it: the
//             "hugging the corner and you're stuck" bug.
//  * CORNER — a tile that only clips a corner of the box (<= 3px on one axis)
//             does not block, so sliding along a wall past brick corners does
//             not stop the tank dead.
const SKIN = 0.02;
const CORNER = 3;

export function tankBlocked(level, x, y, half) {
  if (!level || !level.grid) return true;
  const h = half == null ? TILE / 2 - 2 : half;
  const left = x - h, right = x + h, top = y - h, bottom = y + h;
  if (left < 0 || top < 0 || right > VIEW_W || bottom > VIEW_H) return true;

  const cols = level.cols;
  const grid = level.grid;
  const gx0 = Math.floor((left + SKIN) / TILE), gx1 = Math.floor((right - SKIN) / TILE);
  const gy0 = Math.floor((top + SKIN) / TILE), gy1 = Math.floor((bottom - SKIN) / TILE);

  for (let gy = gy0; gy <= gy1; gy++) {
    const ty = gy * TILE;
    const oy = Math.min(bottom, ty + TILE) - Math.max(top, ty);
    if (oy <= CORNER) continue;                    // corner clip on the y axis
    const row = gy * cols;
    for (let gx = gx0; gx <= gx1; gx++) {
      if (!isSolidCode(grid[row + gx])) continue;
      const tx = gx * TILE;
      const ox = Math.min(right, tx + TILE) - Math.max(left, tx);
      if (ox <= CORNER) continue;                  // corner clip on the x axis
      return true;
    }
  }
  return false;
}

function hitAt(level, x, y) {
  const gx = Math.floor(x / TILE), gy = Math.floor(y / TILE);
  const c = codeAt(level, gx, gy);
  if (c === T_BRICK || c === T_STEEL || c === T_BASE) return { gx, gy, code: c };
  return null;
}

const DIR_VEC = {
  up: [0, -1], down: [0, 1], left: [-1, 0], right: [1, 0],
};

// Bullets stop on brick / steel / eagle only. Trees and water are transparent to
// them (classic: canopy hides a tank but does not eat the shell), ice likewise.
// Samples the centre, a small skin, and — when `dir` is given — sweeps back along
// the travel axis so a fast bullet that stepped past a tile this frame still
// registers the hit.
export function bulletHit(level, x, y, dir, back) {
  if (!level || !level.grid) return null;
  const c0 = hitAt(level, x, y);
  if (c0) return c0;

  const S = 2;
  let hit = hitAt(level, x + S, y) || hitAt(level, x - S, y) ||
            hitAt(level, x, y + S) || hitAt(level, x, y - S);
  if (hit) return hit;

  const d = dir && DIR_VEC[dir];
  if (d) {
    // Walk backwards over the distance travelled this frame (default: one
    // max-dt step at bullet speed) so nothing can tunnel through a brick.
    const span = back > 0 ? back : 20;
    const step = 6;
    const steps = Math.min(10, Math.max(1, Math.ceil(span / step)));
    for (let i = 1; i <= steps; i++) {
      hit = hitAt(level, x - d[0] * step * i, y - d[1] * step * i);
      if (hit) return hit;
    }
  }
  return null;
}

// -> true only when a tile actually disappeared. Breaking the eagle sets
// level.baseAlive=false and keeps the tile (returns false).
export function smash(level, gx, gy, power) {
  if (!level || !level.grid) return false;
  if (gx < 0 || gy < 0 || gx >= level.cols || gy >= level.rows) return false;
  const i = gy * level.cols + gx;
  const c = level.grid[i];
  if (c === T_BASE) {
    level.baseAlive = false;
    return false;
  }
  if (c === T_BRICK) {
    level.grid[i] = T_EMPTY;
    return true;
  }
  if (c === T_STEEL && power >= 2) {
    level.grid[i] = T_EMPTY;
    return true;
  }
  return false;
}

// Shovel powerup. on=true: the 5 shield bricks become steel. on=false: only the
// cells this shovel actually converted go back to brick (a brick the enemy had
// already blasted stays gone, and a cell the player re-blasted is not resurrected).
export function fortifyBase(level, on, ms) {
  if (!level || !level.grid) return;
  const cols = level.cols, rows = level.rows, grid = level.grid;
  const b = level.base;
  if (!level.fortified || level.fortified.length !== cols * rows) {
    level.fortified = new Uint8Array(cols * rows);
  }
  const fort = level.fortified;

  for (let i = 0; i < SHIELD.length; i++) {
    const gx = b.gx + SHIELD[i][0], gy = b.gy + SHIELD[i][1];
    if (gx < 0 || gy < 0 || gx >= cols || gy >= rows) continue;
    const at = gy * cols + gx;
    const c = grid[at];
    if (on) {
      if (c === T_BASE) continue;
      if (c === T_BRICK || c === T_EMPTY) { grid[at] = T_STEEL; fort[at] = 1; }
      else if (c === T_STEEL) fort[at] = 1; // ours or already hardened: revert to brick later
    } else if (fort[at]) {
      if (grid[at] === T_STEEL) grid[at] = T_BRICK;
      fort[at] = 0;
    }
  }
  if (on) level.fortifyMs = ms > 0 ? ms : SHOVEL_MS;
  else level.fortifyMs = 0;
}

// ---------------------------------------------------------------- rendering

const TILE2 = TILE * TILE;

// One cache entry per level: baked floor, animated water atlas, baked cover.
const caches = new WeakMap();

function makeCanvas(w, h) {
  if (typeof document === 'undefined') return null;
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.ceil(w));
  c.height = Math.max(1, Math.ceil(h));
  return c;
}

function ctxScale(ctx) {
  try {
    const t = ctx.getTransform ? ctx.getTransform() : null;
    const s = t && t.a ? t.a : 1;
    if (!Number.isFinite(s) || s <= 0) return 1;
    return Math.max(1, Math.min(2, Math.round(s * 4) / 4));
  } catch {
    return 1;
  }
}

function cacheFor(level, ctx) {
  const scale = ctxScale(ctx);
  let c = caches.get(level);
  if (c && c.scale === scale) return c;
  c = c || {};
  c.scale = scale;
  c.floor = null;
  c.water = null;
  c.cover = null;
  c.coverSig = -1;
  c.waterIdx = [];
  c.iceIdx = [];
  const { cols, rows, grid } = level;
  for (let gy = 0; gy < rows; gy++) {
    for (let gx = 0; gx < cols; gx++) {
      const code = grid[gy * cols + gx];
      if (code === T_WATER) c.waterIdx.push(gy * cols + gx);
      else if (code === T_ICE) c.iceIdx.push(gy * cols + gx);
    }
  }
  caches.set(level, c);
  return c;
}

const WAVE_FRAMES = 8;

// ---- floor (baked once) ----

function paintFloor(c, level) {
  const cols = level.cols, rows = level.rows, grid = level.grid;
  c.fillStyle = PALETTE.bg;
  c.fillRect(0, 0, VIEW_W, VIEW_H);

  for (let gy = 0; gy < rows; gy++) {
    for (let gx = 0; gx < cols; gx++) {
      const x = gx * TILE, y = gy * TILE;
      c.fillStyle = ((gx + gy) & 1) === 0 ? PALETTE.floor : PALETTE.floorAlt;
      c.fillRect(x, y, TILE, TILE);

      // grain: three hairline specks per tile, light and dark. Baked, so this
      // costs nothing per frame, unlike a per-frame noise pass.
      for (let i = 0; i < 3; i++) {
        const r1 = hash2(gx * 3 + i * 17, gy * 5 - i * 11);
        const r2 = hash2(gx * 11 - i * 7, gy * 3 + i * 23);
        const px = x + 2 + Math.floor(r1 * (TILE - 6));
        const py = y + 2 + Math.floor(r2 * (TILE - 6));
        c.fillStyle = r1 > 0.5 ? 'rgba(255,255,255,0.030)' : 'rgba(0,0,0,0.055)';
        c.fillRect(px, py, r1 > 0.72 ? 3 : 2, 1);
      }
      // occasional worn patch for texture variety
      if (hash2(gx + 91, gy + 37) > 0.93) {
        c.fillStyle = 'rgba(255,255,255,0.018)';
        c.fillRect(x + 5, y + 6, TILE - 10, TILE - 12);
      }
    }
  }

  // tile seams: the faint grid that gives the field scale without shouting
  c.fillStyle = 'rgba(255,255,255,0.020)';
  for (let gx = 1; gx < cols; gx++) c.fillRect(gx * TILE, 0, 1, VIEW_H);
  for (let gy = 1; gy < rows; gy++) c.fillRect(0, gy * TILE, VIEW_W, 1);
  c.fillStyle = 'rgba(0,0,0,0.10)';
  for (let gx = 0; gx < cols; gx++) c.fillRect(gx * TILE, 0, 1, VIEW_H);

  // ice slabs are static: bake them here, animate only the glint
  for (let i = 0; i < cols * rows; i++) {
    if (grid[i] !== T_ICE) continue;
    const x = (i % cols) * TILE, y = ((i / cols) | 0) * TILE;
    c.fillStyle = PALETTE.ice;
    c.fillRect(x, y, TILE, TILE);
    c.fillStyle = 'rgba(14,165,233,0.16)';
    for (let k = 0; k < 3; k++) {
      const off = (hashInt(i, k) % 13) + 2;
      c.fillRect(x + off, y + 4 + k * 10, TILE - off - 4, 2);
    }
    c.fillStyle = 'rgba(255,255,255,0.55)';
    c.fillRect(x, y, TILE, 1);
    c.fillRect(x, y, 1, TILE);
    c.fillStyle = 'rgba(2,6,23,0.18)';
    c.fillRect(x, y + TILE - 1, TILE, 1);
    c.fillRect(x + TILE - 1, y, 1, TILE);
  }

  // vignette: darkens the corners, keeps the eye on the middle of the field
  const g = c.createRadialGradient(VIEW_W / 2, VIEW_H / 2, VIEW_H * 0.34,
                                   VIEW_W / 2, VIEW_H / 2, VIEW_H * 0.78);
  g.addColorStop(0, 'rgba(0,0,0,0)');
  g.addColorStop(1, 'rgba(0,0,0,0.42)');
  c.fillStyle = g;
  c.fillRect(0, 0, VIEW_W, VIEW_H);
}

// ---- water atlas (8 pre-rendered frames, cycled) ----

// Tiles are blitted independently, so the wave pattern has to be *tile-periodic*
// in both axes (2 crests across, 4 bands down) or every water tile would show a
// seam. All tiles share one frame index, so a pond animates as one surface.
function paintWaterFrame(c, phase) {
  const t = (phase / WAVE_FRAMES) * Math.PI * 2;
  c.fillStyle = PALETTE.waterDeep;
  c.fillRect(0, 0, TILE, TILE);
  c.fillStyle = PALETTE.water;
  for (let k = 0; k < 4; k++) {
    const baseY = k * 8;
    const ph = k * (Math.PI / 2) + t;   // quarter cycle per band -> wraps at 4 bands
    for (let s = 0; s < TILE; s += 4) {
      const wave = Math.sin(ph + s * (Math.PI * 4) / TILE); // two full crests per tile
      const a = 0.20 + 0.30 * wave;
      if (a <= 0.03) continue;
      c.globalAlpha = Math.min(0.72, a);
      c.fillRect(s, baseY + (wave > 0 ? 1 : 0), 4, 2);
    }
  }
  c.globalAlpha = 1;
  // a lighter speckle crest for a bit of "sun on water"
  for (let k = 0; k < 3; k++) {
    const wave = Math.sin(t + k * 2.1);
    c.globalAlpha = 0.10 + 0.12 * Math.max(0, wave);
    c.fillStyle = '#e0f2fe';
    c.fillRect(6 + k * 9, 3 + ((k * 11 + phase * 3) & 27), 5, 1);
  }
  c.globalAlpha = 1;
}

// ---- cover (baked, rebuilt when terrain changes) ----

const BRICK_TONES = [PALETTE.brick, '#c2650f', '#a04a08'];
const STEEL_SHEEN = 'rgba(255,255,255,0.55)';

function paintBrick(c, x, y, gx, gy) {
  c.fillStyle = PALETTE.brickDark;
  c.fillRect(x, y, TILE, TILE);
  // running bond of half bricks; each gets its own tone so a wall reads as
  // individual bricks instead of one flat rectangle
  for (let row = 0; row < 2; row++) {
    const by = y + row * 16;
    const off = row ? 8 : 0;
    for (let i = -1; i <= 1; i++) {
      const bx = x + i * 16 + off;
      const x0 = Math.max(bx, x), x1 = Math.min(bx + 15, x + TILE);
      if (x1 <= x0) continue;
      c.fillStyle = BRICK_TONES[hashInt(gx * 2 + i, gy * 2 + row) % 3];
      c.fillRect(x0, by, x1 - x0, 15);
      c.fillStyle = 'rgba(255,255,255,0.16)';
      c.fillRect(x0, by, x1 - x0, 1);
      c.fillStyle = 'rgba(0,0,0,0.26)';
      c.fillRect(x0, by + 14, x1 - x0, 1);
    }
  }
  c.fillStyle = 'rgba(0,0,0,0.20)';
  c.fillRect(x, y + TILE - 2, TILE, 2);
}

function paintSteel(c, x, y) {
  c.fillStyle = PALETTE.steelDark;
  c.fillRect(x, y, TILE, TILE);
  c.fillStyle = PALETTE.steel;
  c.fillRect(x + 2, y + 2, TILE - 4, TILE - 4);
  c.globalAlpha = 0.6;
  c.fillStyle = STEEL_SHEEN;
  c.fillRect(x + 2, y + 2, TILE - 4, 2);
  c.fillRect(x + 2, y + 2, 2, TILE - 4);
  c.globalAlpha = 0.34;
  c.fillStyle = PALETTE.bg;
  c.fillRect(x + 2, y + TILE - 4, TILE - 4, 2);
  c.fillRect(x + TILE - 4, y + 2, 2, TILE - 4);
  c.globalAlpha = 1;
  c.fillStyle = PALETTE.steelDark;
  c.fillRect(x + 7, y + 7, 3, 3);
  c.fillRect(x + TILE - 10, y + 7, 3, 3);
  c.fillRect(x + 7, y + TILE - 10, 3, 3);
  c.fillRect(x + TILE - 10, y + TILE - 10, 3, 3);
  c.globalAlpha = 0.16;
  c.fillStyle = '#f8fafc';
  c.fillRect(x + 5, y + 13, TILE - 10, 6);
  c.globalAlpha = 1;
}

function paintEagle(c, x, y, alive) {
  const cx = x + TILE / 2, cy = y + TILE / 2 + 1;
  c.fillStyle = PALETTE.bg;
  c.fillRect(x, y, TILE, TILE);
  c.fillStyle = alive ? PALETTE.baseDark : '#31240f';
  c.fillRect(x + 1, y + 1, TILE - 2, TILE - 2);
  c.strokeStyle = alive ? PALETTE.base : PALETTE.steelDark;
  c.lineWidth = 2;
  c.strokeRect(x + 2, y + 2, TILE - 4, TILE - 4);

  const wing = alive ? PALETTE.base : PALETTE.steelDark;
  const body = alive ? '#fbbf24' : '#5b6472';
  c.fillStyle = wing;
  c.beginPath();
  c.moveTo(cx - 4, cy - 2);
  c.lineTo(cx - 12, cy - 7);
  c.lineTo(cx - 12, cy + 2);
  c.lineTo(cx - 3, cy + 7);
  c.closePath();
  c.fill();
  c.beginPath();
  c.moveTo(cx + 4, cy - 2);
  c.lineTo(cx + 12, cy - 7);
  c.lineTo(cx + 12, cy + 2);
  c.lineTo(cx + 3, cy + 7);
  c.closePath();
  c.fill();
  c.fillStyle = body;
  c.beginPath();
  c.moveTo(cx, cy - 8);
  c.lineTo(cx + 4, cy + 2);
  c.lineTo(cx, cy + 11);
  c.lineTo(cx - 4, cy + 2);
  c.closePath();
  c.fill();
  c.beginPath();
  c.arc(cx, cy - 9, 3.2, 0, Math.PI * 2);
  c.fill();
  c.fillStyle = PALETTE.bg;
  c.fillRect(cx - 2, cy - 10, 2, 2);

  if (!alive) {
    c.strokeStyle = PALETTE.bg;
    c.lineWidth = 2;
    c.beginPath();
    c.moveTo(cx - 11, cy - 8);
    c.lineTo(cx - 2, cy + 1);
    c.lineTo(cx + 5, cy - 7);
    c.lineTo(cx + 11, cy + 9);
    c.stroke();
  }
}

// Canopy: drawn last inside the cover layer, which main.js paints *after* the
// tanks, so a tank under a tree is genuinely hidden, not just tinted.
// Three canopy templates; a grove picks one per tile from its hash so it reads as
// foliage instead of a rubber stamp. Painted translucent: a tank under the trees
// stays a silhouette (hidden, not erased).
const CANOPY = [
  [[7, 9, 11], [22, 7, 10], [11, 22, 11], [25, 23, 9], [16, 16, 11], [3, 24, 7], [29, 13, 7]],
  [[9, 8, 10], [20, 11, 12], [8, 21, 10], [23, 24, 8], [15, 18, 10], [2, 12, 7], [28, 27, 7]],
  [[12, 7, 12], [24, 15, 9], [6, 17, 10], [17, 25, 10], [22, 5, 9], [30, 24, 6], [1, 20, 7]],
];

function paintTree(c, x, y, gx, gy) {
  const r = hash2(gx, gy);
  const tpl = CANOPY[(hashInt(gx + 7, gy + 3) >>> 2) % CANOPY.length];
  c.globalAlpha = 0.88;
  c.fillStyle = PALETTE.tree;
  c.beginPath();
  c.arc(x + TILE / 2, y + TILE / 2, TILE / 2 + 4.5, 0, Math.PI * 2);
  c.fill();
  for (let i = 0; i < tpl.length; i++) {
    const [bx, by, rad] = tpl[i];
    c.beginPath();
    c.arc(x + bx + (r - 0.5) * 2, y + by + (r - 0.5) * 2, rad, 0, Math.PI * 2);
    c.fill();
  }
  c.fillStyle = PALETTE.treeLight;
  c.globalAlpha = 0.40;
  c.beginPath();
  c.arc(x + 9 + r * 6, y + 9 + r * 4, 6, 0, Math.PI * 2);
  c.arc(x + 22 - r * 4, y + 21 - r * 4, 4.5, 0, Math.PI * 2);
  c.fill();
  c.globalAlpha = 0.18;
  c.fillStyle = '#0b3b20';
  c.beginPath();
  c.arc(x + 20 + r * 3, y + 27, 8, 0, Math.PI * 2);
  c.fill();
  c.globalAlpha = 1;
}

// Cheap depth cue: light the top and left edge of a solid tile when the tile
// next to it is open ground, and drop a shadow on the opposite edge.
function paintTileEdges(c, level, gx, gy) {
  const cols = level.cols, rows = level.rows, grid = level.grid;
  const x = gx * TILE, y = gy * TILE;
  const open = (ax, ay) => ax < 0 || ay < 0 || ax >= cols || ay >= rows ? false : !isSolidCode(grid[ay * cols + ax]);
  if (open(gx, gy - 1)) {
    c.fillStyle = 'rgba(255,255,255,0.13)';
    c.fillRect(x, y, TILE, 1);
  }
  if (open(gx - 1, gy)) {
    c.fillStyle = 'rgba(255,255,255,0.10)';
    c.fillRect(x, y, 1, TILE);
  }
  if (open(gx + 1, gy)) {
    c.fillStyle = 'rgba(0,0,0,0.22)';
    c.fillRect(x + TILE - 1, y, 1, TILE);
  }
  if (open(gx, gy + 1)) {
    c.fillStyle = 'rgba(0,0,0,0.26)';
    c.fillRect(x, y + TILE - 1, TILE, 1);
  }
}

function paintCover(c, level) {
  const cols = level.cols, rows = level.rows, grid = level.grid;
  const trees = [];
  for (let gy = 0; gy < rows; gy++) {
    for (let gx = 0; gx < cols; gx++) {
      const code = grid[gy * cols + gx];
      if (code === T_EMPTY || code === T_ICE || code === T_WATER || code === T_BASE) continue;
      const x = gx * TILE, y = gy * TILE;
      if (code === T_BRICK) {
        paintBrick(c, x, y, gx, gy);
        paintTileEdges(c, level, gx, gy);
      } else if (code === T_STEEL) {
        paintSteel(c, x, y);
        paintTileEdges(c, level, gx, gy);
      } else if (code === T_TREE) {
        trees.push(gx, gy);
      }
    }
  }

  const b = level.base;
  paintEagle(c, b.gx * TILE, b.gy * TILE, level.baseAlive);

  for (let i = 0; i < trees.length; i += 2) {
    paintTree(c, trees[i] * TILE, trees[i + 1] * TILE, trees[i], trees[i + 1]);
  }
}

// Signature of the destructible terrain; guards the baked cover cache. 676 tile
// reads per frame is cheaper than redrawing ~100 bricks.
function gridSig(level) {
  const g = level.grid;
  let s = (level.baseAlive ? 0x9e3779b1 : 0x85ebca6b) >>> 0;
  for (let i = 0; i < g.length; i++) {
    s ^= g[i];
    s = Math.imul(s, 16777619) >>> 0;
  }
  return s;
}

// ---------------------------------------------------------------- public draw

export function drawGround(ctx, level, time) {
  if (!level || !level.grid) return;
  const cache = cacheFor(level, ctx);
  const scale = cache.scale;

  if (!cache.floor) {
    const cv = makeCanvas(VIEW_W * scale, VIEW_H * scale);
    if (cv) {
      const c = cv.getContext('2d');
      c.setTransform(scale, 0, 0, scale, 0, 0);
      paintFloor(c, level);
      cache.floor = cv;
    }
  }
  if (!cache.water) {
    const cv = makeCanvas(WAVE_FRAMES * TILE * scale, TILE * scale);
    if (cv) {
      const c = cv.getContext('2d');
      for (let f = 0; f < WAVE_FRAMES; f++) {
        c.save();
        c.setTransform(scale, 0, 0, scale, f * TILE * scale, 0);
        paintWaterFrame(c, f);
        c.restore();
      }
      cache.water = cv;
    }
  }

  if (cache.floor) {
    ctx.drawImage(cache.floor, 0, 0, VIEW_W, VIEW_H);
  } else {
    // headless / no-DOM fallback
    ctx.fillStyle = PALETTE.bg;
    ctx.fillRect(0, 0, VIEW_W, VIEW_H);
    for (let gy = 0; gy < level.rows; gy++) {
      for (let gx = 0; gx < level.cols; gx++) {
        const alt = ((gx + gy) & 1) === 0;
        ctx.fillStyle = alt ? PALETTE.floor : PALETTE.floorAlt;
        ctx.fillRect(gx * TILE, gy * TILE, TILE, TILE);
      }
    }
  }

  const cols = level.cols;
  const t = time || 0;

  // Water: one blit per tile from the pre-rendered strip, phase-shifted per tile
  // so ponds shimmer instead of pulsing in lockstep.
  const water = cache.water;
  const frame = ((t * 0.006) | 0) & 7;
  const srcW = TILE * scale;
  for (let i = 0; i < cache.waterIdx.length; i++) {
    const idx = cache.waterIdx[i];
    const gx = idx % cols, gy = (idx / cols) | 0;
    if (water) {
      const f = (frame + ((gx * 3 + gy * 5) & 7)) & 7;
      ctx.drawImage(water, f * srcW, 0, srcW, srcW, gx * TILE, gy * TILE, TILE, TILE);
    } else {
      ctx.fillStyle = PALETTE.waterDeep;
      ctx.fillRect(gx * TILE, gy * TILE, TILE, TILE);
    }
  }

  // Ice: static slab is baked, only the glint slides. Cheap (a handful of tiles).
  for (let i = 0; i < cache.iceIdx.length; i++) {
    const idx = cache.iceIdx[i];
    const gx = idx % cols, gy = (idx / cols) | 0;
    const glide = 0.5 + 0.5 * Math.sin(t * 0.0009 + gx * 1.3 + gy * 0.7);
    ctx.globalAlpha = 0.08 + 0.14 * glide;
    ctx.fillStyle = PALETTE.hudText;
    ctx.fillRect(gx * TILE + 4 + glide * 20, gy * TILE + 4, 3, TILE - 8);
    ctx.globalAlpha = 1;
  }
}

export function drawCover(ctx, level) {
  if (!level || !level.grid) return;
  const cache = cacheFor(level, ctx);
  const scale = cache.scale;
  const sig = gridSig(level);

  if (cache.cover && cache.coverSig === sig) {
    ctx.drawImage(cache.cover, 0, 0, VIEW_W, VIEW_H);
    return;
  }

  const wantW = Math.ceil(VIEW_W * scale), wantH = Math.ceil(VIEW_H * scale);
  let cv = cache.cover;
  if (!cv || cv.width !== wantW || cv.height !== wantH) cv = makeCanvas(wantW, wantH);
  if (!cv) {
    // headless fallback: paint straight onto the target
    paintCover(ctx, level);
    return;
  }
  const c = cv.getContext('2d');
  c.setTransform(1, 0, 0, 1, 0, 0);
  c.clearRect(0, 0, cv.width, cv.height);
  c.setTransform(scale, 0, 0, scale, 0, 0);
  paintCover(c, level);
  cache.cover = cv;
  cache.coverSig = sig;
  ctx.drawImage(cv, 0, 0, VIEW_W, VIEW_H);
}
