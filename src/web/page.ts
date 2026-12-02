/**
 * Antigravity-inspired local Web Dashboard for pi-swarm (/swarm-web).
 * Zero runtime dependencies, zero build step, dark/light IDE-native theme.
 * Clean single-rail navigation, collapsible markdown-formatted posts,
 * activity-first Member Inspector, and geometry-accurate SVG Graph + Replay.
 */
export function renderWebPage(authToken: string): string {
	const safeToken = JSON.stringify(authToken);
	return `<!doctype html>
<html lang="en" data-theme="dark">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Swarm · pi-swarm</title>
<style>
  :root, [data-theme="dark"] {
    --bg: #0f1115;
    --surface: #15181f;
    --surface-2: #1b1f29;
    --surface-3: #232836;
    --border: #262c38;
    --border-subtle: #1e232e;
    --text: #e8ecf3;
    --text-2: #9ba3b4;
    --text-3: #687082;
    --accent: #3b82f6;
    --accent-bg: rgba(59, 130, 246, 0.14);
    --green: #22c55e;
    --green-bg: rgba(34, 197, 94, 0.13);
    --amber: #f59e0b;
    --amber-bg: rgba(245, 158, 11, 0.13);
    --red: #ef4444;
    --red-bg: rgba(239, 68, 68, 0.13);
    --violet: #a78bfa;
    --violet-bg: rgba(167, 139, 250, 0.12);
    --code-bg: rgba(255, 255, 255, 0.06);
    --shadow: 0 8px 28px rgba(0, 0, 0, 0.45);
    --mono: ui-monospace, SFMono-Regular, "JetBrains Mono", Menlo, Consolas, monospace;
    --sans: Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  }
  [data-theme="light"] {
    --bg: #f6f7f9;
    --surface: #ffffff;
    --surface-2: #f1f3f7;
    --surface-3: #e6eaf0;
    --border: #dde2ea;
    --border-subtle: #ebeff5;
    --text: #111827;
    --text-2: #4b5563;
    --text-3: #80899a;
    --accent: #2563eb;
    --accent-bg: rgba(37, 99, 235, 0.1);
    --green: #16a34a;
    --green-bg: rgba(22, 163, 74, 0.1);
    --amber: #d97706;
    --amber-bg: rgba(217, 119, 6, 0.12);
    --red: #dc2626;
    --red-bg: rgba(220, 38, 38, 0.1);
    --violet: #7c3aed;
    --violet-bg: rgba(124, 58, 237, 0.09);
    --code-bg: rgba(15, 23, 42, 0.06);
    --shadow: 0 8px 24px rgba(15, 23, 42, 0.12);
  }
  * { box-sizing: border-box; }
  html, body { height: 100%; margin: 0; background: var(--bg); color: var(--text); font-family: var(--sans); font-size: 13px; line-height: 1.55; -webkit-font-smoothing: antialiased; }
  button, input, select, textarea { font: inherit; color: inherit; }

  .shell { display: grid; grid-template-columns: 244px 1fr; height: 100vh; overflow: hidden; }

  /* Single Left Navigation Rail */
  .rail { background: var(--surface); border-right: 1px solid var(--border); display: flex; flex-direction: column; overflow: hidden; }
  .rail-head { height: 48px; padding: 0 14px; border-bottom: 1px solid var(--border-subtle); display: flex; align-items: center; justify-content: space-between; }
  .brand { display: flex; align-items: center; gap: 8px; font-weight: 600; font-size: 13.5px; }
  .brand-mark { width: 18px; height: 18px; border-radius: 5px; background: var(--accent-bg); color: var(--accent); display: grid; place-items: center; font-size: 12px; font-weight: 700; }
  .live-pill { display: inline-flex; align-items: center; gap: 5px; font-size: 11px; color: var(--text-2); padding: 2px 7px; border-radius: 999px; background: var(--surface-2); border: 1px solid var(--border-subtle); }
  .dot { width: 7px; height: 7px; border-radius: 50%; display: inline-block; flex-shrink: 0; }
  .dot.working, .dot.live { background: var(--green); box-shadow: 0 0 0 3px var(--green-bg); }
  .dot.waiting { background: var(--text-3); }
  .dot.stopped { background: var(--amber); }
  .dot.killed, .dot.err { background: var(--red); }

  .rail-body { flex: 1; overflow-y: auto; padding: 12px 10px 16px; display: flex; flex-direction: column; gap: 16px; }
  .rail-section-label { font-size: 10.5px; font-weight: 600; letter-spacing: 0.06em; text-transform: uppercase; color: var(--text-3); padding: 0 8px 6px; display: flex; justify-content: space-between; }
  .budget-card { margin: 0 2px; padding: 10px 11px; background: var(--surface-2); border: 1px solid var(--border-subtle); border-radius: 8px; }
  .progress-track { height: 5px; background: var(--surface-3); border-radius: 999px; overflow: hidden; margin: 7px 0; }
  .progress-bar { height: 100%; background: var(--accent); border-radius: 999px; transition: width 0.25s ease; }
  .progress-bar.warn { background: var(--amber); }
  .progress-bar.over { background: var(--red); }
  .kv { display: flex; justify-content: space-between; font-size: 11.5px; color: var(--text-2); font-family: var(--mono); }

  .nav-btn { width: 100%; display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 6px 8px; border-radius: 6px; border: 1px solid transparent; background: transparent; color: var(--text-2); cursor: pointer; text-align: left; }
  .nav-btn:hover { background: var(--surface-2); color: var(--text); }
  .nav-btn.active { background: var(--accent-bg); color: var(--accent); border-color: rgba(59, 130, 246, 0.25); font-weight: 500; }
  .nav-left { display: flex; align-items: center; gap: 7px; min-width: 0; }
  .nav-label { font-family: var(--mono); font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .nav-sub { font-family: var(--mono); font-size: 10.5px; color: var(--text-3); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; padding-left: 14px; margin-top: 1px; }
  .count-chip { font-family: var(--mono); font-size: 10.5px; color: var(--text-3); background: var(--surface-2); padding: 1px 6px; border-radius: 999px; flex-shrink: 0; }

  /* Main Area */
  .main { display: flex; flex-direction: column; overflow: hidden; min-width: 0; }
  .header { height: 48px; padding: 0 20px; border-bottom: 1px solid var(--border); background: var(--surface); display: flex; align-items: center; justify-content: space-between; gap: 16px; }
  .header-left { display: flex; align-items: center; gap: 10px; min-width: 0; }
  .swarm-name { font-weight: 600; font-size: 14px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .status-badge { font-family: var(--mono); font-size: 11px; font-weight: 600; padding: 2px 8px; border-radius: 999px; border: 1px solid var(--border); white-space: nowrap; }
  .status-badge.active { background: var(--green-bg); color: var(--green); border-color: rgba(34, 197, 94, 0.3); }
  .status-badge.done { background: var(--accent-bg); color: var(--accent); border-color: rgba(59, 130, 246, 0.3); }
  .status-badge.stopped { background: var(--surface-2); color: var(--text-2); }

  .tabs { display: flex; align-items: stretch; height: 48px; gap: 4px; }
  .tab { border: none; background: transparent; color: var(--text-2); padding: 0 12px; cursor: pointer; font-size: 12.5px; font-weight: 500; position: relative; display: flex; align-items: center; gap: 6px; }
  .tab:hover { color: var(--text); }
  .tab.active { color: var(--text); font-weight: 600; }
  .tab.active::after { content: ""; position: absolute; left: 8px; right: 8px; bottom: 0; height: 2px; background: var(--accent); border-radius: 2px 2px 0 0; }

  .header-actions { display: flex; align-items: center; gap: 8px; }
  .btn { border: 1px solid var(--border); background: var(--surface-2); color: var(--text); padding: 5px 10px; border-radius: 6px; cursor: pointer; font-size: 12px; font-weight: 500; display: inline-flex; align-items: center; gap: 5px; }
  .btn:hover { background: var(--surface-3); }
  .btn.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
  .btn.danger { color: var(--red); background: var(--red-bg); border-color: rgba(239, 68, 68, 0.3); }
  .btn.sm { padding: 3px 8px; font-size: 11.5px; }
  .btn.icon { padding: 5px 8px; }

  .workspace { flex: 1; overflow: hidden; display: flex; flex-direction: column; }
  .scroll { flex: 1; overflow-y: auto; padding: 20px 24px 32px; }
  .container { max-width: 960px; margin: 0 auto; display: flex; flex-direction: column; gap: 18px; }

  /* Rich inline formatting */
  .rich { white-space: pre-wrap; word-break: break-word; font-family: var(--sans); font-size: 13px; line-height: 1.6; color: var(--text); }
  .rich code { font-family: var(--mono); font-size: 11.5px; background: var(--code-bg); padding: 1px 5px; border-radius: 4px; color: var(--text); }
  .hl-mention { color: var(--accent); font-weight: 600; font-family: var(--mono); font-size: 12px; }
  .hl-chan { color: var(--violet); font-family: var(--mono); font-size: 12px; }
  .hl-done { color: var(--green); font-weight: 700; font-family: var(--mono); font-size: 12px; }
  .hl-stall { color: var(--amber); font-weight: 700; font-family: var(--mono); font-size: 12px; }
  .toggle-more { margin-top: 6px; border: none; background: transparent; color: var(--accent); font-size: 12px; font-weight: 500; padding: 0; cursor: pointer; }
  .toggle-more:hover { text-decoration: underline; }

  /* Overview */
  .goal-card { background: var(--surface); border: 1px solid var(--border); border-radius: 10px; padding: 16px 18px; }
  .goal-top { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 8px; flex-wrap: wrap; }
  .eyebrow { font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.06em; color: var(--text-3); }
  .summary-strip { display: flex; gap: 18px; flex-wrap: wrap; margin-top: 12px; padding-top: 12px; border-top: 1px solid var(--border-subtle); font-family: var(--mono); font-size: 12px; color: var(--text-2); }
  .summary-strip strong { color: var(--text); font-weight: 600; }

  .section-head { display: flex; align-items: center; justify-content: space-between; margin-bottom: 8px; }
  .section-title { font-size: 12px; font-weight: 600; color: var(--text-2); }
  .workgroups { display: grid; grid-template-columns: repeat(auto-fill, minmax(320px, 1fr)); gap: 12px; }
  .wg-card { background: var(--surface); border: 1px solid var(--border); border-radius: 10px; padding: 14px 16px; display: flex; flex-direction: column; gap: 10px; }
  .wg-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
  .wg-title { font-weight: 600; font-size: 13.5px; font-family: var(--mono); }
  .wg-members { display: flex; flex-direction: column; gap: 6px; }
  .wg-member { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 6px 9px; border-radius: 6px; background: var(--surface-2); border: 1px solid var(--border-subtle); cursor: pointer; }
  .wg-member:hover { border-color: var(--accent); }
  .wg-m-left { display: flex; align-items: center; gap: 7px; flex-shrink: 0; }
  .wg-m-act { font-family: var(--mono); font-size: 11px; color: var(--text-2); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

  .timeline-rail { display: flex; gap: 12px; overflow-x: auto; padding-bottom: 6px; }
  .shot-card { flex: 0 0 240px; background: var(--surface); border: 1px solid var(--border); border-radius: 10px; overflow: hidden; cursor: pointer; transition: border-color 0.15s; }
  .shot-card:hover { border-color: var(--accent); }
  .shot-img { width: 100%; height: 140px; object-fit: cover; display: block; background: var(--bg); border-bottom: 1px solid var(--border-subtle); }
  .shot-meta { padding: 8px 10px; }
  .shot-name { font-family: var(--mono); font-size: 11.5px; font-weight: 600; display: block; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .shot-sub { font-family: var(--mono); font-size: 10.5px; color: var(--text-3); display: flex; justify-content: space-between; margin-top: 2px; }
  .milestone { background: var(--surface); border: 1px solid var(--border-subtle); border-left: 3px solid var(--green); border-radius: 6px; padding: 8px 12px; display: flex; gap: 10px; align-items: baseline; }

  /* Board */
  .toolbar { padding: 9px 20px; border-bottom: 1px solid var(--border-subtle); background: var(--surface); display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  .input, .select { background: var(--bg); border: 1px solid var(--border); border-radius: 6px; padding: 5px 9px; font-size: 12px; outline: none; }
  .input:focus, .select:focus, textarea:focus { border-color: var(--accent); }
  .feed-wrap { flex: 1; overflow-y: auto; padding: 14px 20px; }
  .feed { max-width: 920px; margin: 0 auto; display: flex; flex-direction: column; gap: 8px; }
  .msg { padding: 11px 14px; border-radius: 8px; background: var(--surface); border: 1px solid var(--border-subtle); border-left: 3px solid var(--border); }
  .msg.coord { border-left-color: var(--accent); }
  .msg.user { border-left-color: var(--violet); background: var(--violet-bg); }
  .msg.done { border-left-color: var(--green); }
  .msg.error { border-left-color: var(--red); background: var(--red-bg); }
  .msg-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 6px; flex-wrap: wrap; }
  .msg-meta { display: flex; align-items: center; gap: 7px; font-family: var(--mono); font-size: 12px; flex-wrap: wrap; }
  .seq { color: var(--text-3); font-weight: 600; }
  .chan-pill { font-size: 11px; color: var(--accent); background: var(--accent-bg); padding: 1px 6px; border-radius: 4px; }
  .kind-pill { font-family: var(--mono); font-size: 10.5px; padding: 1px 6px; border-radius: 4px; background: var(--surface-2); color: var(--text-2); }
  .kind-pill.report, .kind-pill.done, .kind-pill.test { color: var(--green); background: var(--green-bg); }
  .kind-pill.question, .kind-pill.answer { color: var(--amber); background: var(--amber-bg); }
  .kind-pill.error { color: var(--red); background: var(--red-bg); }
  .kind-pill.user, .kind-pill.brief { color: var(--accent); background: var(--accent-bg); }
  .reply-btn { opacity: 0; border: none; background: var(--surface-2); color: var(--text-2); font-size: 11px; padding: 2px 8px; border-radius: 5px; cursor: pointer; }
  .msg:hover .reply-btn { opacity: 1; }
  .reply-btn:hover { color: var(--text); background: var(--surface-3); }

  .composer { border-top: 1px solid var(--border); background: var(--surface); padding: 10px 20px; }
  .composer-inner { max-width: 920px; margin: 0 auto; display: flex; flex-direction: column; gap: 7px; }
  .composer-top { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
  .chip { font-family: var(--mono); font-size: 11px; padding: 2px 7px; border-radius: 5px; background: var(--surface-2); border: 1px solid var(--border-subtle); cursor: pointer; color: var(--text-2); }
  .chip:hover { color: var(--accent); border-color: var(--accent); }
  .composer-row { display: flex; gap: 8px; align-items: flex-end; }
  .composer textarea { flex: 1; background: var(--bg); border: 1px solid var(--border); border-radius: 8px; padding: 8px 10px; min-height: 38px; max-height: 120px; resize: vertical; font-family: var(--mono); font-size: 12.5px; outline: none; }

  /* Members (Clean single-pane inspector using left rail for switching) */
  .member-pills { display: flex; gap: 6px; flex-wrap: wrap; padding-bottom: 4px; }
  .m-pill { border: 1px solid var(--border); background: var(--surface); color: var(--text-2); padding: 5px 10px; border-radius: 999px; cursor: pointer; display: inline-flex; align-items: center; gap: 6px; font-family: var(--mono); font-size: 12px; }
  .m-pill:hover { border-color: var(--accent); color: var(--text); }
  .m-pill.active { background: var(--accent-bg); border-color: var(--accent); color: var(--accent); font-weight: 600; }
  .panel-card { background: var(--surface); border: 1px solid var(--border); border-radius: 10px; padding: 14px 16px; }
  .activity-row { display: flex; gap: 10px; padding: 4px 0; border-bottom: 1px solid var(--border-subtle); font-family: var(--mono); font-size: 12px; }
  .activity-row:last-child { border-bottom: none; }

  /* Graph & Replay */
  .graph-layout { flex: 1; display: grid; grid-template-rows: 1fr auto; overflow: hidden; }
  .graph-stage { background: var(--bg); position: relative; overflow: hidden; display: flex; align-items: center; justify-content: center; padding: 12px; }
  .graph-stage svg { width: 100%; height: 100%; max-width: 1040px; }
  .replay-dock { border-top: 1px solid var(--border); background: var(--surface); padding: 12px 20px; }
  .replay-inner { max-width: 920px; margin: 0 auto; display: flex; flex-direction: column; gap: 10px; max-height: 36vh; overflow-y: auto; }
  .replay-controls { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  .replay-controls input[type="range"] { flex: 1; min-width: 180px; accent-color: var(--accent); }

  .toast { position: fixed; right: 18px; bottom: 18px; background: var(--surface-2); border: 1px solid var(--accent); padding: 9px 14px; border-radius: 8px; font-size: 12px; box-shadow: var(--shadow); z-index: 90; }
  .toast.err { border-color: var(--red); color: var(--red); }
  .empty { text-align: center; padding: 48px 20px; color: var(--text-2); }
  .lightbox { position: fixed; inset: 0; background: rgba(0, 0, 0, 0.82); display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 12px; z-index: 100; padding: 24px; }
  .lightbox img { max-width: 90vw; max-height: 80vh; border-radius: 8px; border: 1px solid var(--border); }
  .lightbox-bar { display: flex; align-items: center; gap: 12px; color: #fff; font-family: var(--mono); font-size: 12px; }
  .mono { font-family: var(--mono); }
  .muted { color: var(--text-2); }

  @media (max-width: 900px) {
    .shell { grid-template-columns: 1fr; }
    .rail { display: none; }
  }
</style>
</head>
<body>
<div class="shell">
  <aside class="rail">
    <div class="rail-head">
      <div class="brand"><span class="brand-mark">◎</span> Swarm</div>
      <span id="connPill" class="live-pill"><span class="dot live"></span>Live</span>
    </div>
    <div class="rail-body" id="railBody"></div>
  </aside>

  <main class="main">
    <header class="header">
      <div class="header-left">
        <span id="swarmTitle" class="swarm-name">Loading…</span>
        <span id="statusBadge" class="status-badge">—</span>
      </div>
      <nav class="tabs" id="tabBar">
        <button class="tab active" data-tab="overview">Overview</button>
        <button class="tab" data-tab="board">Board</button>
        <button class="tab" data-tab="members">Members</button>
        <button class="tab" data-tab="graph">Graph</button>
      </nav>
      <div class="header-actions">
        <button id="themeBtn" class="btn icon" title="Toggle light/dark theme">◐</button>
        <button id="stopBtn" class="btn danger sm" style="display:none">Stop</button>
      </div>
    </header>
    <section class="workspace" id="workspace"></section>
  </main>
</div>

<div id="toast" class="toast" style="display:none"></div>
<div id="lightbox" class="lightbox" style="display:none"></div>

<script>
const TOKEN = ${safeToken};
const initialTab = ["overview", "board", "members", "graph"].includes(location.hash.slice(1)) ? location.hash.slice(1) : "overview";
const state = {
  snap: null,
  models: [],
  tab: initialTab,
  channel: "",
  memberFilter: "",
  kindFilter: "",
  search: "",
  autoFollow: true,
  selectedMember: "",
  expandedPosts: new Set(),
  expandedBriefs: new Set(),
  composeChannel: "main",
  composeText: "",
  cursor: -1,
  playing: false,
  playTimer: null,
  focusNode: "",
  lightboxIdx: -1,
};

const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const fmtMoney = (n) => !n ? "$0.00" : (n >= 0.01 ? "$" + n.toFixed(2) : "$" + n.toFixed(3));
const fmtNum = (n) => n >= 1e6 ? (n / 1e6).toFixed(1) + "m" : n >= 1e3 ? (n / 1e3).toFixed(1) + "k" : String(n || 0);
const fmtClock = (ts) => { const d = new Date(ts); return String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0"); };

function shortPath(text) {
  const cwd = state.snap?.meta?.cwd;
  if (!cwd) return String(text ?? "");
  return String(text ?? "").split(cwd + "/").join("").split(cwd).join(".");
}

function renderRich(rawText) {
  let s = esc(shortPath(rawText || "(empty)"));
  s = s.replace(/\`([^\`\\n]+)\`/g, "<code>$1</code>");
  s = s.replace(/\\*\\*([^\\*\\n]+)\\*\\*/g, "<strong>$1</strong>");
  s = s.replace(/\\[done\\]/gi, (m) => '<span class="hl-done">' + m + "</span>");
  s = s.replace(/\\[stall\\]/gi, (m) => '<span class="hl-stall">' + m + "</span>");
  s = s.replace(/(^|[\\s([{])(@[A-Za-z0-9_.-]+)/g, '$1<span class="hl-mention">$2</span>');
  s = s.replace(/(^|[\\s([{])(#[A-Za-z0-9_.-]+)/g, '$1<span class="hl-chan">$2</span>');
  return s;
}

function renderCollapsible(rawText, key, expandedSet, maxLines = 5) {
  const lines = String(rawText || "(empty)").split("\\n");
  const isLong = lines.length > maxLines || rawText.length > 480;
  const open = expandedSet.has(key);
  if (!isLong || open) {
    return '<div class="rich">' + renderRich(rawText) + '</div>' +
      (isLong ? '<button class="toggle-more" data-toggle="' + esc(key) + '">Show less</button>' : '');
  }
  const preview = lines.slice(0, maxLines).join("\\n").slice(0, 420);
  const more = Math.max(1, lines.length - maxLines);
  return '<div class="rich">' + renderRich(preview + "…") + '</div>' +
    '<button class="toggle-more" data-toggle="' + esc(key) + '">Expand (' + more + ' more lines)</button>';
}

let toastTimer;
function toast(msg, err = false) {
  const el = document.getElementById("toast");
  el.textContent = msg;
  el.className = "toast" + (err ? " err" : "");
  el.style.display = "block";
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.style.display = "none"; }, 3500);
}

async function apiPost(path, payload = {}) {
  const res = await fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Swarm-Token": TOKEN },
    body: JSON.stringify(payload),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || "Request failed");
  return data;
}

async function fetchModels() {
  try {
    const res = await fetch("/api/models");
    const data = await res.json();
    if (Array.isArray(data.models)) state.models = data.models;
  } catch {}
}

async function doNudge(name) {
  try { const r = await apiPost("/api/members/" + encodeURIComponent(name) + "/nudge"); toast("Woke @" + name + (r.post ? " (#" + r.post.seq + ")" : "")); }
  catch (e) { toast(e.message, true); }
}
async function doLand(name) {
  if (!confirm("Merge @" + name + "'s worktree branch into workspace?")) return;
  try { const r = await apiPost("/api/members/" + encodeURIComponent(name) + "/land"); toast(r.message || "Landed @" + name); }
  catch (e) { toast(e.message, true); }
}
async function doKill(name) {
  if (!confirm("Permanently kill @" + name + "?")) return;
  try { const r = await apiPost("/api/members/" + encodeURIComponent(name) + "/kill"); toast(r.message || "Killed @" + name); }
  catch (e) { toast(e.message, true); }
}
async function doSwitchModel(name) {
  const hint = state.models.length ? "\\nAvailable: " + state.models.slice(0, 8).join(", ") : "";
  const model = prompt("Switch @" + name + " to model (provider/model):" + hint);
  if (!model || !model.trim()) return;
  try { const r = await apiPost("/api/members/" + encodeURIComponent(name) + "/model", { model: model.trim() }); toast(r.message || "Switched model"); }
  catch (e) { toast(e.message, true); }
}
async function doStop() {
  if (!confirm("Stop the active swarm and park all workers?")) return;
  try { const r = await apiPost("/api/swarm/stop"); toast(r.message || "Swarm stopped"); }
  catch (e) { toast(e.message, true); }
}
async function doSend() {
  const text = state.composeText.trim();
  if (!text) return;
  try {
    const r = await apiPost("/api/post", { text, channel: state.composeChannel || "main", kind: "user" });
    state.composeText = "";
    const ta = document.getElementById("composeInput");
    if (ta) ta.value = "";
    toast("Posted #" + (r.post?.seq ?? ""));
  } catch (e) { toast(e.message, true); }
}

function openLightbox(idx) {
  const imgs = (state.snap?.artifacts || []).filter((a) => a.isImage && a.exists).slice().reverse();
  if (!imgs.length) return;
  state.lightboxIdx = Math.max(0, Math.min(idx, imgs.length - 1));
  const cur = imgs[state.lightboxIdx];
  const lb = document.getElementById("lightbox");
  lb.innerHTML =
    '<img src="/api/artifact?id=' + encodeURIComponent(cur.id) + '" alt="' + esc(cur.name) + '" />' +
    '<div class="lightbox-bar">' +
      '<button class="btn sm" id="lbPrev">← Prev</button>' +
      '<span>#' + cur.seq + ' · @' + esc(cur.from) + ' · ' + esc(cur.name) + ' (' + (state.lightboxIdx + 1) + '/' + imgs.length + ')</span>' +
      '<button class="btn sm" id="lbNext">Next →</button>' +
      '<button class="btn sm" id="lbClose">Close</button>' +
    '</div>';
  lb.style.display = "flex";
  document.getElementById("lbPrev").onclick = (e) => { e.stopPropagation(); openLightbox(state.lightboxIdx - 1); };
  document.getElementById("lbNext").onclick = (e) => { e.stopPropagation(); openLightbox(state.lightboxIdx + 1); };
  document.getElementById("lbClose").onclick = (e) => { e.stopPropagation(); lb.style.display = "none"; };
}

function renderRail(snap) {
  const el = document.getElementById("railBody");
  if (!snap || !snap.hasSwarm) {
    el.innerHTML = '<div class="empty">No active swarm.<br/>Run <code>/swarm &lt;task&gt;</code> in pi.</div>';
    return;
  }
  const b = snap.budget;
  const barCls = b.overBudget ? "over" : b.percent >= 80 ? "warn" : "";
  const chBtns = [
    '<button class="nav-btn ' + (!state.channel && state.tab === "board" ? "active" : "") + '" data-ch=""><span class="nav-left"><span class="nav-label">#all</span></span><span class="count-chip">' + snap.counts.posts + '</span></button>',
    ...snap.channels.map((c) =>
      '<button class="nav-btn ' + (state.channel === c.name && state.tab === "board" ? "active" : "") + '" data-ch="' + esc(c.name) + '"><span class="nav-left"><span class="nav-label">#' + esc(c.name) + '</span></span><span class="count-chip">' + c.postCount + '</span></button>'
    ),
  ].join("");
  const memBtns = snap.members.map((m) =>
    '<button class="nav-btn ' + (state.selectedMember === m.name && state.tab === "members" ? "active" : "") + '" data-mem="' + esc(m.name) + '" style="flex-direction:column;align-items:stretch;gap:2px">' +
      '<div style="display:flex;align-items:center;justify-content:space-between;gap:6px"><span class="nav-left"><span class="dot ' + esc(m.state) + '"></span><span class="nav-label">@' + esc(m.name) + '</span></span>' +
      '<span class="count-chip">' + esc(m.role === "worker" ? m.stateLabel : m.role) + '</span></div>' +
      '<div class="nav-sub">' + esc(shortPath(m.activityLabel)) + '</div>' +
    '</button>'
  ).join("");

  el.innerHTML =
    '<div class="budget-card">' +
      '<div class="kv"><span>Budget</span><span>' + b.percent + '%</span></div>' +
      '<div class="progress-track"><div class="progress-bar ' + barCls + '" style="width:' + b.percent + '%"></div></div>' +
      '<div class="kv"><span>' + esc(b.elapsedLabel) + ' / ' + esc(b.budgetLabel) + '</span><span>' + fmtMoney(snap.usage.cost) + '</span></div>' +
    '</div>' +
    '<div><div class="rail-section-label"><span>Channels</span><span>' + snap.channels.length + '</span></div>' + chBtns + '</div>' +
    '<div><div class="rail-section-label"><span>Roster</span><span>' + snap.counts.working + '/' + snap.counts.total + '</span></div>' + (memBtns || '<div class="muted" style="padding:4px 8px">No members</div>') + '</div>';

  el.querySelectorAll("[data-ch]").forEach((btn) => {
    btn.onclick = () => { state.channel = btn.dataset.ch || ""; state.composeChannel = state.channel || "main"; state.tab = "board"; render(); };
  });
  el.querySelectorAll("[data-mem]").forEach((btn) => {
    btn.onclick = () => { state.selectedMember = btn.dataset.mem || ""; state.tab = "members"; render(); };
  });
}

function renderOverview(snap) {
  const groups = snap.groups.length
    ? snap.groups.map((g) => ({ label: g.label, topic: g.topic, members: snap.members.filter((m) => g.members.includes(m.name)) }))
    : [{ label: "#main · All Workers", topic: "Shared workspace", members: snap.members }];
  const shots = snap.artifacts.filter((a) => a.isImage && a.exists).slice().reverse();
  const milestones = snap.posts.filter((p) => p.isDone).slice(-6).reverse();

  return '<div class="scroll"><div class="container">' +
    '<div class="goal-card">' +
      '<div class="goal-top"><span class="eyebrow">Swarm Goal</span><span class="mono muted">' + esc(snap.meta.model || "default model") + '</span></div>' +
      '<div class="rich">' + renderRich(snap.meta.task) + '</div>' +
      (snap.meta.summary ? '<div class="rich" style="margin-top:10px;padding-top:10px;border-top:1px solid var(--border-subtle);color:var(--green)">✓ ' + esc(snap.meta.summary) + '</div>' : '') +
      '<div class="summary-strip">' +
        '<span><strong>' + snap.counts.working + '</strong> working</span>' +
        '<span><strong>' + snap.counts.parked + '</strong> waiting</span>' +
        '<span><strong>#' + snap.counts.posts + '</strong> posts</span>' +
        '<span><strong>' + snap.counts.doneMilestones + '</strong> done</span>' +
        '<span><strong>' + fmtMoney(snap.usage.cost) + '</strong> (↑' + fmtNum(snap.usage.input) + ' ↓' + fmtNum(snap.usage.output) + ')</span>' +
      '</div>' +
    '</div>' +

    '<div><div class="section-head"><span class="section-title">Groups of Work</span><span class="mono muted">' + groups.length + ' group(s)</span></div>' +
    '<div class="workgroups">' + groups.map((g) => {
      const doneCount = g.members.filter((m) => m.doneSeq !== undefined).length;
      const workingCount = g.members.filter((m) => m.state === "working").length;
      return '<div class="wg-card">' +
        '<div class="wg-head"><span class="wg-title">' + esc(g.label) + '</span><span class="count-chip">' + (workingCount ? workingCount + ' working · ' : '') + doneCount + '/' + g.members.length + ' done</span></div>' +
        (g.topic ? '<div class="muted" style="font-size:12px">' + esc(g.topic) + '</div>' : '') +
        '<div class="wg-members">' + (g.members.length ? g.members.map((m) =>
          '<div class="wg-member" data-inspect="' + esc(m.name) + '">' +
            '<div class="wg-m-left"><span class="dot ' + esc(m.state) + '"></span><span class="mono" style="font-weight:600">@' + esc(m.name) + '</span>' + (m.doneSeq ? '<span style="color:var(--green);font-size:11px">✓</span>' : '') + '</div>' +
            '<span class="wg-m-act">' + esc(shortPath(m.activityLabel)) + '</span>' +
          '</div>'
        ).join("") : '<div class="muted">No members assigned</div>') + '</div>' +
      '</div>';
    }).join("") + '</div></div>' +

    (shots.length ? (
      '<div><div class="section-head"><span class="section-title">Screenshot &amp; Artifact Timeline</span><span class="mono muted">' + shots.length + ' captured</span></div>' +
      '<div class="timeline-rail">' + shots.map((a, idx) =>
        '<div class="shot-card" data-shot="' + idx + '">' +
          '<img class="shot-img" src="/api/artifact?id=' + encodeURIComponent(a.id) + '" alt="' + esc(a.name) + '" />' +
          '<div class="shot-meta"><span class="shot-name">' + esc(a.name) + '</span><div class="shot-sub"><span>#' + a.seq + ' @' + esc(a.from) + '</span><span>' + fmtClock(a.ts) + '</span></div></div>' +
        '</div>'
      ).join("") + '</div></div>'
    ) : '') +

    (milestones.length ? (
      '<div><div class="section-head"><span class="section-title">Completed Milestones</span></div><div style="display:flex;flex-direction:column;gap:6px">' + milestones.map((p) =>
        '<div class="milestone"><span class="mono" style="color:var(--green);font-weight:600">#' + p.seq + ' @' + esc(p.from) + '</span><span style="font-size:12.5px">' + esc((p.text.split("\\n")[0] || "").slice(0, 160)) + '</span></div>'
      ).join("") + '</div></div>'
    ) : '') +
  '</div></div>';
}

function renderBoard(snap) {
  const posts = snap.posts.filter((p) => {
    if (state.channel && p.channel.toLowerCase() !== state.channel.toLowerCase()) return false;
    if (state.memberFilter) {
      const n = state.memberFilter.toLowerCase();
      if (p.from.toLowerCase() !== n && !p.to.some((t) => t.toLowerCase() === n)) return false;
    }
    if (state.kindFilter && p.kind !== state.kindFilter) return false;
    if (state.search) {
      const q = state.search.toLowerCase();
      if (!p.text.toLowerCase().includes(q) && !p.from.toLowerCase().includes(q)) return false;
    }
    return true;
  });

  const mOpts = ['<option value="">All members</option>', '<option value="coordinator"' + (state.memberFilter === "coordinator" ? " selected" : "") + '>@coordinator</option>', '<option value="user"' + (state.memberFilter === "user" ? " selected" : "") + '>@user</option>']
    .concat(snap.members.map((m) => '<option value="' + esc(m.name) + '"' + (state.memberFilter === m.name ? " selected" : "") + '>@' + esc(m.name) + '</option>')).join("");
  const kinds = ["", "task", "brief", "report", "question", "answer", "diff", "test", "status", "done", "user", "error", "monitor"];
  const kOpts = kinds.map((k) => '<option value="' + k + '"' + (state.kindFilter === k ? " selected" : "") + '>' + (k || "All kinds") + '</option>').join("");
  const cOpts = snap.channels.map((c) => '<option value="' + esc(c.name) + '"' + (state.composeChannel === c.name ? " selected" : "") + '>#' + esc(c.name) + '</option>').join("");
  const chips = snap.members.filter((m) => m.state !== "killed").map((m) => '<button class="chip" data-mention="@' + esc(m.name) + '">@' + esc(m.name) + '</button>').join("");

  const imgsChrono = snap.artifacts.filter((a) => a.isImage && a.exists).slice().reverse();
  const feedHtml = posts.length
    ? posts.map((p) => {
        const cls = p.kind === "error" ? "error" : p.isDone ? "done" : p.from === "user" ? "user" : p.from === "coordinator" ? "coord" : "";
        const to = p.to.length ? p.to.map((t) => "@" + esc(t)).join(" ") : '<span class="muted">nobody</span>';
        const imgs = (p.artifacts || []).map((r) => imgsChrono.findIndex((a) => a.rawPath === r)).filter((i) => i >= 0);
        const maxLines = p.kind === "brief" ? 4 : 6;
        return '<article class="msg ' + cls + '">' +
          '<div class="msg-head">' +
            '<div class="msg-meta"><span class="seq">#' + p.seq + '</span>' +
              (p.channel !== "main" ? '<span class="chan-pill">#' + esc(p.channel) + '</span>' : '') +
              '<strong>@' + esc(p.from) + '</strong><span class="muted">→</span><span>' + to + '</span>' +
              '<span class="kind-pill ' + esc(p.kind) + '">' + esc(p.kind) + '</span>' +
            '</div>' +
            '<div style="display:flex;align-items:center;gap:8px">' +
              '<button class="reply-btn" data-reply="@' + esc(p.from) + '" data-rchan="' + esc(p.channel) + '">Reply</button>' +
              '<span class="mono muted" style="font-size:11px">' + fmtClock(p.ts) + '</span>' +
            '</div>' +
          '</div>' +
          renderCollapsible(p.text, "p:" + p.seq, state.expandedPosts, maxLines) +
          (imgs.length ? '<div style="display:flex;gap:8px;margin-top:8px;flex-wrap:wrap">' + imgs.map((idx) =>
            '<img src="/api/artifact?id=' + encodeURIComponent(imgsChrono[idx].id) + '" data-shot="' + idx + '" style="height:84px;border-radius:6px;border:1px solid var(--border);cursor:pointer" />'
          ).join("") + '</div>' : '') +
        '</article>';
      }).join("")
    : '<div class="empty">No posts match the current filter.</div>';

  return '<div class="toolbar">' +
      '<select id="fltMember" class="select">' + mOpts + '</select>' +
      '<select id="fltKind" class="select">' + kOpts + '</select>' +
      '<input id="fltSearch" class="input" placeholder="Filter messages…" value="' + esc(state.search) + '" style="flex:1;min-width:160px;max-width:300px" />' +
      '<label style="display:inline-flex;align-items:center;gap:5px;color:var(--text-2);cursor:pointer"><input type="checkbox" id="fltFollow" ' + (state.autoFollow ? "checked" : "") + '/> Follow</label>' +
    '</div>' +
    '<div class="feed-wrap" id="boardFeed"><div class="feed">' + feedHtml + '</div></div>' +
    '<div class="composer"><div class="composer-inner">' +
      '<div class="composer-top"><select id="composeChan" class="select">' + cOpts + '</select><span class="muted" style="font-size:11px">Mention:</span>' + chips + '</div>' +
      '<div class="composer-row"><textarea id="composeInput" placeholder="Post to board as @user (mention @name to wake; Ctrl/Cmd+Enter to send)…">' + esc(state.composeText) + '</textarea><button id="sendBtn" class="btn primary">Post</button></div>' +
    '</div></div>';
}

function renderMembers(snap) {
  if (!snap.members.length) return '<div class="empty">No members in this swarm yet.</div>';
  if (!state.selectedMember || !snap.members.some((m) => m.name === state.selectedMember)) state.selectedMember = snap.members[0].name;
  const sel = snap.members.find((m) => m.name === state.selectedMember) || snap.members[0];
  const posts = snap.posts.filter((p) => p.from.toLowerCase() === sel.name.toLowerCase()).slice(-8).reverse();

  return '<div class="scroll"><div class="container">' +
    '<div class="member-pills">' + snap.members.map((m) =>
      '<button class="m-pill ' + (m.name === sel.name ? "active" : "") + '" data-selmem="' + esc(m.name) + '"><span class="dot ' + esc(m.state) + '"></span>@' + esc(m.name) + '</button>'
    ).join("") + '</div>' +

    '<div class="panel-card">' +
      '<div class="wg-head" style="flex-wrap:wrap;gap:10px">' +
        '<div style="display:flex;align-items:center;gap:9px"><span class="dot ' + esc(sel.state) + '"></span><h2 class="mono" style="margin:0;font-size:16px">@' + esc(sel.name) + '</h2><span class="count-chip">' + esc(sel.role) + '</span><span class="count-chip">' + esc(sel.stateLabel) + '</span></div>' +
        '<div style="display:flex;gap:6px;flex-wrap:wrap">' +
          '<button class="btn sm" data-filterboard="' + esc(sel.name) + '">Posts</button>' +
          (sel.state !== "killed" ? '<button class="btn sm" data-nudge="' + esc(sel.name) + '">Wake</button>' : '') +
          (sel.state === "waiting" || sel.state === "stopped" ? '<button class="btn sm" data-model="' + esc(sel.name) + '">Switch Model</button>' : '') +
          (sel.worktree ? '<button class="btn sm primary" data-land="' + esc(sel.name) + '">Land Branch</button>' : '') +
          (sel.state !== "killed" ? '<button class="btn sm danger" data-kill="' + esc(sel.name) + '">Kill</button>' : '') +
        '</div>' +
      '</div>' +
      '<div class="summary-strip">' +
        '<span>Model <strong>' + esc(sel.model || snap.meta.model || "default") + '</strong></span>' +
        '<span>Channels <strong>' + sel.channels.map((c) => "#" + esc(c)).join(" ") + '</strong></span>' +
        '<span>Tokens <strong>↑' + fmtNum(sel.usage.input) + ' ↓' + fmtNum(sel.usage.output) + '</strong></span>' +
        '<span>Cost <strong>' + fmtMoney(sel.usage.cost) + '</strong> · ' + sel.runs + ' runs</span>' +
      '</div>' +
      (sel.branch ? '<div class="mono" style="margin-top:10px;font-size:12px;color:var(--accent)">⎇ ' + esc(sel.branch) + (sel.worktree ? ' <span class="muted">(' + esc(shortPath(sel.worktree)) + ')</span>' : ' <span class="muted">(landed)</span>') + '</div>' : '') +
      (sel.error ? '<div style="margin-top:10px;padding:8px 10px;border-radius:6px;background:var(--red-bg);color:var(--red);font-family:var(--mono);font-size:12px">Error: ' + esc(sel.error) + '</div>' : '') +
    '</div>' +

    '<div class="panel-card">' +
      '<div class="section-head"><span class="section-title">Recent Activity</span><span class="mono muted">' + esc(shortPath(sel.activityLabel)) + '</span></div>' +
      (sel.recentEvents.length
        ? sel.recentEvents.slice().reverse().map((e) => '<div class="activity-row"><span class="muted">' + fmtClock(e.ts) + '</span><span>' + esc(shortPath(e.label)) + '</span></div>').join("")
        : '<div class="muted">No tool activity recorded yet.</div>') +
    '</div>' +

    '<div class="panel-card">' +
      '<div class="section-head"><span class="section-title">Brief</span></div>' +
      renderCollapsible(sel.brief, "b:" + sel.name, state.expandedBriefs, 6) +
    '</div>' +

    '<div><div class="section-head"><span class="section-title">Latest Posts (' + posts.length + ')</span></div>' +
    (posts.length ? '<div style="display:flex;flex-direction:column;gap:8px">' + posts.map((p) =>
      '<article class="msg"><div class="msg-head"><div class="msg-meta"><span class="seq">#' + p.seq + '</span><span class="kind-pill ' + esc(p.kind) + '">' + esc(p.kind) + '</span></div><span class="mono muted" style="font-size:11px">' + fmtClock(p.ts) + '</span></div>' +
      renderCollapsible(p.text, "mp:" + p.seq, state.expandedPosts, 5) + '</article>'
    ).join("") + '</div>' : '<div class="muted">No posts from @' + esc(sel.name) + ' yet.</div>') + '</div>' +
  '</div></div>';
}

function intersectPill(cx, cy, hw, hh, tx, ty) {
  const dx = tx - cx, dy = ty - cy;
  if (!dx && !dy) return { x: cx, y: cy };
  const pad = 5;
  const rx = hw + pad, ry = hh + pad;
  const s = Math.min(Math.abs(rx / (dx || 1e-6)), Math.abs(ry / (dy || 1e-6)));
  return { x: cx + dx * s, y: cy + dy * s };
}

function renderGraphSvg(snap, cursor) {
  const posts = cursor < 0 ? snap.posts : snap.posts.slice(0, cursor);
  const nodes = [{ id: "coordinator", state: "active", role: "coordinator" }].concat(snap.members.map((m) => ({ id: m.name, state: m.state, role: m.role })));
  const edgeMap = new Map();
  for (const p of posts) {
    const targets = p.to.length ? p.to : (p.from === "coordinator" ? [] : ["coordinator"]);
    for (const t of targets) {
      if (t.toLowerCase() === p.from.toLowerCase()) continue;
      const k = p.from + "\\0" + t;
      const cur = edgeMap.get(k);
      if (cur) { cur.count++; cur.lastSeq = p.seq; }
      else edgeMap.set(k, { from: p.from, to: t, count: 1, lastSeq: p.seq });
    }
  }
  const edges = [...edgeMap.values()];
  const W = 920, H = 440, cx = W / 2, cy = H / 2;
  const pos = new Map();
  const dims = new Map();
  const setNode = (id, x, y) => {
    const w = Math.max(96, (id.length + 3) * 8.2);
    pos.set(id, { x, y });
    dims.set(id, { hw: w / 2, hh: 16 });
  };
  setNode("coordinator", cx, cy);
  const others = nodes.slice(1);
  const rx = Math.min(340, Math.max(210, others.length * 46));
  const ry = Math.min(168, Math.max(125, others.length * 24));
  others.forEach((n, i) => {
    const a = (Math.PI * 2 * i) / Math.max(1, others.length) - Math.PI / 2;
    setNode(n.id, cx + Math.cos(a) * rx, cy + Math.sin(a) * ry);
  });

  const activePost = cursor > 0 ? snap.posts[cursor - 1] : null;
  const edgeSvg = edges.map((e) => {
    const a = pos.get(e.from), b = pos.get(e.to);
    const da = dims.get(e.from), db = dims.get(e.to);
    if (!a || !b || !da || !db) return "";
    const dx = b.x - a.x, dy = b.y - a.y, len = Math.hypot(dx, dy) || 1;
    const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;

    // Smart curve: keep outer-ring chords bowing AWAY from center coordinator, and split bidirectional pairs.
    const isOuterChord = e.from !== "coordinator" && e.to !== "coordinator";
    const hasReverse = edgeMap.has(e.to + "\\0" + e.from);
    let qx = mx, qy = my;
    if (isOuterChord) {
      const outX = mx - cx, outY = my - cy;
      const outLen = Math.hypot(outX, outY) || 1;
      // If chord passes near center, bow outward strongly around coordinator
      const distCenter = Math.abs((b.y - a.y) * cx - (b.x - a.x) * cy + b.x * a.y - b.y * a.x) / len;
      const push = distCenter < 75 ? 115 : 46;
      const nx = outLen > 12 ? outX / outLen : -dy / len;
      const ny = outLen > 12 ? outY / outLen : dx / len;
      qx = mx + nx * push;
      qy = my + ny * push;
    } else if (hasReverse) {
      qx = mx + (-dy / len) * 32;
      qy = my + (dx / len) * 32;
    } else {
      qx = mx + (-dy / len) * 14;
      qy = my + (dx / len) * 14;
    }

    const start = intersectPill(a.x, a.y, da.hw, da.hh, qx, qy);
    const end = intersectPill(b.x, b.y, db.hw, db.hh, qx, qy);
    // Point on quadratic curve at t=0.5 (or slightly offset for bidirectional pairs)
    const t = hasReverse ? 0.42 : 0.5;
    const lx = (1 - t) * (1 - t) * start.x + 2 * (1 - t) * t * qx + t * t * end.x;
    const ly = (1 - t) * (1 - t) * start.y + 2 * (1 - t) * t * qy + t * t * end.y;

    const isFocus = state.focusNode && (e.from === state.focusNode || e.to === state.focusNode);
    const isNow = activePost && activePost.from === e.from && (activePost.to.includes(e.to) || (!activePost.to.length && e.to === "coordinator"));
    const stroke = isNow ? "var(--accent)" : isFocus ? "var(--violet)" : "#485266";
    const marker = isNow ? "url(#arr-hi)" : "url(#arr)";
    const op = state.focusNode && !isFocus ? 0.14 : (isNow ? 1 : 0.78);

    return '<g opacity="' + op + '">' +
      '<path d="M' + start.x.toFixed(1) + ',' + start.y.toFixed(1) + ' Q' + qx.toFixed(1) + ',' + qy.toFixed(1) + ' ' + end.x.toFixed(1) + ',' + end.y.toFixed(1) + '" fill="none" stroke="' + stroke + '" stroke-width="' + Math.min(3, 1.3 + e.count * 0.35) + '" marker-end="' + marker + '" />' +
      '<rect x="' + (lx - 10).toFixed(1) + '" y="' + (ly - 8.5).toFixed(1) + '" width="20" height="17" rx="8.5" fill="var(--surface)" stroke="' + stroke + '" stroke-width="1" />' +
      '<text x="' + lx.toFixed(1) + '" y="' + (ly + 3.5).toFixed(1) + '" text-anchor="middle" fill="var(--text)" font-size="10" font-family="monospace">' + e.count + '</text>' +
    '</g>';
  }).join("");

  const dotColor = (n) => n.id === "coordinator" ? "var(--accent)" : n.state === "working" ? "var(--green)" : n.state === "stopped" ? "var(--amber)" : n.state === "killed" ? "var(--red)" : "var(--text-3)";
  const nodeSvg = nodes.map((n) => {
    const p = pos.get(n.id), d = dims.get(n.id);
    const active = state.focusNode === n.id;
    return '<g class="g-node" data-node="' + esc(n.id) + '" style="cursor:pointer">' +
      '<rect x="' + (p.x - d.hw).toFixed(1) + '" y="' + (p.y - d.hh).toFixed(1) + '" width="' + (d.hw * 2).toFixed(1) + '" height="' + (d.hh * 2).toFixed(1) + '" rx="16" fill="var(--surface)" stroke="' + (active ? "var(--accent)" : dotColor(n)) + '" stroke-width="' + (active ? 2.2 : 1.3) + '" />' +
      '<circle cx="' + (p.x - d.hw + 13).toFixed(1) + '" cy="' + p.y.toFixed(1) + '" r="3.5" fill="' + dotColor(n) + '" />' +
      '<text x="' + (p.x + 6).toFixed(1) + '" y="' + (p.y + 4).toFixed(1) + '" text-anchor="middle" fill="var(--text)" font-size="11.5" font-family="monospace" font-weight="600">@' + esc(n.id) + '</text>' +
    '</g>';
  }).join("");

  return '<svg viewBox="0 0 ' + W + ' ' + H + '">' +
    '<defs>' +
      '<marker id="arr" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto"><path d="M 1 1.5 L 9 5 L 1 8.5 z" fill="#64748b" /></marker>' +
      '<marker id="arr-hi" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto"><path d="M 1 1.5 L 9 5 L 1 8.5 z" fill="var(--accent)" /></marker>' +
    '</defs>' + edgeSvg + nodeSvg + '</svg>';
}

function renderGraph(snap) {
  const total = snap.posts.length;
  const cursor = state.cursor < 0 ? total : Math.min(state.cursor, total);
  const p = cursor > 0 ? snap.posts[cursor - 1] : null;
  return '<div class="graph-layout">' +
    '<div class="graph-stage">' + renderGraphSvg(snap, state.cursor) + '</div>' +
    '<div class="replay-dock"><div class="replay-inner">' +
      '<div class="replay-controls">' +
        '<button class="btn sm" id="rpPrev">◀</button>' +
        '<button class="btn sm primary" id="rpPlay">' + (state.playing ? "Pause" : "Play") + '</button>' +
        '<button class="btn sm" id="rpNext">▶</button>' +
        '<input type="range" id="rpRange" min="0" max="' + total + '" value="' + cursor + '" />' +
        '<span class="mono muted">' + (state.cursor < 0 ? "LIVE (#" + total + ")" : "REPLAY #" + cursor + "/" + total) + '</span>' +
        '<button class="btn sm" id="rpLive">Live</button>' +
      '</div>' +
      (p ? '<div class="msg"><div class="msg-head"><div class="msg-meta"><span class="seq">#' + p.seq + '</span><span class="chan-pill">#' + esc(p.channel) + '</span><strong>@' + esc(p.from) + '</strong><span class="muted">→</span><span>' + (p.to.length ? p.to.map((t) => "@" + esc(t)).join(" ") : "nobody") + '</span><span class="kind-pill ' + esc(p.kind) + '">' + esc(p.kind) + '</span></div></div>' + renderCollapsible(p.text, "rp:" + p.seq, state.expandedPosts, 4) + '</div>'
         : '<div class="muted">Drag the scrubber or press Play to replay the swarm message graph step by step.</div>') +
    '</div></div>' +
  '</div>';
}

function render() {
  const snap = state.snap;
  const titleEl = document.getElementById("swarmTitle");
  const statusEl = document.getElementById("statusBadge");
  const stopBtn = document.getElementById("stopBtn");
  const ws = document.getElementById("workspace");

  document.querySelectorAll("#tabBar .tab").forEach((t) => t.classList.toggle("active", t.dataset.tab === state.tab));
  renderRail(snap);

  if (!snap || !snap.hasSwarm) {
    titleEl.textContent = "No active swarm";
    statusEl.textContent = "idle";
    statusEl.className = "status-badge stopped";
    stopBtn.style.display = "none";
    ws.innerHTML = '<div class="empty"><h2>No swarm in this session</h2><p>Start one in pi with <code>/swarm &lt;task&gt;</code> — this dashboard updates live.</p></div>';
    return;
  }

  titleEl.textContent = snap.meta.title;
  statusEl.textContent = snap.meta.status === "active" ? (snap.counts.working + " working · " + snap.counts.parked + " waiting") : snap.meta.status;
  statusEl.className = "status-badge " + snap.meta.status;
  stopBtn.style.display = snap.meta.status === "active" ? "inline-flex" : "none";

  const prevCompose = document.getElementById("composeInput");
  const hadFocus = prevCompose && document.activeElement === prevCompose;
  if (prevCompose) state.composeText = prevCompose.value;

  if (state.tab === "overview") ws.innerHTML = renderOverview(snap);
  else if (state.tab === "board") ws.innerHTML = renderBoard(snap);
  else if (state.tab === "members") ws.innerHTML = renderMembers(snap);
  else ws.innerHTML = renderGraph(snap);

  ws.querySelectorAll("[data-inspect]").forEach((el) => { el.onclick = () => { state.selectedMember = el.dataset.inspect; state.tab = "members"; render(); }; });
  ws.querySelectorAll("[data-selmem]").forEach((el) => { el.onclick = () => { state.selectedMember = el.dataset.selmem; render(); }; });
  ws.querySelectorAll("[data-filterboard]").forEach((el) => { el.onclick = () => { state.memberFilter = el.dataset.filterboard; state.tab = "board"; render(); }; });
  ws.querySelectorAll("[data-nudge]").forEach((el) => { el.onclick = () => doNudge(el.dataset.nudge); });
  ws.querySelectorAll("[data-model]").forEach((el) => { el.onclick = () => doSwitchModel(el.dataset.model); });
  ws.querySelectorAll("[data-land]").forEach((el) => { el.onclick = () => doLand(el.dataset.land); });
  ws.querySelectorAll("[data-kill]").forEach((el) => { el.onclick = () => doKill(el.dataset.kill); });
  ws.querySelectorAll("[data-shot]").forEach((el) => { el.onclick = () => openLightbox(Number(el.dataset.shot)); });
  ws.querySelectorAll("[data-toggle]").forEach((btn) => {
    btn.onclick = () => {
      const k = btn.dataset.toggle;
      const set = k.startsWith("b:") ? state.expandedBriefs : state.expandedPosts;
      if (set.has(k)) set.delete(k); else set.add(k);
      render();
    };
  });

  if (state.tab === "board") {
    const feed = document.getElementById("boardFeed");
    if (feed && state.autoFollow) feed.scrollTop = feed.scrollHeight;
    document.getElementById("fltMember").onchange = (e) => { state.memberFilter = e.target.value; render(); };
    document.getElementById("fltKind").onchange = (e) => { state.kindFilter = e.target.value; render(); };
    document.getElementById("fltSearch").oninput = (e) => { state.search = e.target.value; render(); };
    document.getElementById("fltFollow").onchange = (e) => { state.autoFollow = e.target.checked; render(); };
    document.getElementById("composeChan").onchange = (e) => { state.composeChannel = e.target.value; };
    const ta = document.getElementById("composeInput");
    ta.oninput = (e) => { state.composeText = e.target.value; };
    ta.onkeydown = (e) => { if ((e.metaKey || e.ctrlKey) && e.key === "Enter") { e.preventDefault(); doSend(); } };
    if (hadFocus) { ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); }
    document.getElementById("sendBtn").onclick = doSend;
    ws.querySelectorAll("[data-mention]").forEach((c) => {
      c.onclick = () => { state.composeText = (state.composeText ? state.composeText.trimEnd() + " " : "") + c.dataset.mention + " "; ta.value = state.composeText; ta.focus(); };
    });
    ws.querySelectorAll("[data-reply]").forEach((b) => {
      b.onclick = () => {
        state.composeChannel = b.dataset.rchan || "main";
        state.composeText = b.dataset.reply + " ";
        render();
        const box = document.getElementById("composeInput");
        if (box) { box.focus(); box.setSelectionRange(box.value.length, box.value.length); }
      };
    });
  }

  if (state.tab === "graph") {
    const total = snap.posts.length;
    ws.querySelectorAll(".g-node").forEach((g) => { g.onclick = () => { state.focusNode = state.focusNode === g.dataset.node ? "" : g.dataset.node; render(); }; });
    const stopPlay = () => { state.playing = false; clearInterval(state.playTimer); state.playTimer = null; };
    document.getElementById("rpPrev").onclick = () => { stopPlay(); state.cursor = Math.max(0, (state.cursor < 0 ? total : state.cursor) - 1); render(); };
    document.getElementById("rpNext").onclick = () => { stopPlay(); state.cursor = Math.min(total, (state.cursor < 0 ? total : state.cursor) + 1); render(); };
    document.getElementById("rpLive").onclick = () => { stopPlay(); state.cursor = -1; render(); };
    document.getElementById("rpRange").oninput = (e) => { stopPlay(); state.cursor = Number(e.target.value); render(); };
    document.getElementById("rpPlay").onclick = () => {
      if (state.playing) { stopPlay(); render(); return; }
      state.playing = true;
      if (state.cursor < 0 || state.cursor >= total) state.cursor = 0;
      state.playTimer = setInterval(() => {
        const max = state.snap?.posts.length ?? 0;
        if (state.cursor >= max) { stopPlay(); render(); return; }
        state.cursor += 1;
        render();
      }, 650);
      render();
    };
  }
}

document.querySelectorAll("#tabBar .tab").forEach((b) => { b.onclick = () => { state.tab = b.dataset.tab; render(); }; });
document.getElementById("stopBtn").onclick = doStop;
document.getElementById("themeBtn").onclick = () => {
  const cur = document.documentElement.getAttribute("data-theme") === "light" ? "dark" : "light";
  document.documentElement.setAttribute("data-theme", cur);
};
document.getElementById("lightbox").onclick = (e) => { if (e.target === e.currentTarget) e.currentTarget.style.display = "none"; };

function connect() {
  const pill = document.getElementById("connPill");
  const es = new EventSource("/api/events");
  es.addEventListener("snapshot", (ev) => {
    try { state.snap = JSON.parse(ev.data); pill.innerHTML = '<span class="dot live"></span>Live'; render(); } catch {}
  });
  es.onerror = () => { pill.innerHTML = '<span class="dot err"></span>Offline'; };
}

fetchModels();
connect();
</script>
</body>
</html>`;
}
