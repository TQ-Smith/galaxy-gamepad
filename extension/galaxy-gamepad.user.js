// ==UserScript==
// @name         Galaxy Gamepad
// @namespace    galaxy-gamepad
// @version      0.1.0
// @description  Operate the Galaxy web interface with a game controller.
// @match        https://usegalaxy.org/*
// @match        https://galaxy-main.usegalaxy.org/*
// @run-at       document-idle
// @grant        none
// ==/UserScript==

/* Galaxy Gamepad — drives the real Galaxy page.
 *
 * This is an in-page layer, not a replacement interface: it moves focus over
 * the elements Galaxy already renders, clicks them, and reads job state from
 * Galaxy's own API using the session you are already logged into (no API key).
 *
 * The known weakness of in-page automation is DOM drift. Three things contain
 * it: every target is addressed through one SELECTORS table (so a Galaxy
 * release is a one-table edit), every entry carries fallbacks, and the
 * built-in selector doctor (View button, twice) reports which targets
 * resolved on the page in front of you.
 *
 * Selector evidence: the `data-description` attributes used below were taken
 * from the live analysis.bundled.js served by galaxy-main.usegalaxy.org, which
 * defines 249 distinct values. They are the most stable handles the client
 * offers — they exist specifically to be addressed from outside.
 */
'use strict';

(function () {
if (window.__galaxyGamepad) return;
window.__galaxyGamepad = true;

// ---------------------------------------------------------------- selectors
// Each logical target is a list of candidates tried in order. First match wins.
const SELECTORS = {
  // regions
  activityBar:    ['[data-description="activity bar"]', '#activity-bar', 'nav.activity-bar'],
  toolPanel:      ['[data-description="panel toolbox"]', '#tool-panel', '.tool-panel',
                   '[data-description="tool panel"]', '#left', 'aside'],
  centerPanel:    ['#center', '#center-panel', 'main', '[role="main"]', '#main'],
  historyPanel:   ['[data-description="history panel"]', '#right', '.history-index',
                   '#current-history-panel'],
  // navigable items — only where a panel has a meaningful unit of its own
  historyItems:   ['[data-hid]', '.content-item', '[data-description="content item header info"]'],
  // actions
  runTool:        ['[data-description="run tool button"]', 'button#execute', '#execute'],
  executeWorkflow:['[data-description="execute workflow button"]'],
  historyOptions: ['[data-description="history options"]', '[data-description="history action menu"]'],
  newHistory:     ['[data-description="create new history"]'],
  switchHistory:  ['[data-description="switch to another history"]',
                   '[data-description="switch to history button"]'],
  upload:         ['[data-description="upload"]'],
  toolSearch:     ['[data-description="panel toolbox"] input[type="text"]',
                   'input#tool-search-query', 'input[placeholder*="search" i]'],
  datasetHid:     ['[data-description="dataset hid"]'],
  datasetDownload:['[data-description="dataset download"]'],
  jobInfo:        ['[data-description="job information modal"]', '[data-description="job link"]',
                   '[data-description="singular job link"]'],
  hideOption:     ['[data-description="hide option"]'],
  deleteOption:   ['[data-description="delete option"]'],
  addTags:        ['[data-description="add tags"]'],
  editDetails:    ['[data-description="edit details"]'],
  invocationState:['[data-description="workflow invocation state"]'],
  showHidden:     ['[data-description="include hidden items button"]'],
  showDeleted:    ['[data-description="include deleted items button"]'],
};

const REGIONS = [
  { key: 'history',  label: 'History',  root: 'historyPanel', prefer: 'historyItems' },
  { key: 'center',   label: 'Center',   root: 'centerPanel' },
  { key: 'tools',    label: 'Tools',    root: 'toolPanel' },
  { key: 'activity', label: 'Activity', root: 'activityBar' },
  { key: 'page',     label: 'Page',     root: null },      // whole document: always works
];

// Anything a person could click or type into. Scanning for these beats naming
// each widget: a panel that expands, a tool list that loads late, or a Galaxy
// release that renames a class all stay navigable without a selector edit.
const FOCUSABLE = [
  'a[href]', 'button:not([disabled])', '[role="button"]', '[role="link"]',
  '[role="tab"]', '[role="menuitem"]', '[role="option"]', 'summary',
  'input:not([type="hidden"]):not([disabled])', 'select:not([disabled])',
  'textarea:not([disabled])', '[tabindex]:not([tabindex="-1"])',
].join(', ');

// ---------------------------------------------------------------- utilities
const $one = (key) => {
  for (const sel of SELECTORS[key] || []) {
    const el = document.querySelector(sel);
    if (el) return el;
  }
  return null;
};
const $all = (key) => {
  for (const sel of SELECTORS[key] || []) {
    const els = [...document.querySelectorAll(sel)].filter(visible);
    if (els.length) return els;
  }
  return [];
};
function visible(el) {
  if (!el || !el.getBoundingClientRect) return false;
  const r = el.getBoundingClientRect();
  if (r.width < 2 || r.height < 2) return false;
  const st = window.getComputedStyle ? getComputedStyle(el) : null;
  return !st || (st.visibility !== 'hidden' && st.display !== 'none');
}
const byPosition = (a, b) => {
  const ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect();
  return (ra.top - rb.top) || (ra.left - rb.left);
};

// -------------------------------------------------------------------- state
const S = {
  region: 0, index: 0, items: [], wheel: null, doctor: false, help: false,
  toast: null, padName: null, states: new Map(), historyId: null, trail: [],
  scrollers: {},
  pollMs: 30000, lastPoll: 0, haptics: true, enabled: true,
};

// ------------------------------------------------------------------ haptics
const PATTERNS = {
  tick: [[60, 0.15, 0.35]],
  done: [[90, 0.45, 0.25], [70, 0], [90, 0.45, 0.25]],
  fail: [[430, 0.95, 0.15]],
  fanfare: [[70, 0.3, 0.2], [60, 0], [70, 0.55, 0.3], [60, 0], [110, 0.85, 0.5]],
  nudge: [[25, 0.08, 0.18]],
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let padIndex = 0;

// Never trust a remembered index. Browsers place a pad at whatever slot is
// free — a controller plugged in before page load, or sharing the machine with
// another HID device, routinely lands at index 1..3, and `gamepadconnected`
// does not always arrive (it is suppressed when the page had no gesture yet,
// and is missed entirely if the script loads after the event). Scanning every
// slot each poll makes "plugged in but nothing happens" impossible.
function activePad() {
  const pads = navigator.getGamepads ? navigator.getGamepads() : null;
  if (!pads) return null;
  let fallback = null;
  for (let i = 0; i < pads.length; i++) {
    const p = pads[i];
    if (!p || p.connected === false) continue;
    if (p.mapping === 'standard') { padIndex = i; return p; }
    if (!fallback) { fallback = p; padIndex = i; }
  }
  return fallback;
}

async function rumble(name) {
  if (!S.haptics) return;
  const pad = activePad();
  const act = pad && (pad.vibrationActuator || (pad.hapticActuators || [])[0]);
  if (!act || !act.playEffect) return;
  for (const [dur, strong, weak] of PATTERNS[name] || PATTERNS.tick) {
    if (strong === 0) { await sleep(dur); continue; }
    try {
      await act.playEffect('dual-rumble', {
        duration: dur, startDelay: 0, strongMagnitude: strong,
        weakMagnitude: weak === undefined ? strong : weak });
    } catch (_) { return; }
    await sleep(dur);
  }
}

// -------------------------------------------------------------------- input
const B = { A:0, B:1, X:2, Y:3, LB:4, RB:5, LT:6, RT:7, VIEW:8, MENU:9,
            L3:10, R3:11, UP:12, DOWN:13, LEFT:14, RIGHT:15, HOME:16 };

// Navigation funnelled through one object so it can be driven in tests.
const NAV = {
  go(url) { location.href = url; },
  back() { history.back(); },
};
const KEYMAP = {
  KeyJ: B.A, KeyK: B.B, KeyL: B.X, KeyI: B.Y, KeyQ: B.LB, KeyE: B.RB,
  KeyU: B.LT, KeyO: B.RT, Backquote: B.VIEW, Backslash: B.MENU, KeyG: B.HOME,
  KeyW: 'ly-', KeyS: 'ly+', KeyA: 'lx-', KeyD: 'lx+',
  ArrowUp: 'ry-', ArrowDown: 'ry+', ArrowLeft: 'rx-', ArrowRight: 'rx+',
};
const DEADZONE = 0.35, REPEAT_FIRST = 380, REPEAT_NEXT = 110;
const keys = {}, prev = {}, repeat = {};

function isTyping() {
  const el = document.activeElement;
  return !!el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable);
}

addEventListener('keydown', (e) => {
  // Never steal keystrokes while the user is typing in a Galaxy field.
  if (isTyping() && e.code !== 'Escape') return;
  if (e.code === 'Escape') { document.activeElement && document.activeElement.blur(); return; }
  if (KEYMAP[e.code] !== undefined) { keys[e.code] = true; e.preventDefault(); }
}, true);
addEventListener('keyup', (e) => { delete keys[e.code]; }, true);
addEventListener('gamepadconnected', (e) => {
  padIndex = e.gamepad.index; S.padName = e.gamepad.id;
  toast('controller connected'); rumble('done');
});
addEventListener('gamepaddisconnected', () => { S.padName = null; });

function readInput() {
  const pad = activePad();
  const btn = {}, ax = { lx: 0, ly: 0, rx: 0, ry: 0 };
  if (pad) {
    if (S.padName !== pad.id) {
      S.padName = pad.id;
      toast(`pad ${padIndex}: ${pad.id.slice(0, 32)}`);
    }
    for (const k in B) btn[B[k]] = !!(pad.buttons[B[k]] && pad.buttons[B[k]].pressed);
    ax.lx = pad.axes[0] || 0; ax.ly = pad.axes[1] || 0;
    ax.rx = pad.axes[2] || 0; ax.ry = pad.axes[3] || 0;
    // Triggers are analog: on some platform/browser combinations they report a
    // value without ever setting .pressed.
    if (pad.buttons[B.LT] && pad.buttons[B.LT].value > 0.5) btn[B.LT] = true;
    if (pad.buttons[B.RT] && pad.buttons[B.RT].value > 0.5) btn[B.RT] = true;
  } else if (S.padName) {
    S.padName = null;
  }
  if (!isTyping()) {
    for (const code in keys) {
      const m = KEYMAP[code];
      if (typeof m === 'number') btn[m] = true;
      else ax[m.slice(0, 2)] = m.endsWith('-') ? -1 : 1;
    }
  }
  if (btn[B.UP]) ax.ly = -1; if (btn[B.DOWN]) ax.ly = 1;
  if (btn[B.LEFT]) ax.lx = -1; if (btn[B.RIGHT]) ax.lx = 1;
  return { btn, ax };
}
const dz = (v) => (Math.abs(v) < DEADZONE ? 0 : v);
function edges(btn) {
  const down = {}, up = {};
  for (const k in B) {
    const cur = !!btn[B[k]];
    if (cur && !prev[B[k]]) down[k] = true;
    if (!cur && prev[B[k]]) up[k] = true;
    prev[B[k]] = cur;
  }
  return { down, up };
}
function axisStep(name, value, now) {
  const dir = Math.sign(dz(value));
  const r = repeat[name] || (repeat[name] = { dir: 0, next: 0 });
  if (!dir) { r.dir = 0; return 0; }
  if (dir !== r.dir) { r.dir = dir; r.next = now + REPEAT_FIRST; return dir; }
  if (now >= r.next) { r.next = now + REPEAT_NEXT; return dir; }
  return 0;
}

// ------------------------------------------------------------------ overlay
// A shadow root keeps Galaxy's CSS out and our CSS in.
let host, root, ring, hud, wheelEl, panel;
function buildOverlay() {
  host = document.createElement('div');
  host.id = 'galaxy-gamepad-overlay';
  host.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483000';
  (document.body || document.documentElement).appendChild(host);
  root = host.attachShadow ? host.attachShadow({ mode: 'open' }) : host;
  const style = document.createElement('style');
  style.textContent = `
    :host, * { box-sizing: border-box; }
    .ring { position:fixed; border:2px solid #e08a3c; border-radius:6px;
            box-shadow:0 0 0 3px rgba(224,138,60,.22); transition:all .08s linear; }
    .hud { position:fixed; left:50%; bottom:10px; transform:translateX(-50%);
           background:rgba(20,23,28,.94); color:#e8ecf1; border:1px solid #333b47;
           border-radius:8px; padding:7px 12px; font:12px ui-monospace,Menlo,monospace;
           display:flex; gap:14px; align-items:center; white-space:nowrap; }
    .hud b { background:#232933; color:#e08a3c; border:1px solid #e08a3c;
             border-radius:4px; padding:1px 6px; margin-right:5px; }
    .hud .region { color:#4a9fd8; font-weight:700; }
    .hud .target { color:#8b97a7; max-width:30ch; overflow:hidden; text-overflow:ellipsis; }
    .toast { position:fixed; left:50%; bottom:58px; transform:translateX(-50%);
             background:#232933; color:#e8ecf1; border:1px solid #5fae6b;
             border-radius:6px; padding:6px 14px; font:12px ui-monospace,monospace; }
    .panel { position:fixed; right:16px; top:64px; width:430px; max-height:72vh;
             overflow:auto; background:rgba(20,23,28,.97); color:#e8ecf1;
             border:1px solid #333b47; border-radius:8px; padding:12px 14px;
             font:11.5px ui-monospace,Menlo,monospace; }
    .panel h3 { margin:0 0 8px; font-size:12px; color:#e08a3c; }
    .panel tr td { padding:1px 6px 1px 0; }
    .ok { color:#5fae6b; } .bad { color:#d9534f; } .dim { color:#5a6472; }
    canvas.wheel { position:fixed; inset:0; width:100%; height:100%; }
  `;
  root.appendChild(style);
  ring = el('div', 'ring'); ring.style.display = 'none';
  hud = el('div', 'hud');
  wheelEl = document.createElement('canvas'); wheelEl.className = 'wheel';
  wheelEl.style.display = 'none';
  root.append(ring, hud, wheelEl);
}
const el = (tag, cls) => { const e = document.createElement(tag); if (cls) e.className = cls; return e; };

function paintRing() {
  const target = S.items[S.index];
  if (!target) { ring.style.display = 'none'; return; }
  const r = target.getBoundingClientRect();
  ring.style.display = 'block';
  ring.style.left = (r.left - 3) + 'px'; ring.style.top = (r.top - 3) + 'px';
  ring.style.width = (r.width + 6) + 'px'; ring.style.height = (r.height + 6) + 'px';
}

const HUD_KEYS = [['LS', 'move ↕↔'], ['RS', 'scroll'], ['A', 'activate'], ['B', 'back to last'], ['X', 'wheel+LS'],
                  ['Y', 'expand'], ['LB/RB/LT/RT', 'panel'], ['Guide', 'home'],
                  ['View', 'doctor']];
function paintHud() {
  const reg = REGIONS[S.region];
  const t = S.items[S.index];
  const name = t ? String(t.getAttribute('data-description') || t.innerText ||
                          t.textContent || t.tagName).trim().slice(0, 34)
                 : 'nothing focusable';
  hud.innerHTML = '';
  const r = el('span', 'region'); r.textContent = reg.label.toUpperCase();
  const c = el('span', 'target');
  c.textContent = `${S.items.length ? S.index + 1 : 0}/${S.items.length} · ${name}`;
  hud.append(r, c);
  for (const [b, label] of HUD_KEYS) {
    const s = el('span'); s.innerHTML = `<b>${b}</b>${label}`; hud.append(s);
  }
  const p = el('span', 'dim');
  p.textContent = S.padName ? '🎮' : 'keyboard: WASD JKLI QE UO ` \\';
  hud.append(p);
}

function toast(msg, good) {
  const t = el('div', 'toast');
  t.style.borderColor = good === false ? '#d9534f' : '#5fae6b';
  t.textContent = msg;
  root.appendChild(t);
  setTimeout(() => t.remove(), 2400);
}

// ------------------------------------------------------------- navigation
function collect(reg) {
  const root = reg.root ? $one(reg.root) : document.body;
  if (!root) return [];
  const out = [];
  const seen = new Set();
  const add = (el) => { if (!seen.has(el) && visible(el)) { seen.add(el); out.push(el); } };
  // A panel's own unit first (a history item is more useful than its buttons),
  // then everything interactive inside it, so both are reachable.
  if (reg.prefer) for (const sel of SELECTORS[reg.prefer] || []) {
    const hit = root.querySelectorAll(sel);
    if (hit.length) { hit.forEach(add); break; }
  }
  root.querySelectorAll(FOCUSABLE).forEach(add);
  return out.sort(byPosition);
}

function refreshItems(keepTarget) {
  const reg = REGIONS[S.region];
  const target = keepTarget ? S.items[S.index] : null;
  S.items = collect(reg);
  if (target) {
    const i = S.items.indexOf(target);
    S.index = i >= 0 ? i : Math.min(S.index, Math.max(0, S.items.length - 1));
  } else {
    S.index = Math.min(S.index, Math.max(0, S.items.length - 1));
  }
}
// Remember where the highlight has been, so B can walk it backwards. This is
// focus history, not browser history — B never leaves the page.
function pushTrail() {
  const el = S.items[S.index];
  if (!el) return;
  const last = S.trail[S.trail.length - 1];
  if (last && last.el === el) return;
  S.trail.push({ region: S.region, el });
  if (S.trail.length > 60) S.trail.shift();
}

function popTrail() {
  while (S.trail.length) {
    const { region, el } = S.trail.pop();
    if (!el.isConnected || !visible(el)) continue;   // the DOM moved on
    S.region = region;
    refreshItems(false);
    const i = S.items.indexOf(el);
    S.index = i >= 0 ? i : 0;
    if (el.scrollIntoView) el.scrollIntoView({ block: 'nearest' });
    rumble('nudge');
    return true;
  }
  toast('no earlier selection', false);
  return false;
}

// Pick the nearest item in a compass direction rather than the next one in a
// flat list: pressing right should land on what is visually to the right.
// Distance along the axis dominates, with a penalty for drifting sideways.
function nearestInDirection(dir) {
  const cur = S.items[S.index];
  if (!cur) return -1;
  const a = cur.getBoundingClientRect();
  const ax = a.left + a.width / 2, ay = a.top + a.height / 2;
  const vertical = dir === 'up' || dir === 'down';
  const sign = (dir === 'down' || dir === 'right') ? 1 : -1;
  let best = -1, bestScore = Infinity;
  for (let i = 0; i < S.items.length; i++) {
    if (i === S.index) continue;
    const r = S.items[i].getBoundingClientRect();
    const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
    const along = (vertical ? cy - ay : cx - ax) * sign;
    if (along <= 1) continue;                       // must actually advance
    const perp = vertical ? Math.abs(cx - ax) : Math.abs(cy - ay);
    const score = along + perp * 2;
    if (score < bestScore) { bestScore = score; best = i; }
  }
  return best;
}

function moveDir(dir) {
  if (!S.items.length) return;
  let next = nearestInDirection(dir);
  if (next < 0 && (dir === 'up' || dir === 'down')) {
    // Nothing geometrically above/below (overlapping rows, odd layouts): fall
    // back to list order so a panel can always be traversed end to end.
    next = (S.index + (dir === 'down' ? 1 : -1) + S.items.length) % S.items.length;
  }
  if (next < 0) { rumble('nudge'); return; }        // edge of the panel
  pushTrail();
  S.index = next;
  const t = S.items[S.index];
  if (t && t.scrollIntoView) t.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  rumble('nudge');
}
function cycleRegion(d) {
  pushTrail();
  // Always advance exactly one panel. Skipping empty panels used to strand the
  // user: if every other panel happened to be empty, the button did nothing.
  S.region = (S.region + d + REGIONS.length) % REGIONS.length;
  refreshItems(false);
  S.index = 0;
  const reg = REGIONS[S.region];
  toast(S.items.length ? reg.label : `${reg.label} — nothing focusable here`,
        S.items.length > 0);
  rumble('nudge');
}

// Real clicks on real elements: focus first so Galaxy's own keyboard handlers
// and :focus styling behave as if a user tabbed there.
function activate(target) {
  const t = target || S.items[S.index];
  if (!t) { rumble('fail'); return false; }
  pushTrail();
  if (t.focus) { try { t.focus({ preventScroll: true }); } catch (_) { t.focus(); } }
  t.click();
  rumble('tick');
  return true;
}
function clickTarget(key, label) {
  const t = $one(key);
  if (!t) { toast(`${label || key}: not on this page`, false); rumble('fail'); return false; }
  t.scrollIntoView && t.scrollIntoView({ block: 'nearest' });
  activate(t);
  toast(label || key);
  return true;
}

// ---------------------------------------------------------------- scrolling
const SCROLL_MAX = 26;                 // px per frame at full stick deflection

function scrolls(el) {
  if (!el || !el.scrollHeight) return false;
  const st = getComputedStyle ? getComputedStyle(el) : null;
  const flow = st ? st.overflowY + ' ' + st.overflowX : 'auto';
  return /auto|scroll|overlay/.test(flow) &&
         (el.scrollHeight > el.clientHeight + 2 || el.scrollWidth > el.clientWidth + 2);
}

// Resolved per panel and cached: finding the scrolling box means walking the
// subtree, which is too costly to repeat every frame.
function scroller() {
  const reg = REGIONS[S.region];
  const cached = S.scrollers[S.region];
  if (cached && cached.isConnected && scrolls(cached)) return cached;
  const root = reg.root ? $one(reg.root) : document.scrollingElement;
  let found = null;
  if (root) {
    found = scrolls(root) ? root
          : [...root.querySelectorAll('*')].find(scrolls) || null;
  }
  found = found || document.scrollingElement || document.documentElement;
  S.scrollers[S.region] = found;
  return found;
}

// Analog: a squared response gives fine control near centre and fast travel at
// full deflection.
function scrollBy(ax) {
  const curve = (v) => {
    const m = (Math.abs(v) - DEADZONE) / (1 - DEADZONE);
    return Math.sign(v) * m * m * SCROLL_MAX;
  };
  const y = dz(ax.ry), x = dz(ax.rx);
  if (!y && !x) return false;
  const el = scroller();
  if (!el) return false;
  if (y) el.scrollTop += curve(y);
  if (x) el.scrollLeft += curve(x);
  return true;
}

// ---------------------------------------------------------------- wheels
function wheelFor() {
  const reg = REGIONS[S.region].key;
  if (reg === 'history') return [
    { label: 'Expand', act: () => activate() },
    { label: 'Tags', act: () => clickTarget('addTags', 'add tags') },
    { label: 'Edit attrs', act: () => clickTarget('editDetails', 'edit details') },
    { label: 'Download', act: () => clickTarget('datasetDownload', 'download') },
    { label: 'Job info', act: () => clickTarget('jobInfo', 'job info') },
    { label: 'Hide', act: () => clickTarget('hideOption', 'hide') },
    { label: 'Delete', act: () => clickTarget('deleteOption', 'delete') },
    { label: 'History menu', act: () => clickTarget('historyOptions', 'history options') },
  ];
  if (reg === 'center') return [
    { label: 'RUN', act: () => clickTarget('runTool', 'run tool'), hot: true },
    { label: 'Run workflow', act: () => clickTarget('executeWorkflow', 'execute workflow'), hot: true },
    { label: 'Scroll top', act: () => scrollTo({ top: 0, behavior: 'smooth' }) },
    { label: 'Back', act: () => history.back() },
    { label: 'Forward', act: () => history.forward() },
    { label: '', act: null }, { label: '', act: null }, { label: '', act: null },
  ];
  if (reg === 'tools') return [
    { label: 'Open tool', act: () => activate() },
    { label: 'Search', act: () => { const s = $one('toolSearch'); if (s) { s.focus(); toast('type, then Esc'); } } },
    { label: 'Upload', act: () => clickTarget('upload', 'upload') },
    { label: '', act: null }, { label: '', act: null },
    { label: '', act: null }, { label: '', act: null }, { label: '', act: null },
  ];
  return [
    { label: 'Open', act: () => activate() },
    { label: 'New history', act: () => clickTarget('newHistory', 'new history') },
    { label: 'Switch history', act: () => clickTarget('switchHistory', 'switch history') },
    { label: 'Show hidden', act: () => clickTarget('showHidden', 'show hidden') },
    { label: 'Show deleted', act: () => clickTarget('showDeleted', 'show deleted') },
    { label: '', act: null }, { label: '', act: null }, { label: '', act: null },
  ];
}
function wheelPick(ax) {
  // Left stick drives the wheel; the right stick stays accepted so either hand
  // works, but the left is the documented control.
  let x = dz(ax.lx), y = dz(ax.ly);
  if (!x && !y) { x = dz(ax.rx); y = dz(ax.ry); }
  if (!x && !y) return -1;
  let a = Math.atan2(x, -y) * 180 / Math.PI;
  if (a < 0) a += 360;
  return Math.round(a / 45) % 8;
}
function paintWheel() {
  if (!S.wheel) { wheelEl.style.display = 'none'; return; }
  const w = innerWidth, h = innerHeight, dpr = devicePixelRatio || 1;
  wheelEl.style.display = 'block';
  wheelEl.width = w * dpr; wheelEl.height = h * dpr;
  const c = wheelEl.getContext('2d');
  if (!c) return;
  c.setTransform(dpr, 0, 0, dpr, 0, 0);
  c.clearRect(0, 0, w, h);
  c.fillStyle = 'rgba(10,12,15,0.55)'; c.fillRect(0, 0, w, h);
  const cx = w / 2, cy = h / 2, R = Math.min(w, h) * 0.24, r0 = R * 0.36;
  for (let i = 0; i < 8; i++) {
    const a0 = (i * 45 - 22.5 - 90) * Math.PI / 180, a1 = a0 + Math.PI / 4;
    const sl = S.wheel.slices[i] || { label: '' }, on = i === S.wheel.sel;
    c.beginPath(); c.arc(cx, cy, R, a0, a1); c.arc(cx, cy, r0, a1, a0, true); c.closePath();
    c.fillStyle = !sl.label ? 'rgba(40,45,54,0.5)' : on ? (sl.hot ? '#5fae6b' : '#e08a3c') : '#232933';
    c.fill();
    c.strokeStyle = '#333b47'; c.lineWidth = 1.5; c.stroke();
    const am = (a0 + a1) / 2, lr = (R + r0) / 2;
    c.fillStyle = on ? '#14171c' : (sl.label ? '#c3ccd8' : '#5a6472');
    c.font = `${on ? 700 : 400} 12px ui-monospace, Menlo, monospace`;
    c.textAlign = 'center'; c.textBaseline = 'middle';
    c.fillText(sl.label, cx + Math.cos(am) * lr, cy + Math.sin(am) * lr);
  }
  c.fillStyle = '#5a6472'; c.font = '11px ui-monospace, monospace';
  c.textAlign = 'center'; c.fillText('release X', cx, cy);
}

// -------------------------------------------------- job state -> haptics
// Same-origin fetch: Galaxy's session cookie authenticates us, so there is no
// API key to store and nothing to configure.
async function gapi(path) {
  const r = await fetch(path, { credentials: 'same-origin',
                                headers: { accept: 'application/json' } });
  if (!r.ok) throw new Error(path + ' -> ' + r.status);
  return r.json();
}
const ACTIVE = new Set(['new', 'queued', 'running', 'waiting', 'paused', 'upload']);
const HAPTIC = { ok: 'done', error: 'fail', failed: 'fail' };

async function pollStates() {
  try {
    if (!S.historyId) {
      const h = await gapi('/api/histories/most_recently_used');
      S.historyId = h && h.id;
    }
    if (!S.historyId) {
      // Galaxy answers anonymous sessions with success and no history rather
      // than a 401, so without this the haptics channel would just be silent.
      if (!S.warnedAnon) { S.warnedAnon = true; toast('not signed in — job haptics off', false); }
      S.pollMs = 60000;
      return;
    }
    const items = await gapi(`/api/histories/${S.historyId}/contents?v=dev&keys=id,hid,name,state`);
    const first = S.states.size === 0;
    let active = false;
    for (const it of items) {
      const was = S.states.get(it.id);
      S.states.set(it.id, it.state);
      if (ACTIVE.has(it.state)) active = true;
      if (first || was === it.state) continue;
      if (was === undefined && ACTIVE.has(it.state)) continue;   // no buzz storm
      const h = HAPTIC[it.state] || 'tick';
      rumble(h);
      if (h !== 'tick') toast(`${it.name || it.hid}: ${it.state}`, it.state === 'ok');
    }
    S.pollMs = active ? 3000 : 30000;
  } catch (e) {
    S.pollMs = Math.min(S.pollMs * 2, 120000);
  }
}

// ----------------------------------------------------------- selector doctor
function toggleDoctor() {
  if (panel) { panel.remove(); panel = null; S.doctor = false; return; }
  S.doctor = true;
  panel = el('div', 'panel');
  const rows = Object.keys(SELECTORS).map((k) => {
    const n = $all(k).length, one = $one(k);
    const hit = SELECTORS[k].find((s) => document.querySelector(s));
    return `<tr><td class="${one ? 'ok' : 'bad'}">${one ? '●' : '○'}</td>
            <td>${k}</td><td class="dim">${n || (one ? 1 : 0)}</td>
            <td class="dim">${hit ? hit.slice(0, 44) : 'no candidate matched'}</td></tr>`;
  }).join('');
  panel.innerHTML = `<h3>selector doctor — ${location.host}</h3>
    <table>${rows}</table>
    <p class="dim">● resolved on this page ○ not present (may be correct: panels
    differ by route). Edit SELECTORS to repair after a Galaxy release.</p>`;
  root.appendChild(panel);
}

function toggleHelp() {
  toast(S.enabled ? 'gamepad paused' : 'gamepad active');
  S.enabled = !S.enabled;
}

// -------------------------------------------------------------------- loop
function update(now) {
  const { btn, ax } = readInput();
  const { down, up } = edges(btn);

  if (down.MENU) { toggleHelp(); return; }
  if (!S.enabled) return;
  if (down.VIEW) toggleDoctor();

  if (down.X) { S.wheel = { slices: wheelFor(), sel: -1 }; }
  if (S.wheel) {
    // Latch: the stick usually recentres a few milliseconds before the button
    // is released, so a neutral stick must keep the last chosen slice rather
    // than cancel it. B cancels explicitly.
    const sel = wheelPick(ax);
    if (sel >= 0 && sel !== S.wheel.sel) { S.wheel.sel = sel; rumble('nudge'); }
    if (down.B) { S.wheel = null; toast('cancelled'); return; }
    if (up.X) {
      const slice = S.wheel.slices[S.wheel.sel];
      S.wheel = null;
      if (slice && slice.act) slice.act();
    }
    return;
  }

  if (down.RB || down.RT) cycleRegion(1);
  if (down.LB || down.LT) cycleRegion(-1);
  if (down.RB || down.LB || down.RT || down.LT) S.scrollers = {};
  if (down.HOME) { NAV.go(location.origin + '/'); return; }

  const v = axisStep('ly', ax.ly, now);
  if (v) moveDir(v > 0 ? 'down' : 'up');
  const hstep = axisStep('lx', ax.lx, now);
  if (hstep) moveDir(hstep > 0 ? 'right' : 'left');
  scrollBy(ax);                                  // right stick = scrollbar

  if (down.A) activate();
  if (down.Y) {                                  // peek / expand in place
    const t = S.items[S.index];
    if (t) { t.scrollIntoView({ block: 'center' }); activate(t); }
  }
  if (down.B) {
    // Back = the previously highlighted item, never the previous page.
    if (panel) toggleDoctor();
    else popTrail();
  }
}

let rafPending = false;
function frame(now) {
  try {
    update(now);
    if (now - S.lastPoll > S.pollMs) { S.lastPoll = now; pollStates(); }
    refreshItems(true);
    paintRing(); paintHud(); paintWheel();
  } catch (e) {
    if (!window.__ggErrored) { window.__ggErrored = true; console.error('[galaxy-gamepad]', e); }
  }
  requestAnimationFrame(frame);
}

let booted = false;
function boot() {
  // Idempotent: a userscript manager and a late DOMContentLoaded can both
  // reach here, and a second overlay would orphan the first one's elements.
  if (booted) return;
  booted = true;
  buildOverlay();
  host.diagnose = diagnose;          // page console: $('#galaxy-gamepad-overlay').diagnose()
  refreshItems(false);
  if (!S.items.length) cycleRegion(1);
  paintHud();
  // Galaxy is a SPA: re-resolve on route changes and panel swaps.
  const mo = new MutationObserver(() => { if (!S.wheel) refreshItems(true); });
  mo.observe(document.body, { childList: true, subtree: true });
  requestAnimationFrame(frame);
  toast('Galaxy Gamepad ready — View for selector doctor');
}

if (document.readyState === 'loading') addEventListener('DOMContentLoaded', boot, { once: true });
else boot();

// Reachable from the page console even when the script runs in an extension's
// isolated world, because the element it hangs off lives in the page DOM.
function diagnose() {
  const pads = navigator.getGamepads ? [...navigator.getGamepads()] : [];
  const seen = pads.map((p, i) => p && ({
    index: i, id: p.id, mapping: p.mapping, connected: p.connected,
    buttons: p.buttons.length, axes: p.axes.length,
    canVibrate: !!(p.vibrationActuator && p.vibrationActuator.playEffect),
  })).filter(Boolean);
  return {
    scriptRunning: true,
    overlayInPage: !!document.getElementById('galaxy-gamepad-overlay'),
    url: location.href,
    padsVisibleToPage: seen.length,
    pads: seen,
    usingPadIndex: seen.length ? padIndex : null,
    region: REGIONS[S.region].key,
    focusableItems: S.items.length,
    paused: !S.enabled,
    hapticsEnabled: S.haptics,
    verdict: !seen.length
      ? 'Browser sees no gamepad. Click the page, then press a button on the pad.'
      : !S.items.length
        ? 'Pad detected but nothing focusable in this region — press RB to cycle.'
        : 'Pad detected and targets found; input should be working.',
  };
}
window.__galaxyGamepadApi = { S, SELECTORS, REGIONS, $one, $all, refreshItems,
                              wheelFor, pollStates, update, boot, diagnose, activePad, NAV, cycleRegion,
                              collect, popTrail, pushTrail, FOCUSABLE,
                              moveDir, nearestInDirection, scroller, scrollBy };
})();
