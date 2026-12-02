// HUD sidebar + full-canvas overlays. Owned by @hud.
// Reads the game object, never writes it. Public API: mountHud / updateHud / drawOverlay.
import { PALETTE, VIEW_W, VIEW_H, RULES } from './config.js';

const FONT = 'system-ui, -apple-system, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif';
const STYLE_ID = 'hud-style';

const MAX_LIFE_ICONS = 6;
const TOTAL_ENEMIES = Math.max(1, Math.round(RULES.enemiesPerStage || 16));
const ENEMY_COLS = 8;
const TOTAL_STAGES = Math.max(1, Math.round(RULES.stages || 3));
const STAGE_CLEAR_MS = 2000; // mirrors main.js STAGE_CLEAR_AUTO_MS (cosmetic countdown only)

// Overlay panels live in the top band of the canvas (their bottom edge is always
// above VIEW_H * 0.6 ≈ 499px), so the player tank / eagle base / live action in the
// lower part of the field is never covered.

let refs = null;       // { root, score, hiScore, ... , units[], dots[] }
let cache = {};        // last written values, so per-frame updates stay cheap
let overlayKey = '';   // last mode key, so a mode change stamps its entry time
let modeStamp = 0;     // ms when the current mode was entered
let stageBase = 0;     // score at the start of the current stage
let lastStage = 0;
let lastScore = 0;
let runStartHi = 0;    // hi-score when this run began → honest "new record" test
let recordNow = false; // this run has beaten the previous best (live)
let endRecord = false; // record state frozen for the end screen being drawn

const styledDocs = new Set();

// ------------------------------------------------------------------ styles ---

const CSS = `
#hud .hud-brand{display:flex;align-items:baseline;justify-content:space-between;gap:10px}
#hud .hud-brand b{font-size:15px;font-weight:700;letter-spacing:.16em;color:${PALETTE.hudText}}
#hud .hud-brand span{font-size:10px;letter-spacing:.24em;color:${PALETTE.hudDim}}

#hud .hud-top{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:-2px}
#hud .hud-state{padding:2px 9px;border-radius:99px;font-size:11px;letter-spacing:.12em;
  color:${PALETTE.accent};border:1px solid rgba(34,211,238,.35);background:rgba(34,211,238,.07)}
#hud .hud-state.is-off{color:${PALETTE.hudDim};border-color:rgba(124,136,153,.3);background:rgba(124,136,153,.07)}
#hud .hud-state.is-bad{color:${PALETTE.danger};border-color:rgba(244,63,94,.4);background:rgba(244,63,94,.08)}
#hud .hud-state.is-good{color:${PALETTE.base};border-color:rgba(245,158,11,.4);background:rgba(245,158,11,.08)}

/* one-shot record badge: pops in once, then stays lit. Never blinks. */
#hud .hud-record{display:none;padding:2px 9px;border-radius:99px;font-size:11px;font-weight:700;
  letter-spacing:.1em;color:${PALETTE.base};border:1px solid rgba(245,158,11,.45);
  background:rgba(245,158,11,.12);box-shadow:0 0 14px -4px rgba(245,158,11,.7)}
#hud .hud-record.is-on{display:inline-block;animation:hudRecordPop 620ms cubic-bezier(.2,.9,.25,1) 1 both}
@keyframes hudRecordPop{
  from{transform:scale(.8);opacity:0}
  60%{transform:scale(1.06);opacity:1}
  to{transform:scale(1);opacity:1}
}

#hud .hud-block{display:flex;flex-direction:column;gap:8px;min-width:0}
#hud .hud-k{font-size:11px;letter-spacing:.1em;color:${PALETTE.hudDim};white-space:nowrap}
#hud .hud-v{font-size:14px;color:${PALETTE.hudText};font-variant-numeric:tabular-nums;letter-spacing:.02em}

/* score block: the loudest thing in the panel */
#hud .hud-score{gap:6px;padding:12px 13px;border-radius:14px;border:1px solid rgba(34,211,238,.18);
  background:linear-gradient(180deg,rgba(34,211,238,.08),rgba(34,211,238,.02))}
#hud .hud-score-main{display:flex;align-items:flex-end;justify-content:space-between;gap:10px}
#hud .hud-num{font-size:31px;font-weight:700;line-height:1.12;color:${PALETTE.accent};
  font-variant-numeric:tabular-nums;letter-spacing:.02em;text-shadow:0 0 18px rgba(34,211,238,.35)}
#hud .hud-score-hi{display:flex;align-items:baseline;justify-content:space-between;gap:10px;
  padding-top:6px;border-top:1px solid rgba(148,163,184,.14)}
#hud .hud-hi-val{font-size:13px;color:${PALETTE.hudDim};font-variant-numeric:tabular-nums}
#hud .hud-score-hi.is-record .hud-hi-val{color:${PALETTE.base}}

/* three small cells: lives / stage / firepower */
#hud .hud-meta{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px}
#hud .hud-cell{display:flex;flex-direction:column;gap:6px;min-width:0;padding:8px 9px;border-radius:12px;
  border:1px solid ${'#202b3a'};background:rgba(10,15,23,.55)}
#hud .hud-cell .hud-v{font-size:13px}
#hud .hud-lives{display:flex;flex-wrap:wrap;gap:3px;min-height:13px}
#hud .hud-tank{position:relative;width:12px;height:12px;border-radius:2px;background:${PALETTE.accent};
  box-shadow:inset 0 0 0 2px rgba(11,15,23,.85)}
#hud .hud-tank::before{content:"";position:absolute;left:50%;top:-3px;width:3px;height:4px;
  transform:translateX(-50%);background:inherit}
#hud .hud-tank.off{background:#2b3646;box-shadow:inset 0 0 0 2px rgba(11,15,23,.85)}
#hud .hud-dots{display:flex;gap:3px}
#hud .hud-dots i{flex:1 1 0;height:4px;border-radius:99px;background:#243040}
#hud .hud-dots i.on{background:${PALETTE.accent};box-shadow:0 0 8px rgba(34,211,238,.5)}
#hud .hud-pips{display:flex;gap:3px}
#hud .hud-pips i{flex:1 1 0;height:4px;border-radius:99px;background:#243040}
#hud .hud-pips i.on{background:${PALETTE.base};box-shadow:0 0 8px rgba(245,158,11,.5)}

/* enemies: an icon grid, not a bare number */
#hud .hud-enemies-head{display:flex;align-items:baseline;justify-content:space-between;gap:10px}
#hud .hud-enemies-head .hud-v{font-size:18px;font-weight:600;color:${PALETTE.hudText}}
#hud .hud-grid{display:grid;grid-template-columns:repeat(${ENEMY_COLS},minmax(0,1fr));gap:4px}
#hud .hud-unit{height:11px;border-radius:3px;background:#243040;
  box-shadow:inset 0 0 0 1px rgba(255,255,255,.045);transition:background 120ms linear}
#hud .hud-unit.on{background:${PALETTE.enemy};box-shadow:inset 0 0 0 1px rgba(255,255,255,.16),0 0 8px -2px rgba(244,63,94,.9)}
#hud .hud-unit.done{background:#1b2431}

#hud .hud-keys{display:grid;grid-template-columns:auto 1fr;gap:6px 10px;align-items:center}
#hud .hud-keys kbd{display:inline-block;min-width:22px;padding:1px 6px;border-radius:5px;text-align:center;
  font-family:inherit;font-size:11px;letter-spacing:.04em;color:${PALETTE.hudText};
  background:#1b2431;border:1px solid #2a3748;border-bottom-width:2px}
#hud .hud-keys em{font-style:normal;font-size:12px;color:#a4b0c2;letter-spacing:.03em}
#hud .hud-note{font-size:11px;line-height:1.6;color:${PALETTE.hudDim};letter-spacing:.03em}
#hud .hud-note b{color:#b8c4d6;font-weight:600}
#hud .hud-touch-only{display:none}
@media (hover:none), (max-width:900px){
  #hud .hud-touch-only{display:inline}
  #hud .hud-keys{display:none}
}
`;

function injectStyle(doc) {
  if (!doc || !doc.createElement) return;
  if (styledDocs.has(doc)) return;
  if (doc.getElementById && doc.getElementById(STYLE_ID)) { styledDocs.add(doc); return; }
  const tag = doc.createElement('style');
  tag.id = STYLE_ID;
  tag.textContent = CSS;
  const host = doc.head || doc.documentElement || null;
  if (host && host.appendChild) host.appendChild(tag);
  styledDocs.add(doc);
}

function el(doc, tag, cls, text) {
  const n = doc.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
}

function id(n, v) { n.id = v; return n; }

// Cache element handles so updateHud never queries the document again.
function collect(root) {
  const q = (sel) => (root.querySelector ? root.querySelector(sel) : null);
  const list = (sel) => {
    const host = q(sel);
    const out = [];
    if (host && host.children) {
      for (let i = 0; i < host.children.length; i++) out.push(host.children[i]);
    }
    return out;
  };
  return {
    root,
    score: q('#hud-score'),
    hiScore: q('#hud-hiscore'),
    hiRow: q('#hud-hi-row'),
    livesNum: q('#hud-lives-num'),
    lives: list('#hud-lives'),
    stage: q('#hud-stage'),
    dots: list('#hud-stage-dots'),
    power: q('#hud-power'),
    pips: list('#hud-power-pips'),
    enemies: q('#hud-enemies'),
    units: list('#hud-enemy-grid'),
    grid: q('#hud-enemy-grid'),
    state: q('#hud-state'),
    record: q('#hud-record'),
  };
}

export function mountHud(rootEl) {
  if (!rootEl || typeof rootEl.appendChild !== 'function') return null;
  const doc = rootEl.ownerDocument || (typeof document !== 'undefined' ? document : null);
  if (!doc || !doc.createElement) return null;

  injectStyle(doc);

  // Idempotent: a second call only re-collects handles.
  if (rootEl.querySelector && rootEl.querySelector('#hud-score')) {
    refs = collect(rootEl);
    cache = {};
    return refs;
  }

  while (rootEl.firstChild) rootEl.removeChild(rootEl.firstChild);

  // brand
  const brand = el(doc, 'div', 'hud-brand');
  brand.appendChild(el(doc, 'b', null, '坦克大战'));
  brand.appendChild(el(doc, 'span', null, 'TANK BATTLE'));
  rootEl.appendChild(brand);

  // state pill + record badge
  const top = el(doc, 'div', 'hud-top');
  top.appendChild(id(el(doc, 'span', 'hud-state', '待开始'), 'hud-state'));
  top.appendChild(id(el(doc, 'span', 'hud-record', '新纪录'), 'hud-record'));
  rootEl.appendChild(top);

  // score / hi-score — the loudest block
  const scoreCard = el(doc, 'section', 'hud-block hud-score');
  const sMain = el(doc, 'div', 'hud-score-main');
  sMain.appendChild(el(doc, 'span', 'hud-k', '分数'));
  sMain.appendChild(id(el(doc, 'strong', 'hud-num', '0'), 'hud-score'));
  scoreCard.appendChild(sMain);
  const sHi = id(el(doc, 'div', 'hud-score-hi'), 'hud-hi-row');
  sHi.appendChild(el(doc, 'span', 'hud-k', '最高分'));
  sHi.appendChild(id(el(doc, 'span', 'hud-hi-val', '0'), 'hud-hiscore'));
  scoreCard.appendChild(sHi);
  rootEl.appendChild(scoreCard);

  // lives / stage / firepower
  const meta = el(doc, 'div', 'hud-meta');

  const lifeCell = el(doc, 'div', 'hud-cell');
  const lifeHead = el(doc, 'div', 'hud-score-main');
  lifeHead.appendChild(el(doc, 'span', 'hud-k', '生命'));
  lifeHead.appendChild(id(el(doc, 'span', 'hud-v', '3'), 'hud-lives-num'));
  lifeCell.appendChild(lifeHead);
  const icons = id(el(doc, 'div', 'hud-lives'), 'hud-lives');
  for (let i = 0; i < MAX_LIFE_ICONS; i++) icons.appendChild(el(doc, 'i', 'hud-tank off'));
  lifeCell.appendChild(icons);
  meta.appendChild(lifeCell);

  const stageCell = el(doc, 'div', 'hud-cell');
  const stageHead = el(doc, 'div', 'hud-score-main');
  stageHead.appendChild(el(doc, 'span', 'hud-k', '关卡'));
  stageHead.appendChild(id(el(doc, 'span', 'hud-v', `1/${TOTAL_STAGES}`), 'hud-stage'));
  stageCell.appendChild(stageHead);
  const dots = id(el(doc, 'div', 'hud-dots'), 'hud-stage-dots');
  for (let i = 0; i < TOTAL_STAGES; i++) dots.appendChild(el(doc, 'i', i === 0 ? 'on' : null));
  stageCell.appendChild(dots);
  meta.appendChild(stageCell);

  const powerCell = el(doc, 'div', 'hud-cell');
  const powerHead = el(doc, 'div', 'hud-score-main');
  powerHead.appendChild(el(doc, 'span', 'hud-k', '火力'));
  powerHead.appendChild(id(el(doc, 'span', 'hud-v', '1'), 'hud-power'));
  powerCell.appendChild(powerHead);
  const pips = id(el(doc, 'div', 'hud-pips'), 'hud-power-pips');
  for (let i = 0; i < 3; i++) pips.appendChild(el(doc, 'i', i === 0 ? 'on' : null));
  powerCell.appendChild(pips);
  meta.appendChild(powerCell);

  rootEl.appendChild(meta);

  // enemies left: icon grid
  const enemyBlock = el(doc, 'section', 'hud-block hud-enemies');
  const eHead = el(doc, 'div', 'hud-enemies-head');
  eHead.appendChild(el(doc, 'span', 'hud-k', '剩余敌军'));
  eHead.appendChild(id(el(doc, 'span', 'hud-v', String(TOTAL_ENEMIES)), 'hud-enemies'));
  enemyBlock.appendChild(eHead);
  const grid = id(el(doc, 'div', 'hud-grid'), 'hud-enemy-grid');
  grid.setAttribute('role', 'progressbar');
  grid.setAttribute('aria-label', '剩余敌军');
  grid.setAttribute('aria-valuemin', '0');
  grid.setAttribute('aria-valuemax', String(TOTAL_ENEMIES));
  grid.setAttribute('aria-valuenow', String(TOTAL_ENEMIES));
  for (let i = 0; i < TOTAL_ENEMIES; i++) grid.appendChild(el(doc, 'i', 'hud-unit on'));
  enemyBlock.appendChild(grid);
  rootEl.appendChild(enemyBlock);

  // keyboard legend (desktop) — touch screens get the on-screen pad instead
  const keys = el(doc, 'div', 'hud-keys');
  const rows = [
    ['方向键', '移动坦克'],
    ['空格', '开火'],
    ['P / Esc', '暂停 / 继续'],
    ['M', '静音'],
    ['R', '重新开始'],
  ];
  for (const [k, v] of rows) {
    keys.appendChild(el(doc, 'kbd', null, k));
    keys.appendChild(el(doc, 'em', null, v));
  }
  rootEl.appendChild(keys);

  // Built as DOM nodes rather than innerHTML so the markup is always balanced.
  const note = el(doc, 'p', 'hud-note');
  note.appendChild(doc.createTextNode('任务：守住底部鹰徽，消灭全部敌军坦克。'));
  const touchNote = el(doc, 'span', 'hud-touch-only');
  touchNote.appendChild(doc.createTextNode(' 触屏用下方十字键移动，'));
  touchNote.appendChild(el(doc, 'b', null, '开火'));
  touchNote.appendChild(doc.createTextNode('按钮射击。'));
  note.appendChild(touchNote);
  rootEl.appendChild(note);

  refs = collect(rootEl);
  cache = {};
  return refs;
}

// ------------------------------------------------------------------ update ---

const num = (v, d) => (typeof v === 'number' && isFinite(v) ? Math.max(0, Math.round(v)) : d);

const MODE_TEXT = {
  title: '待开始', playing: '进行中', paused: '已暂停',
  stageclear: '关卡完成', gameover: '游戏结束', victory: '全部通关',
};

function setText(node, v) {
  if (!node) return;
  const s = String(v);
  if (node.textContent !== s) node.textContent = s;
}

function enemiesLeft(game, mode) {
  const live = Array.isArray(game.enemies) ? game.enemies.length : 0;
  if (mode === 'title') return TOTAL_ENEMIES;
  const left = num(game.queued, 0) + live;
  return Math.min(TOTAL_ENEMIES, Math.max(0, left));
}

// Shared mode/score bookkeeping. Called from both drawOverlay and updateHud;
// idempotent within a frame (second call sees the same mode + score).
function trackRun(game, mode, score) {
  const hi = num(game.hiScore, 0);
  if (score < lastScore) { runStartHi = hi; recordNow = false; } // fresh run (R / new game)
  lastScore = score;

  if (mode !== overlayKey) {
    const prev = overlayKey;
    overlayKey = mode;
    modeStamp = nowMs();
    if (mode === 'playing' && prev !== 'playing') { runStartHi = hi; recordNow = false; }
    if (mode === 'gameover' || mode === 'victory') endRecord = recordNow || score > runStartHi;
  }
  if (score > runStartHi) recordNow = true;
}

export function updateHud(game) {
  if (!game) return;
  if (!refs) {
    if (typeof document === 'undefined' || !document.getElementById) return;
    const root = document.getElementById('hud');
    if (!root) return;
    refs = collect(root);
  }
  const r = refs;

  const score = num(game.score, 0);
  const mode = typeof game.mode === 'string' ? game.mode : 'title';
  trackRun(game, mode, score);

  if (score !== cache.score) { setText(r.score, score); cache.score = score; }

  const hi = num(game.hiScore, 0);
  if (hi !== cache.hiScore) { setText(r.hiScore, hi); cache.hiScore = hi; }

  const lives = num(game.lives, 0);
  if (lives !== cache.lives) {
    setText(r.livesNum, lives);
    const shown = Math.min(lives, MAX_LIFE_ICONS);
    for (let i = 0; i < r.lives.length; i++) {
      const node = r.lives[i];
      if (!node) continue;
      const cls = i < shown ? 'hud-tank' : 'hud-tank off';
      if (node.className !== cls) node.className = cls;
    }
    cache.lives = lives;
  }

  const stage = Math.min(TOTAL_STAGES, num(game.stage, 1));
  if (stage !== cache.stage) {
    setText(r.stage, `${stage}/${TOTAL_STAGES}`);
    for (let i = 0; i < r.dots.length; i++) {
      const on = i < stage ? 'on' : null;
      if (r.dots[i].className !== (on || '')) r.dots[i].className = on || '';
    }
    cache.stage = stage;
  }

  const power = Math.min(3, Math.max(1, num(game.playerLevel, 1)));
  if (power !== cache.power) {
    setText(r.power, String(power));
    for (let i = 0; i < r.pips.length; i++) {
      const on = i < power ? 'on' : '';
      if (r.pips[i].className !== on) r.pips[i].className = on;
    }
    cache.power = power;
  }

  const left = enemiesLeft(game, mode);
  if (left !== cache.left) {
    setText(r.enemies, left);
    for (let i = 0; i < r.units.length; i++) {
      const node = r.units[i];
      if (!node) continue;
      const cls = i < left ? 'hud-unit on' : 'hud-unit done';
      if (node.className !== cls) node.className = cls;
    }
    if (r.grid && r.grid.setAttribute) r.grid.setAttribute('aria-valuenow', String(left));
    cache.left = left;
  }

  if (mode !== cache.mode) {
    setText(r.state, MODE_TEXT[mode] || mode);
    if (r.state && r.state.classList) {
      r.state.classList.toggle('is-off', mode === 'title' || mode === 'paused');
      r.state.classList.toggle('is-bad', mode === 'gameover');
      r.state.classList.toggle('is-good', mode === 'victory');
    }
    cache.mode = mode;
  }

  // Record: one-shot pop-in on the badge, then a steady amber hi-score. No blinking.
  const showRecord = recordNow || (endRecord && (mode === 'gameover' || mode === 'victory'));
  if (showRecord !== cache.record) {
    if (r.record && r.record.classList) r.record.classList.toggle('is-on', showRecord);
    if (r.hiRow && r.hiRow.classList) r.hiRow.classList.toggle('is-record', showRecord);
    cache.record = showRecord;
  }
}

// ---------------------------------------------------------------- overlays ---

function nowMs() {
  return (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
}

let reducedMql = null;
function reduced() {
  if (reducedMql === null) {
    try {
      reducedMql = (typeof window !== 'undefined' && window.matchMedia)
        ? window.matchMedia('(prefers-reduced-motion: reduce)') : false;
    } catch { reducedMql = false; }
  }
  return !!(reducedMql && reducedMql.matches);
}

let coarseMql = null;
function isTouchLike() {
  try {
    if (typeof window === 'undefined') return false;
    if (coarseMql === null) {
      coarseMql = window.matchMedia ? window.matchMedia('(hover: none)') : false;
    }
    if (coarseMql && coarseMql.matches) return true;
    return window.innerWidth <= 900;
  } catch { return false; }
}

// '#22d3ee' + alpha → 'rgba(34,211,238,a)'
function tint(hex, a) {
  if (typeof hex !== 'string' || hex[0] !== '#') return hex;
  let h = hex.slice(1);
  if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
  const n = Number.parseInt(h, 16);
  if (!isFinite(n)) return hex;
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
}

function roundRect(ctx, x, y, w, h, r) {
  const rad = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.lineTo(x + w - rad, y);
  ctx.arcTo(x + w, y, x + w, y + rad, rad);
  ctx.lineTo(x + w, y + h - rad);
  ctx.arcTo(x + w, y + h, x + w - rad, y + h, rad);
  ctx.lineTo(x + rad, y + h);
  ctx.arcTo(x, y + h, x, y + h - rad, rad);
  ctx.lineTo(x, y + rad);
  ctx.arcTo(x, y, x + rad, y, rad);
  ctx.closePath();
}

function text(ctx, str, x, y, opt) {
  const o = opt || {};
  const size = o.size || 20;
  ctx.font = `${o.weight || 400} ${size}px ${FONT}`;
  ctx.fillStyle = o.color || PALETTE.hudText;
  ctx.textAlign = o.align || 'center';
  ctx.textBaseline = 'alphabetic';
  const sp = o.spacing != null ? o.spacing : 0;
  const hasSp = 'letterSpacing' in ctx;
  if (hasSp) ctx.letterSpacing = `${sp}px`;
  ctx.fillText(str, x, y);
  if (hasSp) ctx.letterSpacing = '0px';
}

function dimScreen(ctx, alpha) {
  ctx.fillStyle = `rgba(4,7,11,${alpha != null ? alpha : 0.66})`;
  ctx.fillRect(0, 0, VIEW_W, VIEW_H);
}

// 2px accent rule under a heading.
function rule(ctx, cx, y, w, color) {
  ctx.fillStyle = color || PALETTE.accent;
  ctx.fillRect(Math.round(cx - w / 2), Math.round(y), Math.round(w), 2);
}

function hairline(ctx, x1, x2, y) {
  ctx.fillStyle = 'rgba(148,163,184,0.14)';
  ctx.fillRect(Math.round(x1), Math.round(y), Math.round(x2 - x1), 1);
}

// Top-anchored panel. Every overlay uses one so the live field stays visible.
function panel(ctx, w, h, top, accent) {
  const x = Math.round((VIEW_W - w) / 2);
  const y = Math.round(top);
  const acc = accent || PALETTE.accent;

  ctx.save();
  ctx.shadowColor = 'rgba(0,0,0,0.6)';
  ctx.shadowBlur = 46;
  ctx.shadowOffsetY = 16;
  roundRect(ctx, x, y, w, h, 18);
  ctx.fillStyle = 'rgba(7,11,18,0.93)';
  ctx.fill();
  ctx.restore();

  roundRect(ctx, x, y, w, h, 18);
  ctx.lineWidth = 1;
  ctx.strokeStyle = tint(acc, 0.26);
  ctx.stroke();

  // accent tab on the top edge: identity per screen without extra chrome
  ctx.fillStyle = acc;
  ctx.fillRect(x + 30, y - 1, 54, 2);

  return { x, y, w, h, cx: x + w / 2, cy: y + h / 2, bottom: y + h };
}

// eyebrow: small tracked caption at the top of a panel
function eyebrow(ctx, str, cx, y, color, size) {
  text(ctx, str, cx, y, { size: size || 12, color: color || PALETTE.hudDim, spacing: 5 });
}

// label left / value right, with a hairline underneath. Returns the next baseline.
function statRow(ctx, x1, x2, y, label, value, opt) {
  const o = opt || {};
  text(ctx, label, x1, y, { size: o.labelSize || 13, color: PALETTE.hudDim, align: 'left', spacing: 1 });
  text(ctx, String(value), x2, y, {
    size: o.valueSize || 16, weight: 600, align: 'right',
    color: o.valueColor || PALETTE.hudText, spacing: 1,
  });
  hairline(ctx, x1, x2, y + 10);
  return y + (o.gap || 34);
}

// label above value, three-up stat column (title screen chips)
function statColumn(ctx, x, y, label, value, opt) {
  const o = opt || {};
  text(ctx, label, x, y, { size: 11, color: PALETTE.hudDim, spacing: 3 });
  text(ctx, String(value), x, y + 26, {
    size: o.size || 19, weight: 600, color: o.color || PALETTE.hudText, spacing: 1,
  });
}

// One-shot "new record" stamp. Pops in over ~620ms, then holds. Never blinks.
function recordBadge(ctx, cx, y, scale) {
  const elapsed = nowMs() - modeStamp;
  const k = reduced() ? 1 : Math.min(1, Math.max(0, elapsed / 620));
  const e = 1 - Math.pow(1 - k, 3);
  const s = (reduced() ? 1 : 0.86 + 0.14 * e) * (scale || 1);

  const label = '新纪录';
  ctx.font = `700 ${Math.round(14 * (scale || 1))}px ${FONT}`;
  const tw = ctx.measureText(label).width;
  const w = tw + 36 * (scale || 1), h = 27 * (scale || 1);

  ctx.save();
  ctx.globalAlpha = reduced() ? 1 : 0.1 + 0.9 * e;
  ctx.translate(cx, y);
  ctx.scale(s, s);
  roundRect(ctx, -w / 2, -h / 2, w, h, 99);
  ctx.fillStyle = tint(PALETTE.base, 0.16);
  ctx.fill();
  ctx.lineWidth = 1;
  ctx.strokeStyle = tint(PALETTE.base, 0.6);
  ctx.stroke();
  text(ctx, label, 0, 5 * (scale || 1), {
    size: Math.round(14 * (scale || 1)), weight: 700, color: PALETTE.base, spacing: 2,
  });
  ctx.restore();
}

// Chunky pixel tank glyph (barrel + hull + tracks).
function tankGlyph(ctx, cx, cy, s, color, dir) {
  const w = s, h = s;
  const x = cx - w / 2, y = cy - h / 2;
  ctx.fillStyle = color;
  ctx.fillRect(x, y, w * 0.2, h);
  ctx.fillRect(x + w * 0.8, y, w * 0.2, h);
  ctx.fillRect(x + w * 0.22, y + h * 0.18, w * 0.56, h * 0.64);
  if (dir === 'down') ctx.fillRect(cx - w * 0.07, y + h * 0.78, w * 0.14, h * 0.34);
  else if (dir === 'left') ctx.fillRect(x - w * 0.2, cy - h * 0.07, w * 0.36, h * 0.14);
  else if (dir === 'right') ctx.fillRect(x + w * 0.84, cy - h * 0.07, w * 0.36, h * 0.14);
  else ctx.fillRect(cx - w * 0.07, y - h * 0.12, w * 0.14, h * 0.34);
}

/* ---- 1. title: the poster. Biggest type, three stat chips, one CTA. ---- */
function titleOverlay(ctx, game) {
  dimScreen(ctx, 0.76); // level behind is decoration only, so sink it
  const p = panel(ctx, 700, 420, 72, PALETTE.accent);
  const cx = p.cx;

  eyebrow(ctx, '经典街机 · 单人对战', cx, p.y + 36);

  tankGlyph(ctx, cx - 250, p.y + 120, 34, tint(PALETTE.player, 0.92), 'up');
  tankGlyph(ctx, cx + 250, p.y + 120, 34, tint(PALETTE.enemy, 0.92), 'down');

  ctx.save();
  ctx.shadowColor = tint(PALETTE.accent, 0.3);
  ctx.shadowBlur = 28;
  text(ctx, '坦克大战', cx, p.y + 148, { size: 74, weight: 700, color: PALETTE.hudText, spacing: 10 });
  ctx.restore();

  rule(ctx, cx, p.y + 174, 240);
  text(ctx, '守住底部鹰徽 · 消灭全部敌军', cx, p.y + 212, { size: 16, color: '#a4b0c2', spacing: 2 });

  // primary CTA: slow pulse, not a strobe; frozen when reduced motion is on
  const pulse = reduced() ? 1 : 0.62 + 0.38 * (0.5 + 0.5 * Math.sin(nowMs() / 640));
  text(ctx, '按 Enter 开始', cx, p.y + 266, {
    size: 25, weight: 600, spacing: 3, color: tint(PALETTE.accent, pulse),
  });
  if (isTouchLike()) {
    text(ctx, '触屏：点下方「开始」按钮', cx, p.y + 292, { size: 12, color: PALETTE.hudDim, spacing: 1 });
  }

  hairline(ctx, p.x + 48, p.x + p.w - 48, p.y + 312);

  const cols = [p.x + 132, cx, p.x + p.w - 132];
  statColumn(ctx, cols[0], p.y + 340, '最高分', num(game.hiScore, 0), { color: PALETTE.base });
  statColumn(ctx, cols[1], p.y + 340, '关卡', `${TOTAL_STAGES} 关`);
  statColumn(ctx, cols[2], p.y + 340, '每关敌军', `${TOTAL_ENEMIES} 辆`);

  text(ctx, '方向键移动 · 空格开火 · P 暂停 · M 静音', cx, p.y + 398, {
    size: 13, color: PALETTE.hudDim, spacing: 1,
  });
}

/* ---- 2. paused: the lightest screen. 52% dim so you can still read the field. ---- */
function pausedOverlay(ctx, game) {
  dimScreen(ctx, 0.52);
  const p = panel(ctx, 520, 214, 88, PALETTE.accent);
  const cx = p.cx;

  eyebrow(ctx, '战场冻结', cx, p.y + 38);
  text(ctx, '暂停', cx, p.y + 100, { size: 42, weight: 700, color: PALETTE.hudText, spacing: 10 });
  rule(ctx, cx, p.y + 118, 140);

  const blink = reduced() ? 1 : 0.6 + 0.4 * (0.5 + 0.5 * Math.sin(nowMs() / 700));
  text(ctx, '按 P 或 Esc 继续', cx, p.y + 156, { size: 19, spacing: 2, color: tint(PALETTE.accent, blink) });

  const left = enemiesLeft(game, 'playing');
  text(ctx, `第 ${num(game.stage, 1)} 关 · 剩余 ${left} 辆敌军 · R 重新开始`, cx, p.y + 186, {
    size: 12, color: PALETTE.hudDim, spacing: 1,
  });
}

/* ---- 3. stage clear: score receipt + 2s countdown bar. ---- */
function stageClearOverlay(ctx, game) {
  dimScreen(ctx, 0.62);
  const p = panel(ctx, 600, 300, 84, PALETTE.accent);
  const cx = p.cx;
  const stage = Math.min(TOTAL_STAGES, num(game.stage, 1));
  const score = num(game.score, 0);
  const gained = Math.max(0, score - stageBase);

  eyebrow(ctx, `关卡通过 · ${stage} / ${TOTAL_STAGES}`, cx, p.y + 38);
  text(ctx, `第 ${stage} 关完成`, cx, p.y + 100, {
    size: 36, weight: 700, color: PALETTE.accent, spacing: 4,
  });
  rule(ctx, cx, p.y + 120, 180);

  const x1 = p.x + 92, x2 = p.x + p.w - 92;
  let y = statRow(ctx, x1, x2, p.y + 156, '本关得分', `+${gained}`, { valueSize: 18, valueColor: PALETTE.base });
  statRow(ctx, x1, x2, y, '累计总分', score, { valueSize: 18 });

  // countdown: track + draining fill
  const bw = 320, bx = cx - bw / 2, by = p.y + 218;
  roundRect(ctx, bx, by, bw, 6, 3);
  ctx.fillStyle = 'rgba(34,211,238,0.14)';
  ctx.fill();
  const k = Math.max(0, Math.min(1, (nowMs() - modeStamp) / STAGE_CLEAR_MS));
  if (1 - k > 0.002) {
    roundRect(ctx, bx, by, Math.max(4, bw * (1 - k)), 6, 3);
    ctx.fillStyle = PALETTE.accent;
    ctx.fill();
  }

  text(ctx, '2 秒后进入下一关 · Enter 立即继续', cx, p.y + 262, {
    size: 13, color: '#a4b0c2', spacing: 1,
  });
}

/* ---- 4. game over: danger accent, receipt, record stamp in the corner. ---- */
function gameOverOverlay(ctx, game) {
  dimScreen(ctx, 0.66);
  const p = panel(ctx, 580, 330, 78, PALETTE.danger);
  const cx = p.cx;
  const score = num(game.score, 0);

  eyebrow(ctx, '任务失败', cx, p.y + 36, tint(PALETTE.danger, 0.85));

  ctx.save();
  ctx.shadowColor = tint(PALETTE.danger, 0.35);
  ctx.shadowBlur = 24;
  text(ctx, '游戏结束', cx, p.y + 100, { size: 42, weight: 700, color: PALETTE.danger, spacing: 8 });
  ctx.restore();
  rule(ctx, cx, p.y + 120, 180, tint(PALETTE.danger, 0.6));

  if (endRecord) recordBadge(ctx, p.x + p.w - 92, p.y + 42);

  const x1 = p.x + 88, x2 = p.x + p.w - 88;
  let y = statRow(ctx, x1, x2, p.y + 166, '最终得分', score, { valueSize: 24 });
  y = statRow(ctx, x1, x2, y, '最高分', num(game.hiScore, 0), { valueSize: 15, valueColor: PALETTE.hudDim });
  statRow(ctx, x1, x2, y, '到达关卡', `第 ${Math.min(TOTAL_STAGES, num(game.stage, 1))} 关`, {
    valueSize: 15, valueColor: PALETTE.hudDim,
  });

  text(ctx, '按 R 重新开始 · Enter 亦可', cx, p.y + 300, { size: 18, spacing: 2, color: PALETTE.accent });
}

/* ---- 5. victory: amber, widest panel, glyph salute. ---- */
function victoryOverlay(ctx, game) {
  dimScreen(ctx, 0.68);
  const p = panel(ctx, 640, 340, 74, PALETTE.base);
  const cx = p.cx;
  const score = num(game.score, 0);

  eyebrow(ctx, `全线推进 · ${TOTAL_STAGES} / ${TOTAL_STAGES}`, cx, p.y + 36, tint(PALETTE.base, 0.85));

  tankGlyph(ctx, cx - 234, p.y + 96, 32, tint(PALETTE.player, 0.92), 'up');
  tankGlyph(ctx, cx + 234, p.y + 96, 32, tint(PALETTE.enemy, 0.7), 'down');

  ctx.save();
  ctx.shadowColor = tint(PALETTE.base, 0.35);
  ctx.shadowBlur = 26;
  text(ctx, '全部通关', cx, p.y + 110, { size: 42, weight: 700, color: PALETTE.base, spacing: 6 });
  ctx.restore();
  rule(ctx, cx, p.y + 130, 240, tint(PALETTE.base, 0.65));

  if (endRecord) recordBadge(ctx, p.x + p.w - 92, p.y + 42);

  const x1 = p.x + 96, x2 = p.x + p.w - 96;
  let y = statRow(ctx, x1, x2, p.y + 176, '最终得分', score, { valueSize: 24 });
  y = statRow(ctx, x1, x2, y, '最高分', num(game.hiScore, 0), { valueSize: 15, valueColor: PALETTE.hudDim });
  statRow(ctx, x1, x2, y, '通关关卡', `${TOTAL_STAGES} / ${TOTAL_STAGES}`, {
    valueSize: 15, valueColor: PALETTE.hudDim,
  });

  text(ctx, '按 R 再来一局 · Enter 亦可', cx, p.y + 308, { size: 18, spacing: 2, color: PALETTE.accent });
}

/* -------------------------------------------------------------------------- *
 * Compact overlays.
 *
 * The canvas is always 832 internal px, but on a phone it is only ~350 CSS px
 * wide, so a 13px game-space label renders at 5 CSS px. When the canvas is
 * narrower than ~630 CSS px we switch to these variants: fewer lines, type
 * scaled by `t = 832 / cssWidth` so it lands on the same *CSS* px as on desktop,
 * and the panel takes the full canvas width. Layout is a top-down flow, so no
 * two lines can ever collide.
 * -------------------------------------------------------------------------- */

function uiOf(ctx) {
  let cssW = 0;
  try {
    const c = ctx && ctx.canvas;
    if (c) cssW = c.clientWidth || (c.getBoundingClientRect ? c.getBoundingClientRect().width : 0) || 0;
  } catch { cssW = 0; }
  const k = cssW > 0 ? VIEW_W / cssW : 1;
  const t = Math.max(1, Math.min(2.6, k));
  return { k, t, compact: k >= 1.32 };
}

function titleCompact(ctx, game, t) {
  const sz = (n) => Math.round(n * t);
  const eyebrowSize = sz(11), titleSize = sz(40), subSize = sz(14), ctaSize = sz(18);
  const y0 = sz(22);
  const y1 = y0 + eyebrowSize + sz(42);
  const y2 = y1 + sz(14);
  const y3 = y2 + sz(26);
  const y4 = y3 + sz(34);
  const h = y4 + sz(24);
  const top = sz(24);

  dimScreen(ctx, 0.8);
  const p = panel(ctx, VIEW_W - 48, h, top, PALETTE.accent);
  const cx = p.cx;

  eyebrow(ctx, '经典街机 · 单人对战', cx, p.y + y0, PALETTE.hudDim, eyebrowSize);
  ctx.save();
  ctx.shadowColor = tint(PALETTE.accent, 0.3);
  ctx.shadowBlur = sz(18);
  text(ctx, '坦克大战', cx, p.y + y1, { size: titleSize, weight: 700, color: PALETTE.hudText, spacing: sz(4) });
  ctx.restore();
  rule(ctx, cx, p.y + y2, sz(180));
  text(ctx, '守住底部鹰徽 · 消灭全部敌军', cx, p.y + y3, { size: subSize, color: '#a4b0c2', spacing: 1 });

  const pulse = reduced() ? 1 : 0.62 + 0.38 * (0.5 + 0.5 * Math.sin(nowMs() / 640));
  text(ctx, '按 Enter 开始', cx, p.y + y4, {
    size: ctaSize, weight: 600, spacing: 2, color: tint(PALETTE.accent, pulse),
  });
}

function pausedCompact(ctx, game, t) {
  const sz = (n) => Math.round(n * t);
  const eyebrowSize = sz(11), titleSize = sz(26), hintSize = sz(15), infoSize = sz(11);
  const y0 = sz(22);
  const y1 = y0 + eyebrowSize + sz(30);
  const y2 = y1 + sz(12);
  const y3 = y2 + sz(28);
  const y4 = y3 + sz(26);
  const h = y4 + sz(20);

  dimScreen(ctx, 0.56);
  const p = panel(ctx, VIEW_W - 96, h, sz(30), PALETTE.accent);
  const cx = p.cx;

  eyebrow(ctx, '战场冻结', cx, p.y + y0, PALETTE.hudDim, eyebrowSize);
  text(ctx, '暂停', cx, p.y + y1, { size: titleSize, weight: 700, color: PALETTE.hudText, spacing: sz(5) });
  rule(ctx, cx, p.y + y2, sz(120));
  text(ctx, '按 P 或 Esc 继续', cx, p.y + y3, { size: hintSize, spacing: 1, color: PALETTE.accent });
  text(ctx, `第 ${num(game.stage, 1)} 关 · 剩余 ${enemiesLeft(game, 'playing')} 辆敌军`, cx, p.y + y4, {
    size: infoSize, color: PALETTE.hudDim, spacing: 1,
  });
}

function stageClearCompact(ctx, game, t) {
  const sz = (n) => Math.round(n * t);
  const eyebrowSize = sz(11), titleSize = sz(24), labelSize = sz(12), valueSize = sz(16), hintSize = sz(11);
  const y0 = sz(22);
  const y1 = y0 + eyebrowSize + sz(28);
  const y2 = y1 + sz(12);
  const y3 = y2 + sz(26);
  const rowGap = sz(26);
  const y5 = y3 + rowGap * 2 + sz(6);
  const y6 = y5 + sz(34);
  const h = y6 + sz(18);

  const stage = Math.min(TOTAL_STAGES, num(game.stage, 1));
  const score = num(game.score, 0);
  const gained = Math.max(0, score - stageBase);

  dimScreen(ctx, 0.66);
  const p = panel(ctx, VIEW_W - 96, h, sz(26), PALETTE.accent);
  const cx = p.cx;

  eyebrow(ctx, `关卡通过 · ${stage} / ${TOTAL_STAGES}`, cx, p.y + y0, PALETTE.hudDim, eyebrowSize);
  text(ctx, `第 ${stage} 关完成`, cx, p.y + y1, {
    size: titleSize, weight: 700, color: PALETTE.accent, spacing: sz(2),
  });
  rule(ctx, cx, p.y + y2, sz(150));

  const x1 = p.x + sz(28), x2 = p.x + p.w - sz(28);
  let y = p.y + y3;
  statRow(ctx, x1, x2, y, '本关得分', `+${gained}`, {
    labelSize, valueSize, valueColor: PALETTE.base, gap: rowGap,
  });
  y += rowGap;
  statRow(ctx, x1, x2, y, '累计总分', score, { labelSize, valueSize, gap: rowGap });

  const bw = sz(200), bx = cx - bw / 2, by = y + sz(16);
  roundRect(ctx, bx, by, bw, sz(5), 3);
  ctx.fillStyle = 'rgba(34,211,238,0.14)';
  ctx.fill();
  const k = Math.max(0, Math.min(1, (nowMs() - modeStamp) / STAGE_CLEAR_MS));
  if (1 - k > 0.002) {
    roundRect(ctx, bx, by, Math.max(sz(4), bw * (1 - k)), sz(5), 3);
    ctx.fillStyle = PALETTE.accent;
    ctx.fill();
  }

  text(ctx, '2 秒后进入下一关', cx, p.y + y6, { size: hintSize, color: '#a4b0c2', spacing: 1 });
}

function endCompact(ctx, game, t, win) {
  const sz = (n) => Math.round(n * t);
  const accent = win ? PALETTE.base : PALETTE.danger;
  const eyebrowSize = sz(11), titleSize = sz(26), labelSize = sz(12), valueSize = sz(17), hintSize = sz(12);
  const y0 = sz(22);
  const y1 = y0 + eyebrowSize + sz(28);
  const y2 = y1 + sz(12);
  const y3 = y2 + sz(28);
  const rowGap = sz(28);
  const y5 = y3 + rowGap * 3;
  const y6 = y5 + sz(14);
  const h = y6 + sz(18);

  dimScreen(ctx, win ? 0.7 : 0.68);
  const p = panel(ctx, VIEW_W - 96, h, sz(26), accent);
  const cx = p.cx;
  const score = num(game.score, 0);

  eyebrow(ctx, win ? `全线推进 · ${TOTAL_STAGES} / ${TOTAL_STAGES}` : '任务失败', cx, p.y + y0,
    tint(accent, 0.85), eyebrowSize);
  ctx.save();
  ctx.shadowColor = tint(accent, 0.35);
  ctx.shadowBlur = sz(16);
  text(ctx, win ? '全部通关' : '游戏结束', cx, p.y + y1, {
    size: titleSize, weight: 700, color: accent, spacing: sz(4),
  });
  ctx.restore();
  rule(ctx, cx, p.y + y2, sz(150), tint(accent, 0.6));

  if (endRecord) recordBadge(ctx, p.x + p.w - sz(46), p.y + sz(26), t * 0.62);

  const x1 = p.x + sz(28), x2 = p.x + p.w - sz(28);
  let y = p.y + y3;
  statRow(ctx, x1, x2, y, '最终得分', score, { labelSize, valueSize, gap: rowGap });
  y += rowGap;
  statRow(ctx, x1, x2, y, '最高分', num(game.hiScore, 0),
    { labelSize, valueSize: sz(13), valueColor: PALETTE.hudDim, gap: rowGap });
  y += rowGap;
  statRow(ctx, x1, x2, y, win ? '通关关卡' : '到达关卡',
    win ? `${TOTAL_STAGES} / ${TOTAL_STAGES}` : `第 ${Math.min(TOTAL_STAGES, num(game.stage, 1))} 关`,
    { labelSize, valueSize: sz(13), valueColor: PALETTE.hudDim, gap: rowGap });

  text(ctx, win ? '按 R 再来一局' : '按 R 重新开始', cx, p.y + y6, {
    size: hintSize, spacing: 1, color: PALETTE.accent,
  });
}

export function drawOverlay(ctx, game) {
  if (!ctx || typeof ctx.fillRect !== 'function' || !game) return;
  const mode = typeof game.mode === 'string' ? game.mode : 'title';

  // Entry bookkeeping drives the countdown bar, the record stamp animation and
  // the per-stage score receipt. Runs for every mode, including 'playing'.
  const score = num(game.score, 0);
  const stage = Math.min(TOTAL_STAGES, num(game.stage, 1));
  if (stage !== lastStage) { lastStage = stage; stageBase = score; }
  if (score < stageBase) stageBase = score;
  trackRun(game, mode, score);

  if (mode === 'playing') return; // nothing over live gameplay

  const ui = uiOf(ctx);
  ctx.save();
  try {
    if (ui.compact) {
      switch (mode) {
        case 'paused': pausedCompact(ctx, game, ui.t); break;
        case 'stageclear': stageClearCompact(ctx, game, ui.t); break;
        case 'gameover': endCompact(ctx, game, ui.t, false); break;
        case 'victory': endCompact(ctx, game, ui.t, true); break;
        case 'title': default: titleCompact(ctx, game, ui.t); break;
      }
      return;
    }
    switch (mode) {
      case 'paused': pausedOverlay(ctx, game); break;
      case 'stageclear': stageClearOverlay(ctx, game); break;
      case 'gameover': gameOverOverlay(ctx, game); break;
      case 'victory': victoryOverlay(ctx, game); break;
      case 'title': default: titleOverlay(ctx, game); break;
    }
  } finally {
    ctx.restore();
  }
}
