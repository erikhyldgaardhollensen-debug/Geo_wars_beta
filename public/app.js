import { WorldMap } from './map.js';

// ---------- constants ----------
const CONT = { EU: 'Europe', AS: 'Asia', AF: 'Africa', NA: 'North America', SA: 'South America', OC: 'Oceania' };
const ALL = Object.keys(CONT);
const MODES = {
  modern: { year: 'Today', name: 'Classic', text: 'The modern political map, with current countries and borders.' },
  y1935: { year: '1935', name: 'Pre-World War II', text: 'Danzig, Manchukuo and Italian Istria. Borders as of July 1935.' },
  ww1: { year: '1914', name: 'World War I', text: 'Empires on the eve of the fighting. Borders as of August 1914.' },
  postwar: { year: '1949', name: 'After World War II', text: 'Two Germanys, two Koreas and new states. Borders as of December 1949.' },
};
const TIMERS = { pick: 'Choose a secret country', ask: 'Write a question', answer: 'Answer a question', guess: 'Submit a country guess' };
const LIMITS = { pick: [15, 300], ask: [10, 300], answer: [10, 300], guess: [10, 300] };

// ---------- small helpers ----------
const $ = (s) => document.querySelector(s);
function h(tag, props, ...kids) {
  const [name, ...cls] = tag.split('.');
  const el = document.createElement(name || 'div');
  if (cls.length) el.className = cls.join(' ');
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k in el && k !== 'list') el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  el.append(...kids.flat(Infinity).filter((x) => x != null && x !== false));
  return el;
}
const store = {
  get(k, d) { try { const v = localStorage.getItem('geowars.' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('geowars.' + k, JSON.stringify(v)); } catch { /* private mode */ } },
};
// The seat lives per tab, so a refresh rejoins and two tabs stay two players.
const seat = {
  get() { try { return JSON.parse(sessionStorage.getItem('geowars.seat')); } catch { return null; } },
  set(v) { try { v ? sessionStorage.setItem('geowars.seat', JSON.stringify(v)) : sessionStorage.removeItem('geowars.seat'); } catch { /* ignore */ } },
};
function toast(msg) {
  const el = h('div', { textContent: msg });
  $('#toasts').append(el);
  while ($('#toasts').children.length > 3) $('#toasts').firstChild.remove();
  setTimeout(() => el.remove(), 4200);
}
const fold = (s) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

const prefs = { name: store.get('name', ''), sound: store.get('sound', true), labels: store.get('labels', true) };

// ---------- sound ----------
let audio;
function tone(notes, type = 'triangle', vol = 0.12) {
  if (!prefs.sound) return;
  try {
    audio ??= new AudioContext();
    if (audio.state === 'suspended') audio.resume();
    let t = audio.currentTime;
    for (const [f, d] of notes) {
      const o = audio.createOscillator();
      const g = audio.createGain();
      o.type = type; o.frequency.value = f;
      g.gain.setValueAtTime(vol, t); g.gain.exponentialRampToValueAtTime(0.0001, t + d);
      o.connect(g).connect(audio.destination); o.start(t); o.stop(t + d);
      t += d * 0.7;
    }
  } catch { /* no audio available */ }
}
const sfx = {
  turn: () => tone([[523, 0.12], [784, 0.2]]), tick: () => tone([[1100, 0.05]], 'square', 0.03), note: () => tone([[440, 0.12]]),
  wrong: () => tone([[220, 0.16], [165, 0.28]]), win: () => tone([[523, 0.14], [659, 0.14], [784, 0.14], [1047, 0.45]]), lose: () => tone([[392, 0.2], [330, 0.2], [262, 0.45]]),
};

// ---------- app state ----------
const map = new WorldMap($('#map'), $('#tip'));
map.labels = prefs.labels;
let screen = 'menu';
let S = null; // latest view from the server
let prev = null;
let lan = null;
let skew = 0; // server clock minus ours
let bestPing = Infinity;
let online = false;
let chosen = null; // country highlighted for picking or guessing
let ruled = new Set();
let ruledKey = '';
let undo = [];
let drafts = { ask: '', answer: '' };
let search = '';
let previewMode = 'modern';
const inviteCode = (location.pathname.match(/^\/r\/([A-Za-z0-9]+)/) || [])[1]?.toUpperCase();

// ---------- connection ----------
let ws;
let retry = 0;
let outbox = [];
function connect() {
  ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws');
  ws.onopen = () => {
    online = true; retry = 0; bestPing = Infinity;
    const s = seat.get();
    if (s) raw({ t: 'resume', token: s.token });
    outbox.splice(0).forEach(raw);
    ping();
    if (S) drawBar();
  };
  ws.onmessage = (e) => receive(JSON.parse(e.data));
  ws.onclose = () => {
    const was = online;
    online = false;
    if (replaced) return;
    if (was && S) { toast('Connection lost. Reconnecting…'); drawBar(); }
    if (screen === 'queue') showMenu();
    setTimeout(connect, Math.min(5000, 400 * 2 ** retry++));
  };
}
let replaced = false;
const raw = (m) => ws.send(JSON.stringify(m));
function send(m) {
  if (online) raw(m);
  else if (['create', 'join', 'queue'].includes(m.t)) { outbox = [m]; toast('Connecting to the server…'); }
  else toast('You are offline. Reconnecting…');
}
const act = (t, extra) => send({ t, seq: S?.seq, ...extra });
const ping = () => online && raw({ t: 'ping', c: performance.now() });
setInterval(ping, 5000);
// Coming back from sleep or a locked phone: check the line straight away.
document.addEventListener('visibilitychange', () => { if (!document.hidden) { bestPing = Infinity; ping(); } });

function receive(m) {
  if (m.t === 'welcome') { lan = m.lan; skew = m.now - Date.now(); }
  else if (m.t === 'pong') {
    const rtt = performance.now() - m.c;
    if (rtt <= bestPing * 1.2) { bestPing = Math.min(bestPing, rtt); skew = m.now + rtt / 2 - Date.now(); }
  } else if (m.t === 'joined') {
    seat.set({ token: m.token, code: m.code });
    history.replaceState(null, '', '/r/' + m.code);
  } else if (m.t === 'gone') { seat.set(null); if (S) toast('That match has ended.'); S = null; history.replaceState(null, '', '/'); showMenu(); }
  else if (m.t === 'replaced') { replaced = true; S = null; showMessage('Opened in another tab', 'This match continues in the tab you opened last.', 'Play here instead', () => location.reload()); }
  else if (m.t === 'queued') showQueue();
  else if (m.t === 'error') {
    toast(m.message);
    if (m.for === 'join' && !S) showJoin(m.message);
  } else if (m.t === 'state') update(m.state);
}

function leave() {
  send({ t: 'leave' });
  seat.set(null);
  S = null; prev = null;
  history.replaceState(null, '', '/');
  showMenu();
}

// ---------- pool and marks ----------
const inPool = (c, s = S.settings) => (s.territories || c.sovereign) && c.continents.some((k) => s.continents.includes(k));
const pool = () => (map.data ? map.data.list.filter((c) => inPool(c)).sort((a, b) => a.name.localeCompare(b.name)) : []);
const me = () => S.players[S.you];
const op = () => S.players[1 - S.you];
const myTurn = () => S.turn === S.you;

function loadRuled() {
  const key = seat.get()?.token + me().secret + S.players[0].wins + S.players[1].wins;
  if (key === ruledKey) return;
  ruledKey = key; undo = [];
  let saved;
  try { saved = JSON.parse(sessionStorage.getItem('geowars.marks')); } catch { /* ignore */ }
  ruled = new Set(saved?.key === key ? saved.ids : []);
}
function setRuled(ids, on) {
  undo.push([...ruled]);
  if (undo.length > 60) undo.shift();
  for (const id of ids) on ? ruled.add(id) : ruled.delete(id);
  saveRuled();
}
function saveRuled() {
  try { sessionStorage.setItem('geowars.marks', JSON.stringify({ key: ruledKey, ids: [...ruled] })); } catch { /* ignore */ }
  drawMarks(); map.draw();
  if (S?.phase === 'guess' && myTurn()) drawResults();
}

// ---------- screens before a room ----------
function go(name, ...kids) {
  screen = name;
  document.body.dataset.screen = ['lobby', 'match'].includes(name) ? name : 'menu';
  $('#bar').hidden = name !== 'match';
  $('#marks')?.remove();
  $('#panel').replaceChildren(...kids.flat().filter(Boolean));
  if (!['lobby', 'match'].includes(name)) {
    map.paint = () => 'on'; map.onClick = null; map.describe = null;
    map.pad = innerWidth > 860 ? 430 : 0;
    map.setMode(previewMode).then(() => map.fit(null), mapError);
  } else map.pad = 0;
}
const mapError = () => toast('The map did not load. Check your connection and refresh.');
const back = (fn = showMenu) => h('button.link', { type: 'button', textContent: 'Back', onclick: fn });

// Ask for a name once, then carry on with whatever the player wanted to do.
function named(next) {
  if (prefs.name) return next();
  const input = h('input', { type: 'text', maxLength: 20, autocomplete: 'nickname', placeholder: 'e.g. Magellan' });
  go('name', h('form.section', { onsubmit: (e) => { e.preventDefault(); if (!input.value.trim()) return input.focus(); saveName(input.value); next(); } },
    h('h2', { textContent: 'What should we call you?' }), h('label.field', null, 'Player name', input),
    h('button.btn.main', { textContent: 'Continue' })), back());
  input.focus();
}
function saveName(v) { prefs.name = v.replace(/\s+/g, ' ').trim().slice(0, 20); store.set('name', prefs.name); }

function showMenu() {
  if (inviteCode && !showMenu.used) { showMenu.used = true; return showJoin(null, inviteCode); }
  previewMode = 'modern';
  const item = (t, fn) => h('button', { type: 'button', textContent: t, onclick: fn });
  go('menu', h('h1.logo', { textContent: 'GeoWars' }),
    h('p.lead', { textContent: 'Hide a country. Take turns asking questions. Find theirs before they find yours.' }),
    h('nav.menu', { 'aria-label': 'Main menu' }, item('Play online', () => named(() => showQuick())), item('Create game', () => named(() => create())), item('Join game', () => showJoin()), item('Game modes', showModes), item('Settings', showSettings)));
}
const create = (mode = store.get('settings', {})?.mode || 'modern') => send({ t: 'create', name: prefs.name, settings: { ...store.get('settings', {}), mode } });

function modeButtons(selected, onpick, extra = {}) {
  return Object.entries(MODES).map(([id, m]) => h('button.mode', { type: 'button', 'aria-pressed': String(id === selected), onclick: () => onpick(id), ...extra },
    h('span.year', { textContent: m.year }), h('b', { textContent: m.name }), h('small', { textContent: m.text })));
}
function showModes() {
  const draw = () => {
    go('modes', h('h2', { textContent: 'Game modes' }), h('p.note', { textContent: 'Same duel, four different worlds. Choose one to see its map.' }),
      h('div.modes', null, modeButtons(previewMode, (id) => { previewMode = id; draw(); $(`.mode[aria-pressed=true]`).focus(); })),
      h('button.btn.main', { type: 'button', textContent: `Create ${MODES[previewMode].name} game`, onclick: () => { const m = previewMode; named(() => create(m)); } }), back());
  };
  draw();
}
function showQuick() {
  let mode = 'any';
  const draw = () => {
    if (mode !== 'any') previewMode = mode;
    go('quick', h('h2', { textContent: 'Play online' }), h('p.note', { textContent: 'We pair you with the next player who is waiting. To play a friend, create a game instead.' }),
      h('div.modes', null, h('button.mode', { type: 'button', 'aria-pressed': String(mode === 'any'), onclick: () => { mode = 'any'; draw(); } }, h('span.year', { textContent: 'Any' }), h('b', { textContent: 'Any mode' }), h('small', { textContent: 'Fastest way to find an opponent.' })),
        modeButtons(mode, (id) => { mode = id; draw(); })),
      h('button.btn.main', { type: 'button', textContent: 'Find opponent', onclick: () => send({ t: 'queue', name: prefs.name, mode }) }), back());
  };
  draw();
}
function showQueue() {
  go('queue', h('h2', { textContent: 'Looking for an opponent' }), h('p.lead', { textContent: 'You will be moved to a room as soon as someone else joins.' }),
    h('button.btn', { type: 'button', textContent: 'Cancel', onclick: () => { send({ t: 'unqueue' }); showMenu(); } }));
}
function showJoin(error, code = '') {
  const c = h('input', { id: 'codeinput', type: 'text', maxLength: 5, autocomplete: 'off', autocapitalize: 'characters', spellcheck: false, value: code });
  const n = h('input', { type: 'text', maxLength: 20, value: prefs.name, autocomplete: 'nickname', placeholder: 'e.g. Magellan' });
  const submit = (e) => {
    e.preventDefault();
    if (c.value.trim().length < 5) return c.focus();
    if (!n.value.trim()) return n.focus();
    saveName(n.value);
    send({ t: 'join', code: c.value, name: prefs.name });
  };
  go('join', h('form.section', { onsubmit: submit, style: 'gap:18px' }, h('h2', { textContent: code ? 'You are invited' : 'Join game' }),
    error && h('p.offline', { textContent: error }),
    h('label.field', null, 'Room code', c), h('label.field', null, 'Player name', n), h('button.btn.main', { textContent: 'Join room' })), back(() => { history.replaceState(null, '', '/'); showMenu(); }));
  (code && !prefs.name ? n : c).focus();
}
function toggle(label, note, checked, onchange, disabled) {
  return h('label.switch', null, h('input', { type: 'checkbox', checked, disabled, onchange: (e) => onchange(e.target.checked) }), h('span', null, h('b', { textContent: label }), note && h('span.note', { textContent: note })));
}
function showSettings() {
  const n = h('input', { type: 'text', maxLength: 20, value: prefs.name, autocomplete: 'nickname', oninput: () => saveName(n.value) });
  go('settings', h('h2', { textContent: 'Settings' }), h('label.field', null, 'Player name', n),
    toggle('Sound', 'Turn alerts, last-seconds ticks and results.', prefs.sound, (v) => { prefs.sound = v; store.set('sound', v); if (v) sfx.turn(); }),
    toggle('Country names on the map', 'Turn off for a harder game.', prefs.labels, setLabels),
    h('p.note', { textContent: 'Timers, continents and the era belong to each match. The host sets them in the room.' }), back());
}
function setLabels(v) { prefs.labels = v; store.set('labels', v); map.labels = v; map.draw(); }
function showMessage(title, text, btn, fn) { go('msg', h('h2', { textContent: title }), h('p.lead', { textContent: text }), h('button.btn.main', { type: 'button', textContent: btn, onclick: fn })); }

// ---------- incoming state ----------
async function update(state) {
  prev = S;
  S = state;
  S.at = Date.now();
  try { if (map.data?.mode !== S.settings.mode) await map.setMode(S.settings.mode); } catch { mapError(); }
  if (S !== state) return; // something newer arrived while the map loaded
  if (S.phase === 'lobby') return drawLobby();
  drawMatch();
}

// ---------- lobby ----------
function inviteUrl() {
  const local = /^(localhost|127\.|\[::1\])/.test(location.host);
  return (local && lan ? lan : location.origin) + '/r/' + S.code;
}
async function copy(text, btn, label) {
  try { await navigator.clipboard.writeText(text); }
  catch {
    const t = h('textarea', { value: text }); document.body.append(t); t.select();
    const ok = document.execCommand('copy'); t.remove();
    if (!ok) return toast(text);
  }
  btn.textContent = 'Copied'; setTimeout(() => { btn.textContent = label; }, 1500);
}
function change(patch) {
  const s = { ...S.settings, ...patch, timers: { ...S.settings.timers, ...patch.timers } };
  store.set('settings', s);
  S.settings = s; // show it at once; the server confirms
  send({ t: 'settings', settings: s });
}
function drawLobby() {
  const s = S.settings;
  const host = S.host;
  const guest = S.players[1];
  const fresh = screen !== 'lobby';
  const scroll = fresh ? 0 : $('#panel').scrollTop;
  const focus = document.activeElement?.dataset?.k;
  const count = pool().length;
  if (prev && prev.players.length < S.players.length && !fresh) sfx.note();
  chosen = null; search = ''; drafts = { ask: '', answer: '' };

  const person = (p, i) => p
    ? h(i === S.you ? 'div.me' : 'div.op', null, h('b', { textContent: p.name }), h('span', { textContent: (i === S.you ? 'You, ' : '') + (!p.connected ? 'reconnecting…' : i === 0 ? 'host, connected' : p.ready ? 'ready' : 'connected, not ready') }))
    : h('div.empty', null, h('b', { textContent: 'Empty seat' }), h('span', { textContent: 'Waiting for opponent' }));
  const copyBtn = (label, text) => h('button.btn.small', { type: 'button', textContent: label, onclick: (e) => copy(text(), e.target, label) });
  const step = (k, d) => {
    const v = s.timers[k];
    const nv = Math.min(LIMITS[k][1], Math.max(LIMITS[k][0], d > 0 ? Math.floor(v / 5) * 5 + 5 : Math.ceil(v / 5) * 5 - 5));
    return h('button', { type: 'button', textContent: d > 0 ? '+' : '−', 'data-k': k + d, 'aria-label': `${d > 0 ? 'More' : 'Less'} time: ${TIMERS[k]}`, disabled: !host || nv === v, onclick: () => { change({ timers: { [k]: nv } }); } });
  };
  const toggleCont = (k) => change({ continents: ALL.filter((c) => (c === k ? !s.continents.includes(k) : s.continents.includes(c))) });
  let hint;
  if (!guest) hint = 'Send the code or link to your opponent to begin.';
  else if (count < 2) hint = host ? 'Select at least one continent with two or more countries.' : 'The host is still choosing continents.';
  else if (host) hint = guest.ready ? `${guest.name} is ready.` : `Waiting for ${guest.name} to press Ready.`;
  else hint = me().ready ? 'Waiting for the host to start.' : 'Check the settings, then press Ready.';

  go('lobby',
    h('div.head', null, h('div', null, h('span.note', { textContent: S.isPublic ? 'Matched online, room' : 'Room code' }), h('div.code', { textContent: S.code })),
      h('div', { style: 'display:grid;gap:8px' }, copyBtn('Copy code', () => S.code), copyBtn('Copy invite link', inviteUrl))),
    h('div.players', null, person(S.players[0], 0), person(S.players[1], 1)),
    !host && h('p.note', { textContent: `${S.players[0].name} is the host and chooses the settings. You see every change as it happens.` }),
    h('section.section', null, h('h3', { textContent: 'Game mode' }), h('div.modes.compact', { role: 'radiogroup', 'aria-label': 'Game mode' },
      Object.entries(MODES).map(([id, m]) => h('button.mode', { type: 'button', role: 'radio', 'data-k': id, 'aria-checked': String(id === s.mode), disabled: !host, onclick: () => change({ mode: id }) }, h('span.year', { textContent: m.year }), h('b', { textContent: m.name }))))),
    h('section.section', null, h('div.head', null, h('h3', { textContent: 'Continents' }), h('div.row', null,
      h('button.btn.small', { type: 'button', 'data-k': 'all', textContent: 'Select all', disabled: !host || s.continents.length === 6, onclick: () => change({ continents: ALL }) }),
      h('button.btn.small', { type: 'button', 'data-k': 'none', textContent: 'Clear all', disabled: !host || !s.continents.length, onclick: () => change({ continents: [] }) }))),
    h('div.conts', null, ALL.map((k) => h('button.cont', { type: 'button', 'data-k': k, 'aria-pressed': String(s.continents.includes(k)), disabled: !host, textContent: CONT[k], onclick: () => toggleCont(k) }))),
    s.mode !== 'modern' && toggle('Include colonies and territories', 'Turn off to play with independent states only.', s.territories, (v) => change({ territories: v }), !host),
    h('p.note.num', { textContent: `${count} ${count === 1 ? 'country' : 'countries'} in play.` })),
    h('section.section', null, h('h3', { textContent: 'Timers' }), h('div.timers', null, Object.entries(TIMERS).map(([k, label]) => [h('span', { textContent: label }), h('div.stepper', null, step(k, -1), h('output.num', { textContent: s.timers[k] + ' s' }), step(k, 1))]))),
    h('div.foot', null, h('p.note', { textContent: hint }), h('div.row', null,
      host ? h('button.btn.main.grow', { type: 'button', textContent: 'Start match', 'data-k': 'go', disabled: !guest?.ready || !guest.connected || count < 2, onclick: () => act('start') })
        : h('button.btn.main.grow', { type: 'button', textContent: me().ready ? 'Not ready' : 'Ready', 'data-k': 'go', disabled: count < 2, onclick: () => act('ready', { value: !me().ready }) }),
      h('button.btn.quiet', { type: 'button', textContent: 'Leave', onclick: leave }))));
  $('#panel').scrollTop = scroll;
  if (focus) $(`[data-k="${focus}"]`)?.focus({ preventScroll: true });

  map.paint = (c) => (inPool(c) ? 'on' : 'off');
  map.onClick = host ? (c) => { if (c) toggleCont(s.continents.includes(c.continents[0]) || !c.continents.some((k) => s.continents.includes(k)) ? c.continents[0] : c.continents[1]); } : null;
  map.describe = (c) => ({ title: c.name, note: [c.ruler, c.continents.map((k) => CONT[k]).join(' and ')].filter(Boolean).join('. ') });
  const p = prev?.settings;
  if (fresh || !p || p.mode !== s.mode || p.continents.join() !== s.continents.join() || map.lastFit !== s.continents.join()) { map.lastFit = s.continents.join(); map.fit(s.continents); }
  map.draw();
}

// ---------- match ----------
let composerKey = '';
function drawMatch() {
  const fresh = screen !== 'match';
  const phaseChanged = fresh || prev?.seq !== S.seq;
  if (fresh) {
    go('match', h('div', { id: 'top' }), h('div.log', { id: 'log', role: 'log', 'aria-label': 'Questions and answers' }), h('div', { id: 'composer', style: 'display:contents' }));
    composerKey = '';
    map.fit(S.settings.continents, false);
  }
  loadRuled();
  if (phaseChanged) {
    if (['over', 'lobby', 'pick'].includes(prev?.phase) && S.phase !== 'over') { chosen = null; map.fit(S.settings.continents); }
    if (S.phase === 'pick' || S.phase === 'ask') { chosen = null; search = ''; }
    cue();
  }
  map.paint = paint;
  map.onClick = clickCountry;
  map.describe = describe;
  drawBar(); drawTop(); drawComposer(); drawLog(); drawMarks(); map.draw();
  document.title = S.phase !== 'over' && needsMe() ? 'Your move | GeoWars' : 'GeoWars';
}
const needsMe = () => (S.phase === 'pick' ? !me().picked : S.phase === 'answer' ? !myTurn() : S.phase !== 'over' && myTurn());

function cue() {
  const last = S.history.at(-1);
  if (S.phase === 'over') return prev && prev.phase !== 'over' && (S.result.winner === S.you ? sfx.win() : sfx.lose());
  if (last?.kind === 'guess' && prev && prev.history.length < S.history.length) return sfx.wrong();
  if (needsMe()) sfx.turn();
}

function paint(c) {
  if (S.phase === 'lobby') return 'on';
  if (S.phase === 'over') {
    if (c.id === op().secret) return 'them';
    if (c.id === me().secret) return 'you';
    return inPool(c) ? 'on' : 'off';
  }
  if (!inPool(c)) return 'off';
  if (c.id === chosen) return 'pick';
  return S.phase !== 'pick' && ruled.has(c.id) ? 'out' : 'on';
}
const choosing = () => (S.phase === 'pick' && !me().picked) || (S.phase === 'guess' && myTurn());
function describe(c) {
  if (!inPool(c)) return { title: c.name, note: 'Not in this match' };
  let note = c.ruler;
  if (S.phase !== 'pick' && S.phase !== 'over' && !choosing()) note = (note ? note + '. ' : '') + (ruled.has(c.id) ? 'Ruled out, click to restore' : 'Click to rule out');
  return { title: c.name, note };
}
function clickCountry(c) {
  if (!c || !inPool(c) || S.phase === 'over') return;
  if (choosing()) { choose(c.id); return; }
  if (S.phase === 'pick') return;
  setRuled([c.id], !ruled.has(c.id));
}
function choose(id, pan) {
  chosen = id;
  drawResults(); map.draw();
  if (pan) map.fit({ ids: [id] });
}

function drawBar() {
  if (screen !== 'match' || !S) return;
  const side = (i, cls) => {
    const p = S.players[i];
    const live = S.phase === 'over' ? S.result.winner === i : S.phase === 'pick' ? !p.picked : S.phase === 'answer' ? S.turn !== i : S.turn === i;
    let st = 'Connected';
    if (!p.connected) st = S.phase === 'over' ? 'Left' : `Offline, ${Math.max(0, Math.ceil(((p.awayMs || 0) - (Date.now() - S.at)) / 1000))} s to return`;
    else if (S.phase === 'pick') st = p.picked ? 'Country locked in' : 'Choosing a country';
    else if (S.phase === 'answer' && live) st = 'Answering';
    else if (S.phase === 'ask' && live) st = 'Asking';
    else if (S.phase === 'guess' && live) st = 'Guessing';
    if (i === S.you && !online) st = 'Reconnecting…';
    const who = h('div.who', null, h('b', { textContent: p.name + (i === S.you ? ' (you)' : '') }), h('span', { textContent: st }));
    const w = h('span.wins', { textContent: p.wins, title: 'Matches won', 'aria-label': `${p.wins} matches won` });
    return h(`div.side.${cls}${live ? '.live' : ''}`, null, cls === 'me' ? [who, w] : [w, who]);
  };
  const text = S.phase === 'over' ? 'Match over' : S.deadline == null ? 'Clock paused'
    : S.phase === 'pick' ? (me().picked ? `Waiting for ${op().name}` : 'Choose your country')
      : S.phase === 'ask' ? (myTurn() ? 'Your turn to ask' : `${op().name} is asking`)
        : S.phase === 'answer' ? (myTurn() ? `${op().name} is answering` : 'Your turn to answer')
          : myTurn() ? 'Make your guess' : `${op().name} is guessing`;
  $('#bar').replaceChildren(side(S.you, 'me'), h('div', { id: 'clock', role: 'timer' }, h('span.t'), h('span.s', { textContent: text })), side(1 - S.you, 'op'), h('div', { id: 'fuse' }, h('i')));
  tick();
}

let lastSec = null;
let sentFor = -1;
function tick() {
  if (screen !== 'match' || !S) return;
  const t = $('#clock .t');
  if (!t) return;
  if (S.phase === 'over') { t.textContent = ''; $('#fuse').hidden = true; return; }
  const left = Math.max(0, S.deadline == null ? S.remaining : S.deadline - (Date.now() + skew));
  const sec = Math.ceil(left / 1000);
  t.textContent = sec >= 60 ? `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}` : sec;
  $('#clock').classList.toggle('low', sec <= 10);
  $('#fuse i').style.transform = `scaleX(${S.duration ? left / S.duration : 0})`;
  if (sec !== lastSec) { lastSec = sec; if (sec <= 5 && sec > 0 && S.deadline != null && needsMe()) sfx.tick(); }
  // Hand in whatever has been written just before the server closes the phase.
  if (left < 450 && S.deadline != null && sentFor !== S.seq && needsMe()) {
    sentFor = S.seq;
    if ((S.phase === 'ask' || S.phase === 'answer') && drafts[S.phase].trim().length > 1) act(S.phase, { text: drafts[S.phase] });
    if (S.phase === 'pick' && chosen) act('pick', { id: chosen });
    if (S.phase === 'guess' && chosen) act('guess', { id: chosen });
  }
}
setInterval(tick, 100);
setInterval(() => { if (S && S.phase !== 'over' && S.players.some((p) => !p.connected)) drawBar(); }, 1000);

function drawTop() {
  const el = $('#top');
  if (S.phase === 'over') {
    const win = S.result.winner === S.you;
    const a = S.players[S.result.winner].name;
    const b = S.players[1 - S.result.winner].name;
    const why = { guessed: win ? `You found ${op().secretName}.` : `${a} found your country.`, left: `${b} left the match.`, disconnected: `${b} lost connection for too long.`, timeouts: `${b} ran out of time three times in a row.` }[S.result.reason];
    const cell = (p, cls, t) => h('div.' + cls, null, h('span', { textContent: t }), h('b', { textContent: p.secretName || 'Not chosen' }));
    el.replaceChildren(h(`div.verdict.${win ? 'win' : 'lose'}`, null, h('h2', { textContent: win ? 'You win' : `${a} wins` }), h('p', { textContent: why })),
      h('div.reveal', null, cell(me(), 'me', 'Your country'), cell(op(), 'op', `${op().name}'s country`)));
    if (prev?.phase !== 'over') map.fit({ ids: [me().secret, op().secret].filter(Boolean) });
    return;
  }
  const labels = h('button.link.end', { type: 'button', style: 'font-size:15px;align-self:auto', textContent: prefs.labels ? 'Hide names' : 'Show names', onclick: () => { setLabels(!prefs.labels); drawTop(); } });
  el.replaceChildren(h('div.mine', null, me().secretName ? h('span', null, 'Your country: ', h('b', { textContent: me().secretName }), me().autoPicked ? ' (picked for you)' : '') : h('span', { textContent: `${MODES[S.settings.mode].name}, ${pool().length} countries` }), labels,
    h('button.link', { type: 'button', style: 'font-size:15px;align-self:auto', textContent: 'Leave', onclick: confirmLeave })));
}
function confirmLeave(e) {
  const b = e.target;
  if (b.dataset.sure) return leave();
  b.dataset.sure = 1; b.textContent = 'Leave and lose?';
  setTimeout(() => { delete b.dataset.sure; b.textContent = 'Leave'; }, 3000);
}

function drawLog() {
  const log = $('#log');
  const stick = log.scrollHeight - log.scrollTop - log.clientHeight < 60 || prev?.history.length !== S.history.length || prev?.seq !== S.seq;
  const side = (i) => (i === S.you ? 'from-you' : 'from-them');
  const who = (i) => (i === S.you ? 'You' : S.players[i].name);
  const items = S.history.map((x) => {
    if (x.kind === 'question') {
      const a = 1 - x.by;
      return h('div.qa', null, h('div.bubble.' + side(x.by), null, h('small', { textContent: who(x.by) }), x.text),
        x.answer != null ? h('div.bubble.ans.' + side(a), null, h('small', { textContent: who(a) }), x.answer)
          : x.timedOut ? h('p.event', { textContent: `${who(a)} did not answer in time. ${who(x.by)} ${x.by === S.you ? 'get' : 'gets'} another turn.` })
            : h('div.bubble.ans.pending.' + side(a), null, 'Waiting for an answer…'));
    }
    if (x.kind === 'guess') return h('p.event', null, `${who(x.by)} guessed `, h('b', { textContent: x.name }), x.correct ? '. Correct!' : '. Wrong.');
    return h('p.event', { textContent: `${who(x.by)} ran out of time${x.what === 'guess' ? ' to guess' : ''}.` });
  });
  if (!items.length) items.push(h('p.empty', { textContent: S.phase === 'pick' ? 'Questions and answers will appear here once both countries are locked in.' : 'No questions yet.' }));
  log.replaceChildren(...items);
  if (stick) log.scrollTop = log.scrollHeight;
}

function drawComposer() {
  const key = [S.phase, S.seq, me().picked, S.phase === 'over' && [me().again, op().again, S.opponentGone, S.host].join()].join('|');
  if (key === composerKey) return; // keep what the player is typing
  composerKey = key;
  const box = $('#composer');
  const put = (on, ...kids) => box.replaceChildren(h('div.compose' + (on ? '.on' : ''), null, ...kids));
  const writer = (kind, title, placeholder, button, before, after) => {
    const input = h('input', { type: 'text', maxLength: 200, placeholder, value: drafts[kind], autocomplete: 'off', 'aria-label': title, oninput: () => { drafts[kind] = input.value; } });
    const submit = (text) => { if (!text.trim()) return input.focus(); act(kind, { text }); drafts[kind] = ''; };
    put(true, h('h3', { textContent: title }), before?.(submit), h('form.row', { style: 'flex-wrap:nowrap', onsubmit: (e) => { e.preventDefault(); submit(input.value); } }, input, h('button.btn.main', { textContent: button })), after);
    if (matchMedia('(hover:hover)').matches) input.focus();
  };
  if (S.phase === 'over') {
    const names = op().name;
    return put(false,
      S.opponentGone ? h('p', { textContent: `${names} has left the room.` }) : op().again && !me().again ? h('p', { textContent: `${names} wants to play again.` }) : me().again && h('p', { textContent: `Waiting for ${names}…` }),
      h('div.row', null, !S.opponentGone && h('button.btn.main.grow', { type: 'button', textContent: 'Play again', disabled: me().again, onclick: () => act('again') }),
        S.host && h('button.btn' + (S.opponentGone ? '.main.grow' : ''), { type: 'button', textContent: S.opponentGone ? 'Back to room' : 'Change settings', onclick: () => act('lobby') }),
        h('button.btn.quiet', { type: 'button', textContent: 'Main menu', onclick: leave })));
  }
  if (S.phase === 'pick') {
    if (me().picked) return put(false, h('h3', { textContent: 'Locked in' }), h('p.note', { textContent: `The match starts when ${op().name} has chosen.` }));
    return picker('Choose your secret country', 'Lock in', 'pick', 'Click the map or search. If time runs out, a random country is chosen for you.');
  }
  if (S.phase === 'ask') {
    if (!myTurn()) return put(false, h('p.note', { textContent: `${op().name} is writing a question. Click countries on the map to rule them out.` }));
    return writer('ask', 'Ask a question', 'Is it a landlocked country?', 'Ask', null,
      h('div.row', null, h('span.note.grow', { textContent: 'Think you know it?' }), h('button.btn.small', { type: 'button', textContent: 'Guess instead', onclick: () => act('startGuess') })));
  }
  if (S.phase === 'answer') {
    if (myTurn()) return put(false, h('p.note', { textContent: `Waiting for ${op().name} to answer.` }));
    const q = S.history.at(-1).text;
    return writer('answer', 'Answer honestly', 'Or write your own answer', 'Send', (submit) => [h('p.asked', { textContent: q }), h('div.quick', null, ['Yes', 'No', 'Partly', 'Not sure'].map((a) => h('button.btn.small', { type: 'button', textContent: a, onclick: () => submit(a) })))]
      .reduce((f, x) => (f.append(x), f), document.createDocumentFragment()), h('p.note', { textContent: `${me().secretName} is revealed when the match ends, along with every answer.` }));
  }
  if (!myTurn()) return put(false, h('p.note', { textContent: `${op().name} is choosing a country to guess.` }));
  picker(`Guess ${op().name}'s country`, 'Submit guess', 'guess', 'A wrong guess ends your turn.');

  function picker(title, button, action, note) {
    const input = h('input', { type: 'text', placeholder: 'Search countries', value: search, autocomplete: 'off', 'aria-label': 'Search countries', oninput: () => { search = input.value; drawResults(); } });
    const go2 = () => { if (chosen) act(action, { id: chosen }); };
    put(true, h('h3', { textContent: title }), h('form', { onsubmit: (e) => { e.preventDefault(); const first = $('#results button'); if (first && search) choose(first.dataset.id, true); } }, input),
      h('div.results', { id: 'results' }), h('p.note', { textContent: note }), h('button.btn.main', { id: 'confirm', type: 'button', 'data-label': button, onclick: go2 }));
    drawResults();
    if (matchMedia('(hover:hover)').matches) input.focus();
  }
}
function drawResults() {
  const box = $('#results');
  if (!box) return;
  const q = fold(search.trim());
  let list = pool().filter((c) => !q || fold(c.name).includes(q));
  if (q) list.sort((a, b) => fold(b.name).startsWith(q) - fold(a.name).startsWith(q));
  if (S.phase === 'guess') list = [...list.filter((c) => !ruled.has(c.id)), ...list.filter((c) => ruled.has(c.id))];
  const top = box.scrollTop;
  box.replaceChildren(...(list.length ? list.map((c) => h('button' + (S.phase === 'guess' && ruled.has(c.id) ? '.struck' : ''), { type: 'button', 'data-id': c.id, 'aria-pressed': String(c.id === chosen), onclick: () => choose(c.id, true) }, c.name, c.ruler && h('small', { textContent: c.ruler }))) : [h('p', { textContent: 'No country in this match has that name.' })]));
  box.scrollTop = top;
  const sel = box.querySelector('[aria-pressed=true]');
  if (sel && (sel.offsetTop - box.offsetTop < box.scrollTop || sel.offsetTop - box.offsetTop > box.scrollTop + box.clientHeight - 30)) box.scrollTop = sel.offsetTop - box.offsetTop - 60;
  const c = chosen && map.data.byId.get(chosen);
  const b = $('#confirm');
  b.disabled = !c;
  b.textContent = c ? `${b.dataset.label}: ${c.name}` : b.dataset.label;
  b.style.whiteSpace = 'normal';
}

function drawMarks() {
  $('#marks')?.remove();
  if (screen !== 'match' || !['ask', 'answer', 'guess'].includes(S.phase)) return;
  const all = pool();
  const left = all.filter((c) => !ruled.has(c.id)).length;
  const conts = S.settings.continents.length > 1 ? S.settings.continents : [];
  $('#mapbox').append(h('div', { id: 'marks' }, h('span.count.num', { textContent: `${left} of ${all.length} possible` }),
    conts.map((k) => {
      const ids = all.filter((c) => c.continents.includes(k)).map((c) => c.id);
      if (!ids.length) return null;
      const out = ids.every((i) => ruled.has(i));
      return h('button.chip', { type: 'button', 'aria-pressed': String(out), title: out ? `Restore ${CONT[k]}` : `Rule out ${CONT[k]}`, textContent: CONT[k], onclick: () => setRuled(ids, !out) });
    }),
    h('button.chip', { type: 'button', textContent: 'Undo', disabled: !undo.length, onclick: () => { ruled = new Set(undo.pop()); saveRuled(); } })));
}

// ---------- start ----------
$('#maptools').addEventListener('click', (e) => {
  const z = e.target.closest('button')?.dataset.z;
  if (z === 'in') map.zoomBy(1.7);
  if (z === 'out') map.zoomBy(1 / 1.7);
  if (z === 'fit') map.fit(S ? S.settings.continents : null);
});
addEventListener('pointerdown', () => { if (audio?.state === 'suspended') audio.resume(); });
document.fonts.load('600 14px "Sofia Sans Extra Condensed"').then(() => map.draw());
if (seat.get()) { showMenu.used = true; showMessage('Rejoining your match', 'One moment…', 'Back to menu', () => leave()); } else showMenu();
connect();
