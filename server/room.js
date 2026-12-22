'use strict';
// One match between two players. All rules, secrets and clocks live here;
// browsers only send requests and draw the view they are given.
const crypto = require('crypto');
const { CONTINENTS, MODES, countries, pool } = require('./maps');

const LIMITS = { pick: [15, 300], ask: [10, 300], answer: [10, 300], guess: [10, 300] };
const DEFAULTS = {
  mode: 'modern',
  continents: [...CONTINENTS],
  territories: true,
  timers: { pick: 90, ask: 30, answer: 30, guess: 60 },
};
const MAX_STRIKES = 3; // timeouts in a row before forfeiting
const AWAY_BUDGET = 90_000; // total time a player may be disconnected per match
const LOBBY_GRACE = 60_000;
const LIVE = ['pick', 'ask', 'answer', 'guess'];

class RuleError extends Error {}
const fail = (msg) => { throw new RuleError(msg); };

const cleanText = (s, max) =>
  String(s ?? '').replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
const cleanName = (s) => cleanText(s, 20) || 'Player';

function cleanSettings(input, base = DEFAULTS) {
  const s = { ...base, timers: { ...base.timers }, continents: [...base.continents] };
  if (!input || typeof input !== 'object') return s;
  if (MODES.includes(input.mode)) s.mode = input.mode;
  if (Array.isArray(input.continents)) s.continents = CONTINENTS.filter((c) => input.continents.includes(c));
  if (typeof input.territories === 'boolean') s.territories = input.territories;
  for (const k of Object.keys(LIMITS)) {
    const v = Math.round(Number(input.timers?.[k]));
    if (Number.isFinite(v)) s.timers[k] = Math.min(LIMITS[k][1], Math.max(LIMITS[k][0], v));
  }
  return s;
}

class Room {
  constructor(code, { settings, isPublic = false, onChange = () => {}, onEmpty = () => {} } = {}) {
    this.code = code;
    this.isPublic = isPublic;
    this.settings = cleanSettings(settings);
    this.players = []; // [host, guest]
    this.phase = 'lobby';
    this.onChange = onChange;
    this.onEmpty = onEmpty;
    this.seq = 0;
    this.starter = crypto.randomInt(2);
    this.resetMatch();
  }

  resetMatch() {
    this.clearClock();
    this.history = [];
    this.turn = 0;
    this.result = null;
    this.pool = null;
    for (const p of this.players) Object.assign(p, { secret: null, autoPicked: false, strikes: 0, awayLeft: AWAY_BUDGET, again: false, ready: false });
  }

  // ---- people ----
  addPlayer(name) {
    if (this.players.length >= 2) fail('That room already has two players.');
    const p = {
      token: crypto.randomBytes(18).toString('base64url'), name: cleanName(name), connected: true, ready: false, wins: 0,
      secret: null, autoPicked: false, strikes: 0, awayLeft: AWAY_BUDGET, again: false, awayTimer: null, awaySince: 0,
    };
    if (this.players[0]?.name === p.name) p.name = p.name.slice(0, 18) + ' 2';
    this.players.push(p);
    this.changed();
    return p;
  }

  disconnect(p) {
    if (!this.players.includes(p) || !p.connected) return;
    p.connected = false;
    p.awaySince = Date.now();
    clearTimeout(p.awayTimer);
    if (LIVE.includes(this.phase)) {
      this.pause();
      p.awayTimer = setTimeout(() => {
        if (LIVE.includes(this.phase)) this.finish(1 - this.players.indexOf(p), 'disconnected');
        this.remove(p);
      }, Math.max(0, p.awayLeft));
    } else {
      p.awayTimer = setTimeout(() => this.remove(p), LOBBY_GRACE);
    }
    this.changed();
  }

  reconnect(p) {
    clearTimeout(p.awayTimer);
    if (!p.connected) {
      p.connected = true;
      if (LIVE.includes(this.phase)) p.awayLeft -= Date.now() - p.awaySince;
    }
    if (this.players.every((x) => x.connected)) this.resume();
    this.changed();
  }

  leave(p) {
    if (!this.players.includes(p)) return;
    if (LIVE.includes(this.phase) && this.players.length === 2) this.finish(1 - this.players.indexOf(p), 'left');
    this.remove(p);
  }

  remove(p) {
    const i = this.players.indexOf(p);
    if (i < 0) return;
    clearTimeout(p.awayTimer);
    if (this.phase === 'over' && this.players.length === 2) {
      // Keep the finished match on screen for whoever stays.
      this.finalView = { players: this.players.map((x) => ({ ...x })), left: i };
      const stay = this.players[1 - i];
      stay.finalIndex = 1 - i;
    }
    this.players.splice(i, 1);
    for (const q of this.players) { q.ready = false; q.again = false; }
    if (!this.players.length) { this.clearClock(); this.phase = 'closed'; this.onEmpty(this); return; }
    this.changed();
  }

  // ---- lobby ----
  updateSettings(p, input) {
    this.need('lobby');
    if (p !== this.players[0]) fail('Only the host can change the match settings.');
    this.settings = cleanSettings(input, this.settings);
    if (this.players[1]) this.players[1].ready = false;
    this.changed();
  }

  setReady(p, v) {
    this.need('lobby');
    p.ready = !!v;
    this.changed();
  }

  start(p) {
    this.need('lobby');
    if (p !== this.players[0]) fail('Only the host can start the match.');
    if (this.players.length < 2) fail('Waiting for a second player.');
    if (!this.players.every((x) => x.connected)) fail('Your opponent is offline right now.');
    if (!this.players[1].ready) fail('Your opponent is not ready yet.');
    this.begin();
  }

  begin() {
    const chosen = pool(this.settings);
    if (chosen.size < 2) fail('Choose at least one continent with two or more countries.');
    this.resetMatch();
    this.pool = chosen;
    this.starter = 1 - this.starter;
    this.turn = this.starter;
    this.setPhase('pick', this.settings.timers.pick);
  }

  // ---- match ----
  pick(p, id) {
    this.need('pick');
    if (p.secret) fail('Your country is already locked in.');
    if (!this.pool.has(id)) fail('That country is not part of this match.');
    p.secret = id;
    if (this.players.every((x) => x.secret)) this.nextTurn(this.turn);
    else this.changed();
  }

  ask(p, text) {
    this.need('ask', p);
    text = cleanText(text, 200);
    if (text.length < 2) fail('Write a question first.');
    p.strikes = 0;
    this.history.push({ kind: 'question', by: this.turn, text, answer: null });
    this.setPhase('answer', this.settings.timers.answer);
  }

  answer(p, text) {
    this.need('answer');
    if (p !== this.players[1 - this.turn]) fail('This question is for your opponent.');
    text = cleanText(text, 200);
    if (!text) fail('Write an answer first.');
    p.strikes = 0;
    this.history.at(-1).answer = text;
    this.nextTurn(1 - this.turn);
  }

  startGuess(p) {
    this.need('ask', p);
    this.setPhase('guess', this.settings.timers.guess);
  }

  guess(p, id) {
    if (this.phase === 'ask') this.need('ask', p); else this.need('guess', p);
    if (!this.pool.has(id)) fail('That country is not part of this match.');
    p.strikes = 0;
    const correct = this.players[1 - this.turn].secret === id;
    this.history.push({ kind: 'guess', by: this.turn, country: id, name: this.pool.get(id).name, correct });
    if (correct) this.finish(this.turn, 'guessed');
    else this.nextTurn(1 - this.turn);
  }

  nextTurn(turn) {
    this.turn = turn;
    this.setPhase('ask', this.settings.timers.ask);
  }

  expire() {
    if (this.phase === 'pick') {
      const ids = [...this.pool.keys()];
      for (const p of this.players) if (!p.secret) { p.secret = ids[crypto.randomInt(ids.length)]; p.autoPicked = true; }
      return this.nextTurn(this.turn);
    }
    const who = this.phase === 'answer' ? 1 - this.turn : this.turn;
    const p = this.players[who];
    p.strikes++;
    if (this.phase === 'answer') this.history.at(-1).timedOut = true;
    else this.history.push({ kind: 'timeout', by: who, what: this.phase });
    if (p.strikes >= MAX_STRIKES) return this.finish(1 - who, 'timeouts');
    // Not answering must never pay off: the asker gets another turn.
    this.nextTurn(this.phase === 'answer' ? this.turn : 1 - this.turn);
  }

  finish(winner, reason) {
    this.clearClock();
    this.result = { winner, reason };
    this.players[winner].wins++;
    this.phase = 'over';
    this.seq++;
    this.changed();
  }

  playAgain(p) {
    this.need('over');
    if (this.players.length < 2) fail('Your opponent has left.');
    p.again = true;
    if (this.players.every((x) => x.again && x.connected)) this.begin();
    else this.changed();
  }

  toLobby(p) {
    this.need('over');
    if (this.players.length === 2 && p !== this.players[0]) fail('Only the host can change the match settings.');
    this.resetMatch();
    this.finalView = null;
    this.phase = 'lobby';
    this.seq++;
    this.changed();
  }

  need(phase, p) {
    if (this.phase !== phase) fail('Too late, the match has moved on.');
    if (p && this.players[this.turn] !== p) fail('It is not your turn.');
  }

  // ---- clock ----
  setPhase(phase, seconds) {
    this.finalView = null;
    this.phase = phase;
    this.seq++;
    this.clearClock();
    this.remaining = this.duration = seconds * 1000;
    if (this.players.every((x) => x.connected)) this.resume();
    this.changed();
  }

  clearClock() {
    clearTimeout(this.timer);
    this.timer = null;
    this.deadline = null;
    this.remaining = null;
    this.duration = null;
  }

  pause() {
    if (this.deadline == null) return;
    clearTimeout(this.timer);
    this.remaining = Math.max(1000, this.deadline - Date.now());
    this.deadline = null;
  }

  resume() {
    if (this.remaining == null || this.deadline != null || !LIVE.includes(this.phase)) return;
    this.deadline = Date.now() + this.remaining;
    this.timer = setTimeout(() => { this.expire(); }, this.remaining);
  }

  changed() { this.onChange(this); }

  // ---- what one player is allowed to see ----
  view(p) {
    const over = this.phase === 'over';
    const list = over && this.finalView ? this.finalView.players : this.players;
    const me = over && this.finalView ? p.finalIndex : this.players.indexOf(p);
    const nameOf = (id) => id && countries[this.settings.mode].get(id)?.name;
    return {
      code: this.code,
      isPublic: this.isPublic,
      phase: this.phase,
      seq: this.seq,
      settings: this.settings,
      you: me,
      host: this.players[0] === p,
      opponentGone: over && this.players.length < 2,
      players: list.map((x, i) => ({
        name: x.name, connected: this.finalView && over ? i !== this.finalView.left : x.connected,
        ready: x.ready, wins: x.wins, again: x.again, picked: !!x.secret,
        // Only ever sent to its owner until the match is over.
        secret: over || i === me ? x.secret : undefined,
        secretName: over || i === me ? nameOf(x.secret) : undefined,
        autoPicked: i === me ? x.autoPicked : undefined,
        awayMs: !x.connected && LIVE.includes(this.phase) ? Math.max(0, x.awayLeft - (Date.now() - x.awaySince)) : undefined,
      })),
      turn: this.turn,
      history: this.history,
      result: this.result,
      now: Date.now(),
      deadline: this.deadline,
      remaining: this.deadline == null ? this.remaining : null,
      duration: this.duration,
    };
  }
}

module.exports = { Room, RuleError, DEFAULTS, LIMITS, cleanSettings, cleanName };
