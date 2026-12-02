// Synthesised SFX. No files, no libs, safe to call at any time (and at any rate).
// Voices are square/triangle/sawtooth oscillators plus one shared noise buffer.
//
// Guarantees this module owns:
//  - one master gain, mute state persisted in localStorage
//  - per-voice rate limiting + a global burst cap, so a pile-up of explosions
//    cannot clip at the destination
//  - setAudioPaused(true) silences everything while the game is paused / blurred

const MASTER = 0.25;
const MUTE_KEY = 'tank-battle-muted';

// Minimum gap between two starts of the same voice (ms). Tuned so a legitimate
// simultaneous double-kill still reads as two events but a 4-tank chain
// explosion does not stack into a buzz.
const MIN_GAP_MS = {
  shoot: 34,
  hit: 45,
  explode: 95,
  powerup: 70,
  start: 150,
  stageclear: 300,
  gameover: 400,
  move: 110,
};

// Global burst guard: at most N voices inside any 60ms window.
const BURST_WINDOW_MS = 60;
const BURST_MAX = 5;

let ctx = null;
let master = null;
let noiseBuf = null;
let muted = loadMuted();
let paused = false;

const lastVoiceAt = Object.create(null);
let burstWindowStart = 0;
let burstCount = 0;

function loadMuted() {
  try {
    return window.localStorage.getItem(MUTE_KEY) === '1';
  } catch {
    return false;
  }
}

function storeMuted(v) {
  try {
    window.localStorage.setItem(MUTE_KEY, v ? '1' : '0');
  } catch {
    /* storage blocked (private mode) — mute just will not persist */
  }
}

function AC() {
  if (typeof globalThis === 'undefined') return null;
  return globalThis.AudioContext || globalThis.webkitAudioContext || null;
}

function targetGain() {
  return muted || paused ? 0 : MASTER;
}

// 1s of white noise, reused by every explosion/hit voice.
function makeNoise(ac) {
  const len = Math.floor(ac.sampleRate * 1);
  const buf = ac.createBuffer(1, len, ac.sampleRate);
  const data = buf.getChannelData(0);
  for (let i = 0; i < len; i++) data[i] = Math.random() * 2 - 1;
  return buf;
}

export function initAudio() {
  try {
    if (ctx) {
      if (ctx.state === 'suspended' && typeof ctx.resume === 'function') {
        const p = ctx.resume();
        if (p && typeof p.catch === 'function') p.catch(() => {});
      }
      return ctx;
    }
    const Ctor = AC();
    if (!Ctor) return null;
    ctx = new Ctor();
    master = ctx.createGain();
    master.gain.value = targetGain();
    master.connect(ctx.destination);
    noiseBuf = makeNoise(ctx);
    if (ctx.state === 'suspended' && typeof ctx.resume === 'function') {
      const p = ctx.resume();
      if (p && typeof p.catch === 'function') p.catch(() => {});
    }
    return ctx;
  } catch (_) {
    ctx = null;
    master = null;
    noiseBuf = null;
    return null;
  }
}

// One oscillator voice with a fast attack / exponential decay.
function tone(o) {
  const ac = ctx;
  const t0 = ac.currentTime + (o.at || 0);
  const dur = o.dur != null ? o.dur : 0.12;
  const osc = ac.createOscillator();
  const g = ac.createGain();
  osc.type = o.type || 'square';
  osc.frequency.setValueAtTime(Math.max(20, o.freq || 440), t0);
  if (o.freq2 != null) {
    if (typeof osc.frequency.exponentialRampToValueAtTime === 'function') {
      osc.frequency.exponentialRampToValueAtTime(Math.max(20, o.freq2), t0 + dur);
    } else {
      osc.frequency.setValueAtTime(Math.max(20, o.freq2), t0 + dur);
    }
  }
  const peak = Math.max(0.0001, o.gain != null ? o.gain : 0.3);
  g.gain.setValueAtTime(0.0001, t0);
  g.gain.linearRampToValueAtTime(peak, t0 + Math.min(0.02, dur * 0.3));
  g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
  osc.connect(g);
  g.connect(master);
  osc.start(t0);
  osc.stop(t0 + dur + 0.02);
  if (typeof osc.onended === 'function') osc.onended = () => { try { g.disconnect(); } catch (_) {} };
}

// Filtered noise burst — explosions and impacts.
function noise(o) {
  const ac = ctx;
  if (!noiseBuf) return;
  const t0 = ac.currentTime + (o.at || 0);
  const dur = o.dur != null ? o.dur : 0.3;
  const src = ac.createBufferSource();
  src.buffer = noiseBuf;
  const f = ac.createBiquadFilter();
  f.type = o.filter || 'lowpass';
  f.frequency.setValueAtTime(Math.max(60, o.freq || 1600), t0);
  if (o.freq2 != null && typeof f.frequency.exponentialRampToValueAtTime === 'function') {
    f.frequency.exponentialRampToValueAtTime(Math.max(60, o.freq2), t0 + dur);
  }
  f.Q.value = o.q != null ? o.q : 0.9;
  const g = ac.createGain();
  const peak = Math.max(0.0001, o.gain != null ? o.gain : 0.4);
  g.gain.setValueAtTime(0.0001, t0);
  g.gain.linearRampToValueAtTime(peak, t0 + Math.min(0.015, dur * 0.2));
  g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
  src.connect(f);
  f.connect(g);
  g.connect(master);
  src.start(t0);
  src.stop(t0 + dur + 0.02);
  if (typeof src.onended === 'function') src.onended = () => { try { g.disconnect(); } catch (_) {} };
}

function arp(freqs, step, type, gain, dur) {
  for (let i = 0; i < freqs.length; i++) {
    tone({ type, freq: freqs[i], dur, gain, at: i * step });
  }
}

const VOICES = {
  // player / enemy cannon: bright downward square chirp + a tick
  shoot: () => {
    tone({ type: 'square', freq: 900, freq2: 240, dur: 0.09, gain: 0.22 });
    tone({ type: 'triangle', freq: 260, freq2: 120, dur: 0.06, gain: 0.12, at: 0.01 });
  },
  // bullet eating a brick / pinging steel
  hit: () => {
    tone({ type: 'triangle', freq: 420, freq2: 180, dur: 0.07, gain: 0.2 });
    noise({ dur: 0.06, gain: 0.18, freq: 3200, freq2: 900, filter: 'bandpass', q: 1.6 });
  },
  // tank destroyed
  explode: () => {
    noise({ dur: 0.42, gain: 0.5, freq: 1800, freq2: 90 });
    tone({ type: 'sawtooth', freq: 150, freq2: 40, dur: 0.34, gain: 0.22 });
  },
  // star / helmet / grenade pickup
  powerup: () => {
    arp([660, 880, 1320], 0.075, 'square', 0.16, 0.1);
  },
  // round start
  start: () => {
    arp([523, 659, 784, 1047], 0.09, 'square', 0.16, 0.12);
  },
  // stage cleared fanfare
  stageclear: () => {
    arp([659, 784, 988, 1319], 0.11, 'triangle', 0.2, 0.18);
    tone({ type: 'square', freq: 1319, dur: 0.34, gain: 0.1, at: 0.45 });
  },
  // lost / base destroyed
  gameover: () => {
    arp([392, 330, 262, 196], 0.16, 'sawtooth', 0.16, 0.24);
    noise({ dur: 0.5, gain: 0.16, freq: 400, freq2: 70, at: 0.5 });
  },
  // engine blip while a tank drives (heavily throttled so it cannot machine-gun)
  move: () => {
    tone({ type: 'square', freq: 130, freq2: 92, dur: 0.05, gain: 0.07 });
  },
};

// true = this name may start right now (and reserves the slot).
function admit(name, now) {
  const gap = MIN_GAP_MS[name] || 40;
  const prev = lastVoiceAt[name];
  if (prev != null && now - prev < gap) return false;

  if (now - burstWindowStart > BURST_WINDOW_MS) {
    burstWindowStart = now;
    burstCount = 0;
  }
  if (burstCount >= BURST_MAX) return false;

  burstCount++;
  lastVoiceAt[name] = now;
  return true;
}

export function sfx(name) {
  if (!ctx || !master || muted || paused) return;
  try {
    if (ctx.state === 'closed') return;
    if (ctx.state === 'suspended' && typeof ctx.resume === 'function') {
      const p = ctx.resume();
      if (p && typeof p.catch === 'function') p.catch(() => {});
    }
    const voice = VOICES[name];
    if (!voice) return;
    if (!admit(name, performance.now())) return;
    voice();
  } catch (_) {
    // audio must never break the game loop
  }
}

// Ramp the master bus down (pause / blur / hidden tab) or back up.
export function setAudioPaused(flag) {
  paused = !!flag;
  if (!ctx || !master || ctx.state === 'closed') return;
  try {
    const target = targetGain();
    if (typeof master.gain.setTargetAtTime === 'function') {
      master.gain.setTargetAtTime(target, ctx.currentTime, 0.015);
    } else {
      master.gain.value = target;
    }
    // A pause also empties the rate-limit bookkeeping: coming back after 3 minutes
    // must not be treated as "the same instant".
    if (paused) {
      for (const k of Object.keys(lastVoiceAt)) delete lastVoiceAt[k];
      burstCount = 0;
      burstWindowStart = 0;
    }
  } catch (_) {}
}

export function isMuted() {
  return muted;
}

export function toggleMute() {
  muted = !muted;
  storeMuted(muted);
  try {
    if (ctx && master && ctx.state !== 'closed') {
      const target = targetGain();
      if (typeof master.gain.setTargetAtTime === 'function') {
        master.gain.setTargetAtTime(target, ctx.currentTime, 0.02);
      } else {
        master.gain.value = target;
      }
    }
  } catch (_) {}
  return muted;
}
