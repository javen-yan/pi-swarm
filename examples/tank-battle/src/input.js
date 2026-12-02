// Input: keyboard + the shared `tank-control` touch contract.
// Fills game.keys / game.pressed, stamps game.fireAt for the fire pre-buffer,
// unlocks audio on the first real gesture, and never leaves a key stuck down.
import { initAudio } from './audio.js';

const KEYMAP = {
  arrowup: 'ArrowUp', arrowdown: 'ArrowDown', arrowleft: 'ArrowLeft', arrowright: 'ArrowRight',
  up: 'ArrowUp', down: 'ArrowDown', left: 'ArrowLeft', right: 'ArrowRight',
  w: 'ArrowUp', s: 'ArrowDown', a: 'ArrowLeft', d: 'ArrowRight',
  ' ': ' ', spacebar: ' ', space: ' ',
  enter: 'Enter', return: 'Enter',
  p: 'p', m: 'm', r: 'r',
  escape: 'Escape', esc: 'Escape',
};

// Keys whose browser default (scroll / re-trigger a focused button) would fight the game.
const BLOCK_DEFAULT = new Set([' ', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Enter']);

const FIRE_KEY = ' ';

// Touch contract -> keyboard-equivalent tokens.
const TOUCH_DIRS = { up: 'ArrowUp', down: 'ArrowDown', left: 'ArrowLeft', right: 'ArrowRight' };
const TOUCH_ONESHOT = { pause: 'p', start: 'Enter', mute: 'm' };

function mapKey(raw) {
  if (!raw) return null;
  return KEYMAP[String(raw).toLowerCase()] || null;
}

export function attachInput(game, canvas) {
  if (!game.keys) game.keys = new Set();
  if (!game.pressed) game.pressed = new Set();

  const keys = game.keys;
  const pressed = game.pressed;

  let audioReady = false;
  const unlockAudio = () => {
    if (audioReady) return;
    audioReady = true;
    try { initAudio(); } catch (err) { console.warn('[input] audio unavailable', err); }
  };

  // Press an action token. `edge` marks one-shot actions (p/m/r/Enter) and the
  // first frame of a held direction/fire key.
  const press = (key, edge) => {
    if (edge) pressed.add(key);
    keys.add(key);
  };

  const onKeyDown = (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return; // let browser shortcuts through
    const key = mapKey(e.key);
    if (!key) return;
    if (BLOCK_DEFAULT.has(key)) e.preventDefault();

    unlockAudio();

    // Auto-repeat: only fire may repeat (hold-to-shoot); p/m/r/Enter must stay
    // one-press-one-action, and the weapon cooldown throttles a held fire key anyway.
    if (e.repeat) {
      if (key === FIRE_KEY) pressed.add(key);
      keys.add(key);
      return;
    }
    if (!keys.has(key)) press(key, true);
    else keys.add(key);
    if (key === FIRE_KEY) game.fireAt = performance.now();
  };

  const onKeyUp = (e) => {
    const key = mapKey(e.key);
    if (!key) return;
    if (BLOCK_DEFAULT.has(key)) e.preventDefault();
    keys.delete(key);
  };

  // A keyup that happens outside the window (tab switch, cmd-tab, alt-tab) never
  // arrives: drop every held key so the tank cannot drive itself.
  const releaseAll = () => { keys.clear(); };

  const onPointerDown = () => {
    unlockAudio();
    if (canvas && typeof canvas.focus === 'function') canvas.focus();
  };

  /* ---------------- touch / on-screen controls ---------------- */
  // Contract shared with hud.js + index.html:
  //   window.dispatchEvent(new CustomEvent('tank-control',
  //     { detail: { action, down } }))
  // action: up | down | left | right | fire | pause | start | mute
  const onTankControl = (e) => {
    const d = e && e.detail;
    if (!d || typeof d.action !== 'string') return;
    const action = d.action;
    const down = d.down !== false; // pause/start/mute are posted with down:true only

    unlockAudio();

    const dir = TOUCH_DIRS[action];
    if (dir) {
      if (down) { if (!keys.has(dir)) pressed.add(dir); keys.add(dir); }
      else keys.delete(dir);
      return;
    }

    if (action === 'fire') {
      if (down) {
        if (!keys.has(FIRE_KEY)) pressed.add(FIRE_KEY);
        keys.add(FIRE_KEY);
        game.fireAt = performance.now();
      } else {
        keys.delete(FIRE_KEY);
      }
      return;
    }

    const one = TOUCH_ONESHOT[action];
    if (one && down) pressed.add(one);
  };

  window.addEventListener('keydown', onKeyDown, { passive: false });
  window.addEventListener('keyup', onKeyUp, { passive: false });
  window.addEventListener('blur', releaseAll);
  window.addEventListener('tank-control', onTankControl);
  if (canvas) {
    canvas.addEventListener('pointerdown', onPointerDown);
    canvas.setAttribute('tabindex', '0');
    // Touch can fire pointercancel (scroll takes over the gesture) with no pointerup.
    canvas.addEventListener('pointercancel', releaseAll);
  }

  return function detachInput() {
    window.removeEventListener('keydown', onKeyDown);
    window.removeEventListener('keyup', onKeyUp);
    window.removeEventListener('blur', releaseAll);
    window.removeEventListener('tank-control', onTankControl);
    if (canvas) {
      canvas.removeEventListener('pointerdown', onPointerDown);
      canvas.removeEventListener('pointercancel', releaseAll);
    }
  };
}
