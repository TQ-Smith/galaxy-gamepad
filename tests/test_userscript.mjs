/* Tests for extension/galaxy-gamepad.user.js against a synthetic Galaxy DOM.
 *
 * The fixture uses the same data-description attributes the live
 * analysis.bundled.js defines, so what is exercised here is the real selector
 * resolution, focus navigation, click dispatch, radial-menu routing and
 * job-state haptics — not a mock of them.
 *
 *   node tests/test_userscript.mjs
 */
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const SRC = fs.readFileSync(new URL('../extension/galaxy-gamepad.user.js', import.meta.url), 'utf8');

// ---------------------------------------------------------------- fixture
const HTML = `<!doctype html><html><body>
<nav data-description="activity bar">
  <button data-description="activity tools">Tools</button>
  <button data-description="activity workflows">Workflows</button>
  <button data-description="upload">Upload</button>
</nav>
<div data-description="panel toolbox">
  <input type="text" placeholder="search tools">
  <a href="/tool_runner?tool_id=fastqc">FastQC</a>
  <a href="/tool_runner?tool_id=cutadapt">Cutadapt</a>
</div>
<div id="center">
  <input type="text" id="param-threshold" value="20">
  <select id="param-mode"><option>single</option></select>
  <button data-description="run tool button">Run Tool</button>
  <button data-description="execute workflow button">Run workflow</button>
</div>
<section id="right" style="overflow-y: auto">
  <button data-description="history options">History options</button>
  <button data-description="create new history">New history</button>
  <button data-description="switch to another history">Switch</button>
  <button data-description="include hidden items button">Hidden</button>
  <button data-description="include deleted items button">Deleted</button>
  <div data-hid="3" data-state="ok">3: SRR1039509_R1.fastqsanger.gz
    <button data-description="edit details">Edit</button>
    <button data-description="add tags">Tags</button>
    <button data-description="dataset download">Download</button>
    <button data-description="hide option">Hide</button>
    <button data-description="delete option">Delete</button>
    <a data-description="job link">job</a>
  </div>
  <div data-hid="2" data-state="running">2: FastQC on data 1</div>
  <div data-hid="1" data-state="ok">1: SRR1039508_R1.fastqsanger.gz</div>
</section>
</body></html>`;

// ---------------------------------------------------------------- scaffold
const dom = new JSDOM(HTML, { url: 'https://usegalaxy.org/', runScripts: 'outside-only' });
const { window } = dom;
const { document } = window;

// jsdom has no layout: synthesise stable rects in document order so the
// visibility filter and geometric sort have something real to work with.
let seq = 0;
const rects = new WeakMap();
const forced = new Map();              // explicit geometry for layout tests
window.Element.prototype.getBoundingClientRect = function () {
  const f = forced.get(this);
  if (f) return { ...f, bottom: f.top + f.height, right: f.left + f.width,
                  x: f.left, y: f.top };
  if (!rects.has(this)) rects.set(this, seq++);
  const i = rects.get(this);
  return { top: i * 30, left: 10, bottom: i * 30 + 24, right: 210,
           width: 200, height: 24, x: 10, y: i * 30 };
};
window.Element.prototype.scrollIntoView = function () {};
window.devicePixelRatio = 1;
window.scrollTo = () => {};

const vibes = [];
const gamepad = {
  index: 0, id: 'Test Pad (STANDARD GAMEPAD)', connected: true, mapping: 'standard',
  buttons: Array.from({ length: 17 }, () => ({ pressed: false, value: 0 })),
  axes: [0, 0, 0, 0],
  vibrationActuator: { playEffect: (t, o) => { vibes.push(o.duration); return Promise.resolve(); } },
};
window.navigator.getGamepads = () => [null, null, gamepad];  // non-zero slot

const clicks = [];
window.document.addEventListener('click', (e) => {
  const t = e.target;
  clicks.push(t.getAttribute('data-description') || t.getAttribute('data-hid') || t.tagName);
}, true);

// Galaxy's own API, same-origin.
let contents = [
  { id: 'a', hid: 3, name: 'SRR1039509_R1', state: 'ok' },
  { id: 'b', hid: 2, name: 'FastQC on data 1', state: 'running' },
  { id: 'c', hid: 1, name: 'SRR1039508_R1', state: 'ok' },
];
const fetched = [];
window.fetch = async (path) => {
  fetched.push(path);
  if (path.includes('most_recently_used')) return json({ id: 'h1', name: 'RNA-seq pilot' });
  if (path.includes('/contents')) return json(contents);
  return { ok: false, status: 404, json: async () => ({}) };
};
const json = (v) => ({ ok: true, json: async () => v });

let rafCb = null;
window.requestAnimationFrame = (cb) => { rafCb = cb; return 1; };

// ------------------------------------------------------------------- run
window.eval(SRC);
const api = window.__galaxyGamepadApi;
assert.ok(api, 'userscript did not expose its api');
// jsdom may still report readyState 'loading' at this point, in which case the
// script has deferred boot() to DOMContentLoaded exactly as it would in a page.
if (!rafCb) {
  document.dispatchEvent(new window.Event('DOMContentLoaded', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 0));
}
assert.ok(rafCb, `boot never reached the frame loop (readyState=${document.readyState})`);

let clock = 1000;
const tick = (n = 1) => { for (let i = 0; i < n; i++) { clock += 16; rafCb(clock); } };
const key = (code, type) => window.dispatchEvent(new window.KeyboardEvent(type, { code, bubbles: true }));
const press = (c) => key(c, 'keydown');
const release = (c) => key(c, 'keyup');
const tap = (c, n = 2) => { press(c); tick(n); release(c); tick(1); };
const hud = () => api.S && dom.window.document.getElementById('galaxy-gamepad-overlay')
  .shadowRoot.querySelector('.hud').textContent;

// Tests that drive panels directly must hand the next test a known state.
const restore = () => { api.S.region = 0; api.S.index = 0; api.S.trail.length = 0;
                        api.refreshItems(false); };

const T = [];
const test = (name, fn) => { try { fn(); T.push(['ok', name]); }
                             catch (e) { T.push(['FAIL', name + ' :: ' + e.message]); } };

tick(2);

test('overlay is injected into a shadow root', () => {
  const host = document.getElementById('galaxy-gamepad-overlay');
  assert.ok(host && host.shadowRoot, 'no shadow root');
  assert.ok(host.shadowRoot.querySelector('.hud'), 'no HUD');
});

test('boots into the history region with dataset items and its buttons', () => {
  assert.equal(api.REGIONS[api.S.region].key, 'history');
  const hids = [...document.querySelectorAll('[data-hid]')];
  assert.ok(hids.every((el) => api.S.items.includes(el)), 'dataset items missing');
  // the panel's own controls must be reachable too, not just the datasets
  assert.ok(api.S.items.includes(document.querySelector('[data-description="history options"]')),
            'history options button not reachable');
});

test('HUD names the panel, the position and the focused target', () => {
  const h = hud();
  assert.match(h, /HISTORY/);
  assert.match(h, new RegExp(`1/${api.S.items.length}\\b`), `HUD read: ${h}`);
  assert.ok(api.S.items.length > 3, 'panel buttons should be reachable too');
  assert.match(h, /SRR1039509_R1/, `focused item not named: ${h}`);
});

test('left stick moves focus and draws the ring', () => {
  const before = api.S.index;
  press('KeyS'); tick(2); release('KeyS'); tick(1);
  assert.equal(api.S.index, before + 1);
  const ring = document.getElementById('galaxy-gamepad-overlay').shadowRoot.querySelector('.ring');
  assert.equal(ring.style.display, 'block');
  assert.notEqual(ring.style.top, '');
});

test('A clicks the focused history item (a real DOM click)', () => {
  clicks.length = 0;
  api.S.index = api.S.items.indexOf(document.querySelector('[data-hid="2"]'));
  assert.ok(api.S.index >= 0, 'dataset 2 not in the item list');
  tap('KeyJ');
  assert.deepEqual(clicks, ['2'], `clicked ${JSON.stringify(clicks)}`);
});

test('B returns to the previously highlighted item, not the previous page', () => {
  const nav = [];
  const realBack = api.NAV.back;
  api.NAV.back = () => nav.push('page-back');
  api.S.index = api.S.items.indexOf(document.querySelector('[data-hid="3"]'));
  const was = api.S.items[api.S.index];
  press('KeyS'); tick(2); release('KeyS'); tick(1);       // move the highlight
  assert.notEqual(api.S.items[api.S.index], was, 'focus did not move');
  tap('KeyK');                                             // B
  assert.equal(api.S.items[api.S.index], was, 'B did not restore the last item');
  assert.deepEqual(nav, [], 'B navigated the browser');
  api.NAV.back = realBack;
});

test('B crosses back into the panel it came from', () => {
  api.S.trail.length = 0;
  api.S.region = 0; api.refreshItems(false);
  api.S.index = api.S.items.indexOf(document.querySelector('[data-hid="1"]'));
  const was = api.S.items[api.S.index];
  tap('KeyE');                                             // RB -> next panel
  assert.notEqual(api.REGIONS[api.S.region].key, 'history');
  tap('KeyK');                                             // B
  assert.equal(api.REGIONS[api.S.region].key, 'history', 'panel not restored');
  assert.equal(api.S.items[api.S.index], was, 'item not restored');
});

test('the tool panel lists its tools and search box', () => {
  api.S.region = api.REGIONS.findIndex((r) => r.key === 'tools');
  api.refreshItems(false);
  const names = api.S.items.map((e) => e.textContent.trim() || e.tagName);
  assert.ok(names.includes('FastQC'), `tools found: ${JSON.stringify(names)}`);
  assert.ok(names.includes('Cutadapt'), `tools found: ${JSON.stringify(names)}`);
  assert.ok(api.S.items.some((e) => e.tagName === 'INPUT'), 'search box not reachable');
  clicks.length = 0;
  api.S.index = names.indexOf('FastQC');
  tap('KeyJ');
  assert.deepEqual(clicks, ['A'], `clicked ${JSON.stringify(clicks)}`);
  restore();
});

test('items revealed after load become navigable', () => {
  // A tool section expanding, or a panel loading late, must not need a reload.
  api.S.region = api.REGIONS.findIndex((r) => r.key === 'tools');
  api.refreshItems(false);
  const panel = document.querySelector('[data-description="panel toolbox"]');
  const extra = document.createElement('a');
  extra.href = '/tool_runner?tool_id=multiqc';
  extra.textContent = 'MultiQC';
  panel.appendChild(extra);
  api.refreshItems(true);
  assert.ok(api.S.items.includes(extra), 'newly revealed tool not picked up');
  extra.remove();
  restore();
});

test('a last-resort Page panel covers the whole document', () => {
  const i = api.REGIONS.findIndex((r) => r.key === 'page');
  assert.ok(i >= 0, 'no Page panel');
  const items = api.collect(api.REGIONS[i]);
  assert.ok(items.length >= 10, `Page panel found only ${items.length} items`);
});

test('radial menu routes a slice to the matching data-description target', () => {
  clicks.length = 0;
  press('KeyL'); tick(2);                       // hold X -> wheel opens
  assert.ok(api.S.wheel, 'wheel did not open');
  assert.equal(api.S.wheel.slices[0].label, 'Expand');
  press('KeyS'); tick(2);                       // LEFT stick down -> south -> 4
  assert.equal(api.S.wheel.sel, 4, 'left stick does not drive the wheel');
  release('KeyS'); press('KeyD'); tick(2);
  assert.equal(api.S.wheel.sel, 2);             // east -> 'Edit attrs'
  release('KeyD'); tick(2);
  assert.equal(api.S.wheel.sel, 2, 'selection lost when the stick recentred');
  release('KeyL'); tick(2);
  assert.ok(!api.S.wheel, 'wheel did not close');
  assert.deepEqual(clicks, ['edit details'], `clicked ${JSON.stringify(clicks)}`);
});

test('RB cycles regions and finds the centre panel form', () => {
  tap('KeyE');
  assert.equal(api.REGIONS[api.S.region].key, 'center');
  assert.ok(api.S.items.length >= 3, `found ${api.S.items.length}`);
});

test('centre-panel wheel slice 0 presses Galaxy\'s Run Tool button', () => {
  clicks.length = 0;
  press('KeyL'); tick(2);
  assert.equal(api.S.wheel.slices[0].label, 'RUN');
  press('KeyW'); tick(2);                       // left stick up -> slice 0
  assert.equal(api.S.wheel.sel, 0);
  release('KeyW'); release('KeyL'); tick(2);
  assert.deepEqual(clicks, ['run tool button'], `clicked ${JSON.stringify(clicks)}`);
});

test('keystrokes are not stolen while typing in a Galaxy field', () => {
  const input = document.getElementById('param-threshold');
  input.focus();
  const before = api.S.index;
  press('KeyS'); tick(2); release('KeyS'); tick(1);
  assert.equal(api.S.index, before, 'focus moved while the user was typing');
  input.blur();
});

test('Menu pauses and resumes the pad', () => {
  tap('Backslash');
  assert.equal(api.S.enabled, false);
  const before = api.S.index;
  press('KeyS'); tick(3); release('KeyS'); tick(1);
  assert.equal(api.S.index, before, 'input acted while paused');
  tap('Backslash');
  assert.equal(api.S.enabled, true);
});

test('selector doctor reports resolved and missing targets', () => {
  tap('Backquote');
  const p = document.getElementById('galaxy-gamepad-overlay').shadowRoot.querySelector('.panel');
  assert.ok(p, 'doctor panel not shown');
  const txt = p.textContent;
  for (const k of ['runTool', 'historyItems', 'activityBar', 'toolSearch'])
    assert.ok(txt.includes(k), `doctor missing ${k}`);
  assert.ok(p.querySelectorAll('td.ok').length >= 8, 'too few resolved targets');
  tap('Backquote');
});

// -- job state -> haptics, through Galaxy's own API --------------------------
vibes.length = 0;
await api.pollStates();
await new Promise((r) => setTimeout(r, 200));
test('first poll baselines silently (no buzz storm on load)', () => {
  assert.equal(vibes.length, 0, `fired ${vibes.length} effects on the first poll`);
  assert.ok(fetched.some((u) => u.includes('most_recently_used')));
  assert.ok(fetched.some((u) => u.includes('/api/histories/h1/contents')));
});

contents = contents.map((c) => (c.hid === 2 ? { ...c, state: 'ok' } : c));
await api.pollStates();
await new Promise((r) => setTimeout(r, 400));
test('a job finishing fires the two-pulse done pattern', () => {
  assert.deepEqual(vibes, [90, 90], `patterns fired: ${JSON.stringify(vibes)}`);
});

vibes.length = 0;
contents = contents.map((c) => (c.hid === 3 ? { ...c, state: 'error' } : c));
await api.pollStates();
await new Promise((r) => setTimeout(r, 500));
test('a job failing fires the long single buzz', () => {
  assert.deepEqual(vibes, [430], `patterns fired: ${JSON.stringify(vibes)}`);
});

test('poll interval backs off when nothing is active', () => {
  assert.equal(api.S.pollMs, 30000, `pollMs=${api.S.pollMs}`);
});

// A signed-out session: Galaxy returns success with no history, so the pad
// must say so rather than going quietly dead.
vibes.length = 0;
const api2 = api; api2.S.historyId = null; api2.S.warnedAnon = false;
window.fetch = async (path) => {
  fetched.push(path);
  if (path.includes('most_recently_used')) return json(null);
  return json([]);
};
await api.pollStates();
test('a signed-out session is reported, not silently ignored', () => {
  const sr = document.getElementById('galaxy-gamepad-overlay').shadowRoot;
  const t = [...sr.querySelectorAll('.toast')].map((e) => e.textContent).join('|');
  assert.match(t, /not signed in/);
  assert.equal(api.S.pollMs, 60000, `pollMs=${api.S.pollMs}`);
  assert.equal(vibes.length, 0, 'buzzed with no history');
});

test('a pad at a non-zero slot is found and reported', () => {
  const p = api.activePad();
  assert.ok(p, 'no pad found');
  assert.equal(p.id, 'Test Pad (STANDARD GAMEPAD)');
  const d = api.diagnose();
  assert.equal(d.padsVisibleToPage, 1);
  assert.equal(d.usingPadIndex, 2, `padIndex=${d.usingPadIndex}`);
  assert.equal(d.overlayInPage, true);
  assert.match(d.verdict, /should be working/);
});

test('the guide button goes to the Galaxy home page', () => {
  const urls = [];
  const realGo = api.NAV.go;
  api.NAV.go = (u) => urls.push(u);
  gamepad.buttons[16].pressed = true; tick(2);
  gamepad.buttons[16].pressed = false; tick(1);
  assert.deepEqual(urls, ['https://usegalaxy.org/'], `navigated to ${urls}`);
  api.NAV.go = realGo;
});

test('triggers cycle panels, including analog-only triggers', () => {
  const start = api.S.region;
  gamepad.buttons[7].value = 0.9; tick(2);       // RT as an axis, never .pressed
  gamepad.buttons[7].value = 0; tick(1);
  assert.equal(api.S.region, (start + 1) % api.REGIONS.length, 'RT did not advance');
  gamepad.buttons[6].pressed = true; tick(2);    // LT as a button
  gamepad.buttons[6].pressed = false; tick(1);
  assert.equal(api.S.region, start, 'LT did not go back');
});

test('an empty panel can still be left', () => {
  // Strip every region of focusable content, then confirm the panel still moves.
  const right = document.getElementById('right');
  const stash = right.innerHTML;
  right.innerHTML = '';
  const start = api.S.region;
  const seen = new Set();
  for (let i = 0; i < api.REGIONS.length; i++) { tap('KeyE'); seen.add(api.S.region); }
  assert.equal(seen.size, api.REGIONS.length, 'cycling skipped panels');
  assert.equal(api.S.region, start, 'did not return after a full cycle');
  right.innerHTML = stash;
  tick(2);
});

test('left and right move to the neighbour in that direction', () => {
  // A 2x2 grid of buttons laid out explicitly, since jsdom has no layout.
  const grid = document.createElement('div');
  grid.id = 'grid';
  grid.innerHTML = ['tl', 'tr', 'bl', 'br']
    .map((n) => `<button data-description="${n}">${n}</button>`).join('');
  document.getElementById('center').appendChild(grid);
  const at = (sel, left, top) =>
    forced.set(document.querySelector(sel), { left, top, width: 80, height: 40 });
  at('[data-description="tl"]', 0, 0);
  at('[data-description="tr"]', 200, 0);
  at('[data-description="bl"]', 0, 200);
  at('[data-description="br"]', 200, 200);

  api.S.region = api.REGIONS.findIndex((r) => r.key === 'center');
  api.refreshItems(false);
  const name = () => api.S.items[api.S.index].getAttribute('data-description');
  api.S.index = api.S.items.indexOf(document.querySelector('[data-description="tl"]'));

  api.moveDir('right'); assert.equal(name(), 'tr', 'right did not go right');
  api.moveDir('down');  assert.equal(name(), 'br', 'down did not go down');
  api.moveDir('left');  assert.equal(name(), 'bl', 'left did not go left');
  api.moveDir('up');    assert.equal(name(), 'tl', 'up did not go up');
  // nothing further left: stay put rather than wrapping somewhere surprising
  api.moveDir('left');  assert.equal(name(), 'tl', 'left wrapped unexpectedly');

  grid.remove();
  forced.clear();
  restore();
});

test('the left stick drives direction, not panel cycling', () => {
  restore();
  const before = api.S.region;
  press('KeyD'); tick(2); release('KeyD'); tick(1);
  assert.equal(api.S.region, before, 'horizontal stick changed panel');
});

test('the right stick scrolls the panel', () => {
  restore();
  const panel = document.getElementById('right');
  Object.defineProperty(panel, 'scrollHeight', { value: 2000, configurable: true });
  Object.defineProperty(panel, 'clientHeight', { value: 400, configurable: true });
  panel.scrollTop = 0;
  assert.equal(api.scroller(), panel, 'did not find the scrolling panel');

  press('ArrowDown'); tick(4); release('ArrowDown'); tick(1);
  assert.ok(panel.scrollTop > 0, `scrollTop stayed at ${panel.scrollTop}`);
  const down = panel.scrollTop;
  press('ArrowUp'); tick(4); release('ArrowUp'); tick(1);
  assert.ok(panel.scrollTop < down, 'up did not scroll back');
});

test('scrolling does not move the highlight', () => {
  restore();
  const before = api.S.items[api.S.index];
  press('ArrowDown'); tick(4); release('ArrowDown'); tick(1);
  assert.equal(api.S.items[api.S.index], before, 'the right stick moved focus');
});

test('the d-pad and the left stick produce identical movement', () => {
  // Same 2x2 grid, driven twice: once with the stick, once with the d-pad.
  const grid = document.createElement('div');
  grid.id = 'grid2';
  grid.innerHTML = ['tl', 'tr', 'bl', 'br']
    .map((n) => `<button data-description="${n}">${n}</button>`).join('');
  document.getElementById('center').appendChild(grid);
  const at = (sel, left, top) =>
    forced.set(document.querySelector(sel), { left, top, width: 80, height: 40 });
  at('[data-description="tl"]', 0, 0);
  at('[data-description="tr"]', 200, 0);
  at('[data-description="bl"]', 0, 200);
  at('[data-description="br"]', 200, 200);

  const centre = api.REGIONS.findIndex((r) => r.key === 'center');
  const name = () => api.S.items[api.S.index].getAttribute('data-description');
  const start = () => {
    api.S.region = centre; api.refreshItems(false); api.S.trail.length = 0;
    api.S.index = api.S.items.indexOf(document.querySelector('[data-description="tl"]'));
  };

  start();
  const viaStick = [];
  for (const k of ['KeyD', 'KeyS', 'KeyA', 'KeyW']) {
    press(k); tick(2); release(k); tick(1); viaStick.push(name());
  }

  start();
  const viaDpad = [];
  const DPAD = { right: 15, down: 13, left: 14, up: 12 };
  for (const dir of ['right', 'down', 'left', 'up']) {
    gamepad.buttons[DPAD[dir]].pressed = true; tick(2);
    gamepad.buttons[DPAD[dir]].pressed = false; tick(1);
    viaDpad.push(name());
  }

  assert.deepEqual(viaDpad, viaStick, 'd-pad and stick diverged');
  assert.deepEqual(viaStick, ['tr', 'br', 'bl', 'tl'], `stick path: ${viaStick}`);

  grid.remove(); forced.clear(); restore();
});

// --------------------------------------------------------------- report
let bad = 0;
for (const [st, name] of T) {
  if (st !== 'ok') bad++;
  console.log(`${st === 'ok' ? ' ok ' : 'FAIL'}  ${name}`);
}
console.log(`\n${T.length - bad}/${T.length} passed`);
process.exit(bad ? 1 : 0);
