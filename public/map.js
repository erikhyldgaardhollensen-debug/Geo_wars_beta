// Interactive world map drawn on a canvas. Knows nothing about game rules:
// app.js tells it which countries are in play and how to paint each one.
import { geoNaturalEarth1, geoPath, geoGraticule10, feature, neighbors } from './vendor.js';

const W = 1000;
const projection = geoNaturalEarth1().rotate([-11, 0]).fitSize([W, 520], { type: 'Sphere' });
const spherePath = new Path2D(geoPath(projection)({ type: 'Sphere' }));
const graticule = new Path2D(geoPath(projection)(geoGraticule10()));

// Political-atlas tints; each era is printed in its own ink.
const TINTS = {
  modern: ['#f2aeb0', '#f5dd86', '#abd49a', '#c6b6e2', '#f6bf86', '#94d0c8', '#e6b8d8', '#d3d88f'],
  y1935: ['#dfa59b', '#ecd596', '#b1c596', '#b9adc9', '#e3b483', '#9fc1b7', '#d6b3bd', '#c9c48c'],
  ww1: ['#d99c84', '#e9cf8a', '#a9b98a', '#b3a2b5', '#dcab70', '#9db5a6', '#cfa79f', '#c2b67c'],
  postwar: ['#e7a3a6', '#ecdb9a', '#a5cba8', '#b5b6dc', '#eab890', '#93c3d0', '#dab0cf', '#c4cf95'],
};
const SEA = '#c3dbe2';
const LAND_OFF = '#dbe3e3';
const YOU = '#1d4fbf';
const THEM = '#bf2648';
const INK = '#17233f';

const VIEWS = {
  EU: [-24, 34, 45, 70], AS: [34, -9, 145, 55], AF: [-19, -36, 52, 37],
  NA: [-135, 8, -58, 66], SA: [-82, -55, -34, 13], OC: [112, -46, 179, 14],
};
const cache = new Map();

export async function loadMode(mode) {
  if (!cache.has(mode)) cache.set(mode, fetch(`/maps/${mode}.json`).then((r) => { if (!r.ok) throw new Error('map'); return r.json(); }).then((t) => build(mode, t)).catch((e) => { cache.delete(mode); throw e; }));
  return cache.get(mode);
}

function build(mode, topo) {
  const geoms = topo.objects.countries.geometries;
  const nb = neighbors(geoms);
  const feats = feature(topo, topo.objects.countries).features;
  const path = geoPath(projection);
  const tint = [];
  feats.map((_, i) => i).sort((a, b) => nb[b].length - nb[a].length).forEach((i) => {
    const used = new Set(nb[i].map((j) => tint[j]));
    // Start from a name-derived tint so islands do not all share one colour.
    let k = [...feats[i].properties.id].reduce((s, c) => s * 7 + c.charCodeAt(0), 0) % 8;
    for (let n = 0; n < 8 && used.has(k); n++) k = (k + 1) % 8;
    tint[i] = k;
  });
  const list = [];
  const byId = new Map();
  let neutral = null;
  feats.forEach((f, i) => {
    const p = f.properties;
    const d = path(f);
    if (!d) return;
    if (p.id === '_n') { neutral = new Path2D(d); return; }
    // Label and marker sit on the largest single piece of land.
    let best = null;
    let bestA = -1;
    for (const c of f.geometry.coordinates) {
      const g = { type: 'Polygon', coordinates: c };
      const a = path.area(g);
      if (a > bestA) { bestA = a; best = g; }
    }
    const [x, y] = path.centroid(best);
    const b = path.bounds(best);
    const all = path.bounds(f);
    const c = { id: p.id, name: p.name, continents: p.c, sovereign: !!p.s, ruler: p.r, path: new Path2D(d), x, y, w: b[1][0] - b[0][0], h: b[1][1] - b[0][1], area: bestA, all, main: b, color: TINTS[mode][tint[i]] };
    list.push(c);
    byId.set(c.id, c);
  });
  list.sort((a, b) => b.area - a.area);
  return { mode, list, byId, neutral };
}

export class WorldMap {
  constructor(canvas, tip) {
    this.canvas = canvas;
    this.tip = tip;
    this.ctx = canvas.getContext('2d');
    this.view = { k: 1, x: 0, y: 0 };
    this.data = null;
    this.paint = () => 'on'; // on | off | out | pick | you | them
    this.onClick = null;
    this.describe = null;
    this.labels = true;
    this.hover = null;
    this.userMoved = false;
    this.focus = null;
    this.pad = 0;
    this.pointers = new Map();
    new ResizeObserver(() => this.resize()).observe(canvas);
    this.bind();
  }

  async setMode(mode) {
    this.wanted = mode;
    const data = await loadMode(mode);
    if (this.wanted !== mode) return data;
    this.data = data;
    this.setHover(null);
    this.draw();
    return data;
  }

  resize() {
    const r = this.canvas.getBoundingClientRect();
    if (!r.width || !r.height) return;
    this.dpr = Math.min(2, window.devicePixelRatio || 1);
    this.cw = r.width;
    this.ch = r.height;
    this.canvas.width = Math.round(r.width * this.dpr);
    this.canvas.height = Math.round(r.height * this.dpr);
    if (!this.userMoved) this.fit(this.focus, false); else { this.clamp(); this.draw(true); }
  }

  // ---- camera ----
  boxFor(target) {
    if (Array.isArray(target) && target.length && target.length < 6) {
      let b = [Infinity, Infinity, -Infinity, -Infinity];
      for (const k of target) {
        const [w, s, e, n] = VIEWS[k];
        for (let i = 0; i <= 8; i++) for (const lat of [s, (s + n) / 2, n]) {
          const [x, y] = projection([w + ((e - w) * i) / 8, lat]);
          b = [Math.min(b[0], x), Math.min(b[1], y), Math.max(b[2], x), Math.max(b[3], y)];
        }
      }
      return b;
    }
    if (target?.ids) {
      const cs = target.ids.map((i) => this.data?.byId.get(i)).filter(Boolean);
      if (cs.length) {
        const b = [Math.min(...cs.map((c) => c.main[0][0])), Math.min(...cs.map((c) => c.main[0][1])), Math.max(...cs.map((c) => c.main[1][0])), Math.max(...cs.map((c) => c.main[1][1]))];
        const m = Math.max(25, (90 - (b[2] - b[0])) / 2);
        return [b[0] - m, b[1] - m, b[2] + m, b[3] + m];
      }
    }
    return [20, 12, 985, 455];
  }

  fit(target, animate = true) {
    this.focus = target;
    this.userMoved = false;
    if (!this.cw) return;
    const [x0, y0, x1, y1] = this.boxFor(target);
    const left = this.pad;
    const w = this.cw - left;
    const world = !(Array.isArray(target) && target.length && target.length < 6) && !target?.ids;
    const fitK = Math.min(w / (x1 - x0), this.ch / (y1 - y0)) * (world ? 1 : 0.94);
    const k = Math.min(60, fitK);
    this.go({ k, x: left + w / 2 - (k * (x0 + x1)) / 2, y: this.ch / 2 - (k * (y0 + y1)) / 2 }, animate);
  }

  go(to, animate) {
    cancelAnimationFrame(this.anim);
    if (!animate || matchMedia('(prefers-reduced-motion: reduce)').matches || document.hidden) { this.view = to; this.draw(true); return; }
    const from = { ...this.view };
    const t0 = performance.now();
    const step = (t) => {
      const u = Math.min(1, Math.max(0, (t - t0) / 450));
      const e = 1 - (1 - u) ** 3;
      const k = from.k * (to.k / from.k) ** e;
      const m = Math.abs(to.k - from.k) < 1e-6 ? e : (k - from.k) / (to.k - from.k);
      this.view = { k, x: from.x + (to.x - from.x) * m, y: from.y + (to.y - from.y) * m };
      this.draw(true);
      if (u < 1) this.anim = requestAnimationFrame(step);
    };
    this.anim = requestAnimationFrame(step);
  }

  minK() { return Math.min(this.cw / W, this.ch / 520) * 0.8; }
  clamp() {
    const v = this.view;
    v.k = Math.max(this.minK(), Math.min(90, v.k));
    v.x = Math.min(this.cw * 0.7, Math.max(this.cw * 0.3 - W * v.k, v.x));
    v.y = Math.min(this.ch * 0.7, Math.max(this.ch * 0.3 - 500 * v.k, v.y));
  }

  zoomAt(f, px, py, animate) {
    const v = this.view;
    const k = Math.max(this.minK(), Math.min(90, v.k * f));
    const r = k / v.k;
    this.userMoved = true;
    const to = { k, x: px - (px - v.x) * r, y: py - (py - v.y) * r };
    if (animate) this.go(to, true); else { cancelAnimationFrame(this.anim); this.view = to; this.clamp(); this.draw(); }
  }
  zoomBy(f) { this.zoomAt(f, this.pad + (this.cw - this.pad) / 2, this.ch / 2, true); }

  // ---- input ----
  bind() {
    const c = this.canvas;
    const at = (e) => { const r = c.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
    c.addEventListener('wheel', (e) => { e.preventDefault(); this.zoomAt(Math.exp(-e.deltaY * (e.deltaMode ? 0.05 : 0.0016)), ...at(e)); }, { passive: false });
    c.addEventListener('pointerdown', (e) => {
      if (e.button > 0) return;
      c.setPointerCapture(e.pointerId);
      this.pointers.set(e.pointerId, at(e));
      if (this.pointers.size === 1) this.travel = 0; else this.travel = 99;
    });
    c.addEventListener('pointermove', (e) => {
      const p = at(e);
      const old = this.pointers.get(e.pointerId);
      if (!old) { this.setHover(this.hit(p[0], p[1], e.pointerType), p); return; }
      if (this.pointers.size === 2) {
        const other = [...this.pointers].find(([id]) => id !== e.pointerId)[1];
        const d0 = Math.hypot(old[0] - other[0], old[1] - other[1]) || 1;
        const d1 = Math.hypot(p[0] - other[0], p[1] - other[1]) || 1;
        this.zoomAt(d1 / d0, (p[0] + other[0]) / 2, (p[1] + other[1]) / 2);
      } else {
        this.travel += Math.hypot(p[0] - old[0], p[1] - old[1]);
        if (this.travel > 5) {
          cancelAnimationFrame(this.anim);
          this.userMoved = true;
          this.view.x += p[0] - old[0];
          this.view.y += p[1] - old[1];
          this.clamp();
          this.setHover(null);
          c.style.cursor = 'grabbing';
          this.draw();
        }
      }
      this.pointers.set(e.pointerId, p);
    });
    const up = (e) => {
      if (!this.pointers.delete(e.pointerId)) return;
      c.style.cursor = '';
      if (e.type === 'pointerup' && this.travel <= 5 && !this.pointers.size) {
        const p = at(e);
        const hit = this.hit(p[0], p[1], e.pointerType);
        this.setHover(hit, p);
        this.onClick?.(hit);
      }
    };
    c.addEventListener('pointerup', up);
    c.addEventListener('pointercancel', up);
    c.addEventListener('pointerleave', () => this.setHover(null));
  }

  dotted(c) { return Math.max(c.w, c.h) * this.view.k < 9; }

  hit(px, py, type) {
    if (!this.data) return null;
    // Tiny states are drawn as dots, so test those first.
    let near = null;
    let best = type === 'touch' ? 18 : 9;
    for (const c of this.data.list) {
      if (!this.dotted(c) || this.paint(c) === 'off') continue;
      const d = Math.hypot(c.x * this.view.k + this.view.x - px, c.y * this.view.k + this.view.y - py);
      if (d < best) { best = d; near = c; }
    }
    if (near) return near;
    const x = (px - this.view.x) / this.view.k;
    const y = (py - this.view.y) / this.view.k;
    this.ctx.setTransform(1, 0, 0, 1, 0, 0);
    for (let i = this.data.list.length - 1; i >= 0; i--) {
      const c = this.data.list[i];
      if (x < c.all[0][0] || x > c.all[1][0] || y < c.all[0][1] || y > c.all[1][1]) continue;
      if (this.ctx.isPointInPath(c.path, x, y)) return c;
    }
    return null;
  }

  setHover(c, p) {
    if (c !== this.hover) {
      this.hover = c;
      this.canvas.style.cursor = c && this.onClick && this.paint(c) !== 'off' ? 'pointer' : '';
      this.draw();
    }
    const t = this.tip;
    if (!c || !p) { t.hidden = true; return; }
    const info = this.describe ? this.describe(c) : { title: c.name, note: c.ruler };
    t.replaceChildren(Object.assign(document.createElement('b'), { textContent: info.title }));
    if (info.note) t.append(Object.assign(document.createElement('span'), { textContent: info.note }));
    t.hidden = false;
    const w = t.offsetWidth;
    t.style.transform = `translate(${Math.round(Math.max(4, Math.min(this.cw - w - 4, p[0] + 14)))}px, ${Math.round(p[1] > this.ch - 80 ? p[1] - 54 : p[1] + 16)}px)`;
  }

  // ---- drawing ----
  draw(now) {
    if (now) { this.render(); return; }
    if (this.pending) return;
    this.pending = requestAnimationFrame(() => { this.pending = 0; this.render(); });
  }

  hatch() {
    if (this._hatch) return this._hatch;
    const p = document.createElement('canvas');
    p.width = p.height = 7;
    const g = p.getContext('2d');
    g.strokeStyle = 'rgba(23,35,63,.30)';
    g.lineWidth = 1;
    g.beginPath(); g.moveTo(-1, 8); g.lineTo(8, -1); g.moveTo(-1, 1); g.lineTo(1, -1); g.moveTo(6, 8); g.lineTo(8, 6); g.stroke();
    return (this._hatch = this.ctx.createPattern(p, 'repeat'));
  }

  render() {
    const { ctx, view: v, data } = this;
    if (!this.cw) return;
    const s = this.dpr;
    ctx.setTransform(s, 0, 0, s, 0, 0);
    ctx.fillStyle = SEA;
    ctx.fillRect(0, 0, this.cw, this.ch);
    const world = () => ctx.setTransform(s * v.k, 0, 0, s * v.k, s * v.x, s * v.y);
    world();
    ctx.lineJoin = 'round';
    ctx.strokeStyle = 'rgba(255,255,255,.45)';
    ctx.lineWidth = 0.7 / v.k;
    ctx.stroke(graticule);
    ctx.strokeStyle = 'rgba(23,35,63,.25)';
    ctx.stroke(spherePath);
    if (!data) return;
    if (data.neutral) { ctx.fillStyle = LAND_OFF; ctx.fill(data.neutral); }

    const x0 = -v.x / v.k, y0 = -v.y / v.k, x1 = (this.cw - v.x) / v.k, y1 = (this.ch - v.y) / v.k;
    const seen = data.list.filter((c) => c.all[1][0] >= x0 && c.all[0][0] <= x1 && c.all[1][1] >= y0 && c.all[0][1] <= y1);
    const state = new Map(seen.map((c) => [c, this.paint(c)]));
    const fillOf = (st, c) => ({ off: LAND_OFF, out: '#eef2f1', pick: YOU, you: YOU, them: THEM })[st] || c.color;
    for (const c of seen) {
      const st = state.get(c);
      ctx.fillStyle = fillOf(st, c);
      ctx.fill(c.path);
      if (st === 'out') {
        const h = this.hatch();
        h.setTransform(new DOMMatrix().scale(1 / v.k));
        ctx.fillStyle = h;
        ctx.fill(c.path);
      }
    }
    for (const pass of ['off', 'on']) {
      ctx.strokeStyle = pass === 'off' ? 'rgba(255,255,255,.9)' : 'rgba(23,35,63,.62)';
      ctx.lineWidth = (pass === 'off' ? 0.6 : Math.min(1.1, 0.45 + v.k * 0.08)) / v.k;
      for (const c of seen) if ((state.get(c) === 'off') === (pass === 'off')) ctx.stroke(c.path);
    }
    if (this.hover && state.has(this.hover) && state.get(this.hover) !== 'off') {
      ctx.strokeStyle = INK;
      ctx.lineWidth = 2.2 / v.k;
      ctx.stroke(this.hover.path);
    }

    ctx.setTransform(s, 0, 0, s, 0, 0);
    const taken = [];
    for (const c of seen) {
      const st = state.get(c);
      if (!this.dotted(c) || st === 'off') continue;
      const x = c.x * v.k + v.x, y = c.y * v.k + v.y;
      const big = c === this.hover || st === 'pick' || st === 'you' || st === 'them';
      ctx.beginPath();
      ctx.arc(x, y, big ? 6 : 3.6, 0, 7);
      ctx.fillStyle = st === 'out' ? '#eef2f1' : fillOf(st, c);
      ctx.fill();
      ctx.strokeStyle = st === 'out' ? 'rgba(23,35,63,.35)' : INK;
      ctx.lineWidth = big ? 1.8 : 1;
      ctx.stroke();
    }
    if (this.labels) {
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      for (const c of seen) {
        const st = state.get(c);
        if (st === 'off') continue;
        const strong = st === 'pick' || st === 'you' || st === 'them';
        const wpx = c.w * v.k;
        const size = strong ? 18 : Math.max(12, Math.min(22, wpx / (c.name.length * 0.52)));
        if (!strong && (c.h * v.k < 11 || wpx < 14)) continue;
        ctx.font = `600 ${size}px "Sofia Sans Extra Condensed", sans-serif`;
        const tw = ctx.measureText(c.name).width;
        if (!strong && tw > wpx * 1.05) continue;
        const under = strong && tw > wpx * 0.95; // too small to hold its own name
        const x = c.x * v.k + v.x, y = under ? (this.dotted(c) ? c.y * v.k + v.y : c.main[1][1] * v.k + v.y) + 16 : c.y * v.k + v.y;
        const box = [x - tw / 2 - 2, y - size / 2, x + tw / 2 + 2, y + size / 2];
        if (!strong && taken.some((t) => box[0] < t[2] && box[2] > t[0] && box[1] < t[3] && box[3] > t[1])) continue;
        taken.push(box);
        if (strong) { ctx.lineWidth = 4; ctx.strokeStyle = under ? '#fff' : fillOf(st, c); ctx.strokeText(c.name, x, y); }
        ctx.fillStyle = strong ? (under ? INK : '#fff') : st === 'out' ? 'rgba(23,35,63,.45)' : INK;
        ctx.fillText(c.name, x, y);
      }
    }
  }
}
