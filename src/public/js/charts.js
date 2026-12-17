// @ts-check
// Canvas charts: stable time axes, honest gaps, synchronized cursor, drag-to-zoom.
// No libraries (CSP script-src 'self'); colors come from CSS tokens so style.css stays the single source.
import {num, niceScale, duration, clockTime, BOUNDS} from './core.js';

const tokenCache = new Map();
export function tok(name) {
  if (!tokenCache.has(name))
    tokenCache.set(name, getComputedStyle(document.documentElement).getPropertyValue(name).trim() || '#888');
  return tokenCache.get(name);
}
export function alpha(color, a) {
  const m = /^#([0-9a-f]{6})$/i.exec(color);
  if (!m) return color;
  const n = parseInt(m[1], 16);
  return `rgba(${n >> 16},${(n >> 8) & 255},${n & 255},${a})`;
}
const FONT_FAMILY = (() => {
  try {
    return getComputedStyle(document.documentElement).getPropertyValue('--font-ui').trim() || 'system-ui';
  } catch {
    return 'system-ui';
  }
})();
/** Grundschrift der Seite in px (das Geräteprofil setzt sie: Handy 16, Tablet 17, Fernseher aus der Bildbreite). */
function remPx() {
  try {
    return parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
  } catch {
    return 16;
  }
}
/**
 * Text nur schreiben, wenn er sich ändert (Fire TV: jede DOM-Schreibung kostet).
 * @param {Element | null} node
 * @param {string} value
 */
function setText(node, value) {
  if (node && node.textContent !== value) node.textContent = value;
}
/**
 * Attribut nur bei Änderung setzen.
 * @param {Element} node
 * @param {string} name
 * @param {string} value
 */
function setAttr(node, name, value) {
  if (node.getAttribute(name) !== value) node.setAttribute(name, value);
}
const reduceMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;

// Lower bound on a time-sorted array.
function lower(points, t) {
  let lo = 0,
    hi = points.length;
  while (lo < hi) {
    const m = (lo + hi) >>> 1;
    if (points[m].at < t) lo = m + 1;
    else hi = m;
  }
  return lo;
}
export function nearest(points, t, key) {
  if (!points.length || !Number.isFinite(t)) return null;
  const i = lower(points, t),
    cands = [points[i - 1], points[i]].filter(Boolean);
  let best = null;
  for (const p of cands) if (!best || Math.abs(p.at - t) < Math.abs(best.at - t)) best = p;
  return key && best && !Number.isFinite(best[key]) ? null : best;
}

/** @typedef {[number, number]} Range Zeitbereich [von, bis] in ms */

/**
 * Gleitender Mittelwert über ±half (gleiche Einheit wie pos) – für ruhige Zonenfarben.
 * @param {number[]} pos aufsteigend
 * @param {number[]} sum Summe je Eintrag
 * @param {number[]} cnt Anzahl je Eintrag
 * @param {number} half halbe Fensterbreite
 * @returns {number[]}
 */
export function windowMeans(pos, sum, cnt, half) {
  const n = pos.length,
    S = [0],
    C = [0];
  for (let i = 0; i < n; i++) {
    S.push(S[i] + sum[i]);
    C.push(C[i] + cnt[i]);
  }
  const out = [];
  let lo = 0,
    hi = 0;
  for (let i = 0; i < n; i++) {
    while (pos[lo] < pos[i] - half) lo++;
    while (hi < n && pos[hi] <= pos[i] + half) hi++;
    out.push((S[hi] - S[lo]) / Math.max(1, C[hi] - C[lo]));
  }
  return out;
}
/** Halbe Fensterbreite der Zonenglättung (30-s-Mittel wie auf Leistungsanzeigen). */
const ZONE_SMOOTH_MS = 15000;

export class ChartGroup {
  /**
   * @param {{onCursor?: ((t: number | null) => void) | null, onZoom?: ((view: Range | null) => void) | null,
   *   minSpanMs?: number}} [options]
   */
  constructor({onCursor = null, onZoom = null, minSpanMs = 20000} = {}) {
    /** @type {BaseChart[]} */
    this.charts = [];
    /** @type {number | null} */
    this.cursor = null;
    /** @type {Range | null} */
    this.full = null;
    /** @type {Range | null} */
    this.view = null;
    this.onCursor = onCursor;
    this.onZoom = onZoom;
    this.minSpanMs = minSpanMs;
  }
  add(chart) {
    chart.group = this;
    this.charts.push(chart);
    return chart;
  }
  get domain() {
    return this.view ?? this.full;
  }
  setFull(x0, x1) {
    this.full = [x0, x1];
    if (this.view) {
      const [a, b] = this.view;
      if (a < x0 || b > x1 || b - a >= x1 - x0) this.view = null;
    }
    this.draw();
  }
  zoom(a, b) {
    if (!this.full) return;
    const [f0, f1] = this.full;
    if (a > b) [a, b] = [b, a];
    if (b - a < this.minSpanMs) {
      const c = (a + b) / 2;
      a = c - this.minSpanMs / 2;
      b = c + this.minSpanMs / 2;
    }
    a = Math.max(f0, a);
    b = Math.min(f1, b);
    this.view = b - a >= f1 - f0 - 1 ? null : [a, b];
    this.draw();
    this.onZoom?.(this.view);
  }
  zoomBy(factor, center = this.cursor) {
    const [a, b] = this.domain ?? [0, 0];
    if (!this.full) return;
    const c = Number.isFinite(center) ? center : (a + b) / 2,
      span = (b - a) * factor;
    this.zoom(c - (span * (c - a)) / (b - a), c + (span * (b - c)) / (b - a));
  }
  resetZoom() {
    this.view = null;
    this.draw();
    this.onZoom?.(null);
  }
  setCursor(t) {
    this.cursor = t;
    this.draw();
    this.onCursor?.(t);
  }
  draw() {
    for (const c of this.charts) c.draw();
  }
  destroy() {
    for (const c of this.charts) c.destroy();
    this.charts = [];
  }
}

/**
 * @typedef {object} BaseChartOptions
 * @property {number} [height] Höhe in px bei 16 px Grundschrift; skaliert mit dem Geräteprofil (rem)
 * @property {{l: number, r: number, t: number, b: number}} [pad] Ränder in px bei 16 px Grundschrift
 * @property {'relative' | 'elapsed' | 'clock'} [xMode]
 * @property {number | null} [origin]
 * @property {boolean} [interactive]
 * @property {string} [ariaLabel]
 */

class BaseChart {
  /**
   * @param {HTMLElement} host
   * @param {BaseChartOptions} [options]
   */
  constructor(
    host,
    {
      height = 150,
      pad = {l: 46, r: 14, t: 12, b: 24},
      xMode = 'relative',
      origin = null,
      interactive = true,
      ariaLabel = '',
    } = {},
  ) {
    this.host = host;
    this.height = height;
    /** Ränder bei 16 px Grundschrift; this.pad sind die wirksamen (skalierten) Ränder. */
    this.basePad = pad;
    this.pad = pad;
    this.xMode = xMode;
    this.origin = origin;
    this.interactive = interactive;
    this.ariaLabel = ariaLabel;
    /** @type {ChartGroup | null} */
    this.group = null;
    /** @type {any[]} */
    this.points = [];
    /** @type {[number, number] | null} Auswahl beim Ziehen, in Pixeln */
    this.sel = null;
    // Maße kommen aus dem ResizeObserver (kein Layout-Lesen beim Zeichnen).
    this.cssW = 0;
    this.cssH = height;
    this.font = `500 12px ${FONT_FAMILY}`;
    this.canvas = document.createElement('canvas');
    this.canvas.className = 'chart-canvas';
    this.canvas.setAttribute('role', 'img');
    // Höhe über eine CSS-Variable (CSP/Projektregel: keine Inline-Stile außer Custom Properties).
    this.canvas.style.setProperty('--chart-h', `${height / 16}rem`);
    if (interactive) this.canvas.tabIndex = 0;
    host.append(this.canvas);
    this.ro = new ResizeObserver(() => {
      this.measure();
      this.draw();
    });
    // Host: Breite; Leinwand: Höhe (ändert sich mit der Grundschrift des Geräteprofils).
    this.ro.observe(host);
    this.ro.observe(this.canvas);
    if (interactive) this.bind();
  }
  /** Breite, Höhe, Schrift und Ränder neu bestimmen (nur bei Größenänderung). */
  measure() {
    const rem = remPx(),
      k = rem / 16;
    this.cssW = this.host.clientWidth;
    this.cssH = Math.round(this.height * k);
    this.font = `500 ${Math.max(10, Math.round(rem * 0.75))}px ${FONT_FAMILY}`;
    const p = this.basePad;
    this.pad = {
      l: Math.round(p.l * k),
      r: Math.round(p.r * k),
      t: Math.round(p.t * k),
      b: Math.round(p.b * k),
    };
  }
  /** Zeichnet das Diagramm neu; wird von TimeChart und LaneChart überschrieben. */
  draw() {}
  destroy() {
    this.ro.disconnect();
    this.canvas.remove();
  }
  frame() {
    const w = this.cssW;
    if (!w) return null;
    const dpr = Math.min(3, Math.max(1, window.devicePixelRatio || 1)),
      h = this.cssH;
    if (this.canvas.width !== Math.round(w * dpr) || this.canvas.height !== Math.round(h * dpr)) {
      this.canvas.width = Math.round(w * dpr);
      this.canvas.height = Math.round(h * dpr);
    }
    const ctx = this.canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    const r = {
      x: this.pad.l,
      y: this.pad.t,
      w: Math.max(10, w - this.pad.l - this.pad.r),
      h: Math.max(10, h - this.pad.t - this.pad.b),
    };
    return {ctx, w, h, r};
  }
  xOf(t, r) {
    const [a, b] = this.group.domain;
    return r.x + ((t - a) / Math.max(1, b - a)) * r.w;
  }
  tOf(x, r) {
    const [a, b] = this.group.domain;
    return a + ((x - r.x) / r.w) * (b - a);
  }
  plotRect() {
    return {
      x: this.pad.l,
      y: this.pad.t,
      w: Math.max(10, this.cssW - this.pad.l - this.pad.r),
      h: Math.max(10, this.cssH - this.pad.t - this.pad.b),
    };
  }
  bind() {
    const c = this.canvas;
    let drag = null;
    const local = e => {
      const b = c.getBoundingClientRect();
      return e.clientX - b.left;
    };
    c.addEventListener('pointermove', e => {
      if (!this.group?.domain) return;
      const r = this.plotRect(),
        x = Math.min(r.x + r.w, Math.max(r.x, local(e)));
      if (drag) {
        this.sel = [drag, x];
      }
      this.group.setCursor(this.tOf(x, r));
    });
    c.addEventListener('pointerleave', () => {
      if (!drag) this.group?.setCursor(null);
    });
    c.addEventListener('pointerdown', e => {
      if (e.pointerType !== 'mouse' || e.button !== 0 || !this.zoomable) return;
      drag = local(e);
      c.setPointerCapture(e.pointerId);
    });
    c.addEventListener('pointerup', e => {
      if (drag === null) return;
      const r = this.plotRect(),
        x = local(e),
        start = drag;
      drag = null;
      this.sel = null;
      if (Math.abs(x - start) > 8) this.group.zoom(this.tOf(start, r), this.tOf(x, r));
      else this.group.draw();
    });
    c.addEventListener('dblclick', () => {
      if (this.zoomable) this.group.resetZoom();
    });
    c.addEventListener('keydown', e => {
      const g = this.group;
      if (!g?.domain) return;
      const [a, b] = g.domain,
        step = (b - a) / (e.shiftKey ? 10 : 100);
      const cur = Number.isFinite(g.cursor) ? g.cursor : b;
      if (e.key === 'ArrowLeft') {
        g.setCursor(Math.max(a, cur - step));
        e.preventDefault();
      } else if (e.key === 'ArrowRight') {
        g.setCursor(Math.min(b, cur + step));
        e.preventDefault();
      } else if (e.key === 'Home') {
        g.setCursor(a);
        e.preventDefault();
      } else if (e.key === 'End') {
        g.setCursor(b);
        e.preventDefault();
      } else if (this.zoomable && (e.key === '+' || e.key === '=')) {
        g.zoomBy(0.5);
        e.preventDefault();
      } else if (this.zoomable && (e.key === '-' || e.key === '_')) {
        g.zoomBy(2);
        e.preventDefault();
      } else if ((e.key === 'Escape' || e.key === 'GoBack' || e.key === 'BrowserBack') && g.view) {
        // Zurück (auch die Fernbedienung) zeigt erst wieder alles, erst danach verlässt es die Seite.
        g.resetZoom();
        e.preventDefault();
      }
    });
    c.addEventListener('blur', () => this.group?.setCursor(null));
  }
  get zoomable() {
    return this.xMode !== 'relative';
  }
  xTicks(_r) {
    const [a, b] = this.group.domain,
      span = b - a,
      out = [];
    if (this.xMode === 'relative') {
      const step = [15e3, 30e3, 60e3, 120e3, 300e3, 600e3].find(s => span / s <= 6) ?? 900e3;
      for (let t = b, k = 0; t >= a - 1; t -= step, k++)
        out.push({
          t,
          label: k === 0 ? 'jetzt' : step >= 60e3 ? `−${(k * step) / 60e3} min` : `−${(k * step) / 1e3} s`,
        });
      return out;
    }
    const origin = this.origin ?? a;
    const step =
      [10e3, 30e3, 60e3, 120e3, 300e3, 600e3, 900e3, 1800e3, 3600e3, 7200e3].find(s => span / s <= 6) ??
      14400e3;
    for (let t = origin + Math.ceil((a - origin) / step) * step; t <= b; t += step)
      out.push({t, label: this.xMode === 'clock' ? clockTime(t) : duration(t - origin)});
    return out;
  }
  drawXAxis(ctx, r) {
    ctx.font = this.font;
    ctx.fillStyle = tok('--text-3');
    ctx.textBaseline = 'top';
    const ticks = this.xTicks(r);
    let lastRight = -Infinity;
    for (const {t, label} of ticks) {
      const x = this.xOf(t, r),
        wText = ctx.measureText(label).width;
      let left = x - wText / 2;
      left = Math.max(r.x - 4, Math.min(r.x + r.w - wText + 4, left));
      if (left < lastRight + 10) continue;
      ctx.fillText(label, left, r.y + r.h + 7);
      lastRight = left + wText;
    }
  }
  drawCursor(ctx, r) {
    const t = this.group?.cursor;
    if (!Number.isFinite(t)) return null;
    const x = this.xOf(t, r);
    if (x < r.x - 1 || x > r.x + r.w + 1) return null;
    ctx.strokeStyle = tok('--text-2');
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(Math.round(x) + 0.5, r.y);
    ctx.lineTo(Math.round(x) + 0.5, r.y + r.h);
    ctx.stroke();
    return x;
  }
  drawSelection(ctx, r) {
    if (!this.sel) return;
    const [a, b] = this.sel;
    ctx.fillStyle = alpha(tok('--accent'), 0.12);
    ctx.fillRect(Math.min(a, b), r.y, Math.abs(b - a), r.h);
  }
}

// Line chart for one channel. Points: [{at, [key]}] sorted by time.
export class TimeChart extends BaseChart {
  /**
   * @param {HTMLElement} host
   * @param {BaseChartOptions & {key: string, color: string, unit?: string, decimals?: number, gapMs?: number,
   *   floor?: number, minRange?: number, ceilAtLeast?: number | null, sticky?: boolean,
   *   readout?: HTMLElement | null, live?: boolean, label?: string, area?: boolean, zoneBand?: boolean,
   *   zoneFill?: boolean, dash?: boolean}} opts
   *   area: Fläche unter der Kurve mit Verlauf (Kanalfarbe → transparent);
   *   zoneBand: schmales Band in Zonenfarben am Boden statt der Zonen-Hintergrundstreifen (braucht setFtp);
   *   zoneFill: Fläche abschnittsweise in Zonenfarbe, Linie darüber neutral (braucht setFtp; ersetzt area/zoneBand);
   *   dash: gestrichelte Linie (Raumtemperatur – unterscheidbar auch ohne Farbe).
   */
  constructor(host, opts) {
    super(host, opts);
    this.key = opts.key;
    this.color = opts.color;
    this.unit = opts.unit ?? '';
    this.decimals = opts.decimals ?? 0;
    this.gapMs = opts.gapMs ?? 4000;
    this.floor = opts.floor;
    this.minRange = opts.minRange ?? 10;
    this.ceilAtLeast = opts.ceilAtLeast ?? null;
    this.sticky = opts.sticky ?? false;
    this.readout = opts.readout ?? null;
    /** @type {number | null} */
    this.ftp = null;
    /** @type {{number: number, started_at: number}[]} */
    this.laps = [];
    /** @type {{from: number, to: number}[]} */
    this.highlights = [];
    this.live = opts.live ?? false;
    /** @type {{min: number, max: number, step: number, ticks: number[]} | null} */
    this.stick = null;
    this.label = opts.label ?? '';
    this.area = opts.area ?? false;
    this.zoneBand = opts.zoneBand ?? false;
    this.zoneFill = opts.zoneFill ?? false;
    this.dash = opts.dash ?? false;
  }
  setData(points, {laps = null, highlights = null} = {}) {
    this.points = points;
    if (laps) this.laps = laps;
    if (highlights) this.highlights = highlights;
  }
  setFtp(ftp) {
    this.ftp = Number.isFinite(ftp) && ftp > 0 ? ftp : null;
  }
  yScale(lo, hi) {
    if (lo === null) {
      lo = this.floor ?? 0;
      hi = lo + this.minRange;
    }
    if (this.ftp) hi = Math.max(hi, this.ftp * 1.1);
    if (this.ceilAtLeast !== null) hi = Math.max(hi, this.ceilAtLeast);
    if (this.floor !== undefined && this.floor !== null) lo = Math.min(lo, this.floor);
    if (hi - lo < this.minRange) {
      const c = (hi + lo) / 2;
      lo = Math.max(this.floor ?? -Infinity, c - this.minRange / 2);
      hi = lo + this.minRange;
    }
    let s = niceScale(lo, hi + (hi - lo) * 0.04, 4);
    if (this.sticky && this.stick) {
      // Expand instantly, shrink only when the data clearly moved away: no jumping axis while riding.
      const k = this.stick;
      if (s.max <= k.max && s.min >= k.min && s.max - s.min > (k.max - k.min) * 0.55) s = k;
    }
    this.stick = s;
    return s;
  }
  draw() {
    const f = this.frame();
    if (!f || !this.group?.domain) return;
    const {ctx, r} = f,
      [a, b] = this.group.domain,
      key = this.key,
      pts = this.points;
    const i0 = Math.max(0, lower(pts, a) - 1),
      i1 = Math.min(pts.length, lower(pts, b) + 1);
    let lo = null,
      hi = null,
      last = null;
    for (let i = i0; i < i1; i++) {
      const v = pts[i][key];
      if (Number.isFinite(v)) {
        lo = lo === null ? v : Math.min(lo, v);
        hi = hi === null ? v : Math.max(hi, v);
        last = pts[i];
      }
    }
    const ys = this.yScale(lo, hi),
      yOf = v => r.y + r.h - ((v - ys.min) / (ys.max - ys.min)) * r.h;
    const color = tok(this.color);
    ctx.save();
    ctx.beginPath();
    ctx.rect(r.x, r.y - 1, r.w, r.h + 2);
    ctx.clip();
    // Zone backdrop: quiet bands, FTP as the one labeled reference line.
    if (this.ftp && !this.zoneBand && !this.zoneFill) {
      const edges = [0, ...BOUNDS.map(x => x * this.ftp), Infinity];
      for (let z = 0; z < 7; z++) {
        const y0 = yOf(Math.min(ys.max, edges[z + 1])),
          y1 = yOf(Math.max(ys.min, edges[z]));
        if (y1 > y0) {
          ctx.fillStyle = alpha(tok(`--z${z + 1}`), 0.07);
          ctx.fillRect(r.x, y0, r.w, y1 - y0);
        }
      }
    }
    for (const h of this.highlights) {
      const x0 = this.xOf(h.from, r),
        x1 = this.xOf(h.to, r);
      ctx.fillStyle = alpha(tok('--accent'), 0.14);
      ctx.fillRect(x0, r.y, Math.max(1, x1 - x0), r.h);
    }
    // Gaps: missing data is shown as missing, never bridged.
    ctx.fillStyle = tok('--chart-gap');
    let prevValid = null;
    for (let i = i0; i < i1; i++) {
      const p = pts[i];
      if (!Number.isFinite(p[key])) continue;
      if (prevValid && p.at - prevValid.at > this.gapMs) {
        const x0 = this.xOf(prevValid.at, r),
          x1 = this.xOf(p.at, r);
        ctx.fillRect(x0, r.y, x1 - x0, r.h);
      }
      prevValid = p;
    }
    if (this.live && (!last || b - last.at > this.gapMs)) {
      const x0 = last ? this.xOf(last.at, r) : r.x;
      ctx.fillRect(x0, r.y, r.x + r.w - x0, r.h);
    }
    ctx.restore();
    // Grid + y labels
    ctx.font = this.font;
    ctx.textBaseline = 'middle';
    for (const v of ys.ticks) {
      const y = Math.round(yOf(v)) + 0.5;
      ctx.strokeStyle = tok('--chart-grid');
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(r.x, y);
      ctx.lineTo(r.x + r.w, y);
      ctx.stroke();
      ctx.fillStyle = tok('--text-3');
      const label = num(v, ys.step < 1 ? 1 : 0);
      ctx.fillText(label, r.x - 8 - ctx.measureText(label).width, y);
    }
    if (this.ftp && this.ftp < ys.max) {
      const y = Math.round(yOf(this.ftp)) + 0.5;
      ctx.strokeStyle = alpha(tok('--text-2'), 0.55);
      ctx.beginPath();
      ctx.moveTo(r.x, y);
      ctx.lineTo(r.x + r.w, y);
      ctx.stroke();
      ctx.fillStyle = tok('--text-2');
      ctx.textBaseline = 'bottom';
      const t = `FTP ${this.ftp}`;
      ctx.fillText(t, r.x + r.w - ctx.measureText(t).width - 4, y - 3);
    }
    // Lap starts
    ctx.textBaseline = 'top';
    for (const lap of this.laps) {
      if (lap.number <= 1 || lap.started_at < a || lap.started_at > b) continue;
      const x = Math.round(this.xOf(lap.started_at, r)) + 0.5;
      ctx.strokeStyle = alpha(tok('--text-2'), 0.5);
      ctx.beginPath();
      ctx.moveTo(x, r.y);
      ctx.lineTo(x, r.y + r.h);
      ctx.stroke();
      ctx.fillStyle = tok('--text-2');
      ctx.fillText(`R${lap.number}`, x + 3, r.y + 2);
    }
    // Series: per-pixel min/max envelope when dense, plain 2px line otherwise.
    ctx.save();
    ctx.beginPath();
    ctx.rect(r.x, r.y - 2, r.w, r.h + 4);
    ctx.clip();
    const dense = i1 - i0 > r.w * 1.5;
    const segments = [];
    let seg = [];
    if (dense) {
      let col = null,
        acc = null;
      const flushCol = () => {
        if (acc) {
          seg.push(acc);
        }
        acc = null;
      };
      for (let i = i0; i < i1; i++) {
        const p = pts[i],
          v = p[key],
          prev = pts[i - 1];
        if (!Number.isFinite(v) || (prev && p.at - prev.at > this.gapMs)) {
          flushCol();
          if (seg.length) segments.push(seg);
          seg = [];
          col = null;
          if (!Number.isFinite(v)) continue;
        }
        const x = Math.floor(this.xOf(p.at, r));
        if (x !== col) {
          flushCol();
          col = x;
          acc = {x, min: v, max: v, sum: 0, n: 0};
        }
        acc.min = Math.min(acc.min, v);
        acc.max = Math.max(acc.max, v);
        acc.sum += v;
        acc.n++;
      }
      flushCol();
      if (seg.length) segments.push(seg);
      const zf = this.zoneFill && this.ftp ? this.zoneFills(ctx, r) : null;
      if (zf) {
        // Jede Pixelspalte bis zur Kurve, Farbe aus dem 30-s-Mittel (kein Flackern an Zonengrenzen)
        const bottom = r.y + r.h,
          half = ZONE_SMOOTH_MS / Math.max(1e-9, (b - a) / r.w);
        for (const s of segments) {
          const m = windowMeans(
            s.map(c => c.x),
            s.map(c => c.sum),
            s.map(c => c.n),
            half,
          );
          // gleiche Zone am Stück: eine Fläche je Lauf statt einer je Pixelspalte
          for (const [j0, j1, z] of zoneRuns(m, v => this.zoneIndex(v))) {
            ctx.fillStyle = zf[z];
            ctx.beginPath();
            ctx.moveTo(s[j0].x, bottom);
            for (let j = j0; j <= j1; j++) {
              const y = yOf(s[j].sum / s[j].n);
              ctx.lineTo(s[j].x, y);
              ctx.lineTo(s[j].x + 1, y);
            }
            ctx.lineTo(s[j1].x + 1, bottom);
            ctx.closePath();
            ctx.fill();
          }
        }
      } else if (this.area) {
        ctx.fillStyle = this.areaFill(ctx, r, color);
        for (const s of segments) {
          ctx.beginPath();
          ctx.moveTo(s[0].x, r.y + r.h);
          for (const c of s) ctx.lineTo(c.x + 0.5, yOf(c.sum / c.n));
          ctx.lineTo(s.at(-1).x + 1, r.y + r.h);
          ctx.closePath();
          ctx.fill();
        }
      }
      if (!zf) {
        ctx.fillStyle = alpha(color, this.area ? 0.18 : 0.28);
        for (const s of segments)
          for (const c of s) {
            const y0 = yOf(c.max),
              y1 = yOf(c.min);
            ctx.fillRect(c.x, y0, 1, Math.max(1, y1 - y0));
          }
      }
      ctx.strokeStyle = zf ? alpha(tok('--text'), 0.8) : color;
      ctx.lineWidth = zf ? 1.25 : 1.5;
      if (this.dash) ctx.setLineDash([6, 4]);
      ctx.lineJoin = 'round';
      for (const s of segments) {
        ctx.beginPath();
        s.forEach((c, j) => {
          const y = yOf(c.sum / c.n);
          j ? ctx.lineTo(c.x + 0.5, y) : ctx.moveTo(c.x + 0.5, y);
        });
        ctx.stroke();
      }
    } else {
      for (let i = i0; i < i1; i++) {
        const p = pts[i],
          v = p[key],
          prev = pts[i - 1];
        if (!Number.isFinite(v) || (prev && seg.length && p.at - prev.at > this.gapMs)) {
          if (seg.length) segments.push(seg);
          seg = [];
          if (!Number.isFinite(v)) continue;
        }
        seg.push([this.xOf(p.at, r), yOf(v), v, p.at]);
      }
      if (seg.length) segments.push(seg);
      const zf = this.zoneFill && this.ftp ? this.zoneFills(ctx, r) : null;
      if (zf) {
        // Abschnitt zwischen zwei Punkten in der Zone des 30-s-Mittels am linken Punkt
        const bottom = r.y + r.h;
        for (const s of segments) {
          const m = windowMeans(
            s.map(q => q[3]),
            s.map(q => q[2]),
            s.map(() => 1),
            ZONE_SMOOTH_MS,
          );
          // Abschnitt j−1…j in der Zone am linken Punkt; gleiche Zonen am Stück als eine Fläche
          if (s.length < 2) continue;
          for (const [j0, j1, z] of zoneRuns(m.slice(0, -1), v => this.zoneIndex(v))) {
            ctx.fillStyle = zf[z];
            ctx.beginPath();
            ctx.moveTo(s[j0][0], bottom);
            for (let j = j0; j <= j1 + 1; j++) ctx.lineTo(s[j][0], s[j][1]);
            ctx.lineTo(s[j1 + 1][0], bottom);
            ctx.closePath();
            ctx.fill();
          }
        }
      } else {
        ctx.fillStyle = this.area ? this.areaFill(ctx, r, color) : alpha(color, 0.1);
        for (const s of segments) {
          if (s.length < 2) continue;
          ctx.beginPath();
          ctx.moveTo(s[0][0], r.y + r.h);
          for (const [x, y] of s) ctx.lineTo(x, y);
          ctx.lineTo(s.at(-1)[0], r.y + r.h);
          ctx.closePath();
          ctx.fill();
        }
      }
      ctx.strokeStyle = zf ? alpha(tok('--text'), 0.8) : color;
      ctx.lineWidth = zf ? 1.5 : 2;
      if (this.dash) ctx.setLineDash([6, 4]);
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';
      for (const s of segments) {
        ctx.beginPath();
        s.forEach(([x, y], j) => (j ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
        ctx.stroke();
        if (s.length === 1) {
          ctx.fillStyle = color;
          ctx.beginPath();
          ctx.arc(s[0][0], s[0][1], 2, 0, 7);
          ctx.fill();
        }
      }
    }
    ctx.setLineDash([]);
    if (this.zoneBand && !this.zoneFill && this.ftp) this.drawZoneBand(ctx, r, i0, i1);
    ctx.restore();
    this.drawSelection(ctx, r);
    // Cursor with snapped value marker
    const cx = this.drawCursor(ctx, r);
    let atCursor = null;
    if (cx !== null) {
      atCursor = nearest(pts, this.group.cursor, key);
      if (atCursor && Math.abs(atCursor.at - this.group.cursor) <= this.gapMs) {
        const x = this.xOf(atCursor.at, r),
          y = yOf(atCursor[key]);
        ctx.fillStyle = tok('--surface');
        ctx.beginPath();
        ctx.arc(x, y, 6, 0, 7);
        ctx.fill();
        ctx.fillStyle = color;
        ctx.beginPath();
        ctx.arc(x, y, 4, 0, 7);
        ctx.fill();
      } else atCursor = null;
    }
    this.drawXAxis(ctx, r);
    this.updateReadout(atCursor, last, lo, hi);
  }
  /** Zone (0–6) eines Leistungswerts zur gesetzten FTP. @param {number} v */
  zoneIndex(v) {
    const ftp = /** @type {number} */ (this.ftp);
    let z = 0;
    while (z < BOUNDS.length && v >= BOUNDS[z] * ftp) z++;
    return z;
  }
  /** Senkrechte Verläufe je Zone (kräftig oben, blass unten); neu nur bei anderer Höhe. */
  zoneFills(ctx, r) {
    const key = `${r.y}|${r.h}`;
    if (this.zoneFillCache?.key !== key)
      this.zoneFillCache = {
        key,
        fills: Array.from({length: 7}, (_, z) => {
          const c = tok(`--z${z + 1}`),
            g = ctx.createLinearGradient(0, r.y, 0, r.y + r.h);
          g.addColorStop(0, alpha(c, 0.85));
          g.addColorStop(1, alpha(c, 0.22));
          return g;
        }),
      };
    return this.zoneFillCache.fills;
  }
  /** Senkrechter Verlauf für die Fläche unter der Kurve (Farbe aus dem CSS-Token). */
  areaFill(ctx, r, color) {
    const g = ctx.createLinearGradient(0, r.y, 0, r.y + r.h);
    g.addColorStop(0, alpha(color, 0.42));
    g.addColorStop(1, alpha(color, 0.04));
    return g;
  }
  /** Zonenband am Boden der Fläche: gleiche Zonen am Stück, Lücken bleiben leer. */
  drawZoneBand(ctx, r, i0, i1) {
    const pts = this.points,
      key = this.key,
      edges = BOUNDS.map(x => x * /** @type {number} */ (this.ftp)),
      bh = Math.max(3, Math.round(remPx() * 0.3125)),
      y = r.y + r.h - bh;
    const zoneOf = v => {
      let z = 0;
      while (z < edges.length && v >= edges[z]) z++;
      return z;
    };
    let runZ = -1,
      runX = 0,
      prev = null;
    const flush = x => {
      if (runZ >= 0 && x > runX) {
        ctx.fillStyle = tok(`--z${runZ + 1}`);
        ctx.fillRect(runX, y, x - runX, bh);
      }
      runZ = -1;
    };
    for (let i = i0; i < i1; i++) {
      const p = pts[i],
        v = p[key];
      if (!Number.isFinite(v)) {
        if (prev) flush(this.xOf(prev.at, r) + 1);
        prev = null;
        continue;
      }
      const x = this.xOf(p.at, r);
      if (prev && p.at - prev.at > this.gapMs) flush(this.xOf(prev.at, r) + 1);
      const z = zoneOf(v);
      if (z !== runZ) {
        flush(x);
        runZ = z;
        runX = x;
      }
      prev = p;
    }
    if (prev) flush(this.xOf(prev.at, r) + 1);
  }
  updateReadout(atCursor, last, lo, hi) {
    const fmt = v => (Number.isFinite(v) ? `${num(v, this.decimals)} ${this.unit}`.trim() : '—');
    const cursorOn = Number.isFinite(this.group?.cursor);
    if (this.readout) {
      const v = cursorOn ? atCursor?.[this.key] : this.live ? last?.[this.key] : null;
      setText(
        this.readout,
        cursorOn
          ? atCursor
            ? fmt(v)
            : 'keine Daten'
          : this.live
            ? last && this.group.domain[1] - last.at <= this.gapMs
              ? fmt(v)
              : '—'
            : '',
      );
    }
    setAttr(
      this.canvas,
      'aria-label',
      `${this.label}: ${lo === null ? 'keine Daten im Zeitraum' : `Minimum ${fmt(lo)}, Maximum ${fmt(hi)}`}${this.live && last ? `, zuletzt ${fmt(last[this.key])}` : ''}`,
    );
  }
}

// Categorical lane (zones, fan commands): segments [{from,to,value}].
export class LaneChart extends BaseChart {
  /**
   * @param {HTMLElement} host
   * @param {BaseChartOptions & {colorFor: (value: number) => string, labelFor: (value: number) => string,
   *   label?: string, readout?: HTMLElement | null, gutter?: string, emptyText?: string}} opts
   *   emptyText: steht ohne Cursor in der Anzeige, wenn die Spur gar keine Abschnitte hat
   */
  constructor(host, opts) {
    super(host, {height: opts.height ?? 30, pad: {l: 46, r: 14, t: 4, b: 6}, ...opts});
    /** @type {{from: number, to: number, value: number}[]} */
    this.segments = [];
    this.colorFor = opts.colorFor;
    this.labelFor = opts.labelFor;
    this.label = opts.label ?? '';
    this.readout = opts.readout ?? null;
    this.gutter = opts.gutter ?? '';
    this.emptyText = opts.emptyText ?? '';
  }
  setData(segments) {
    this.segments = segments;
  }
  draw() {
    const f = this.frame();
    if (!f || !this.group?.domain) return;
    const {ctx, r} = f,
      [a, b] = this.group.domain;
    ctx.fillStyle = tok('--chart-gap');
    ctx.fillRect(r.x, r.y, r.w, r.h);
    for (const s of this.segments) {
      if (s.to < a || s.from > b) continue;
      const x0 = Math.max(r.x, this.xOf(s.from, r)),
        x1 = Math.min(r.x + r.w, this.xOf(s.to, r));
      ctx.fillStyle = this.colorFor(s.value);
      ctx.fillRect(x0, r.y, Math.max(1, x1 - x0), r.h);
    }
    ctx.font = this.font;
    ctx.fillStyle = tok('--text-3');
    ctx.textBaseline = 'middle';
    if (this.gutter) ctx.fillText(this.gutter, r.x - 8 - ctx.measureText(this.gutter).width, r.y + r.h / 2);
    this.drawSelection(ctx, r);
    const cx = this.drawCursor(ctx, r);
    const t = this.group.cursor,
      hit = cx !== null ? this.segments.find(s => t >= s.from && t <= s.to) : null;
    if (this.readout)
      setText(
        this.readout,
        cx !== null
          ? hit
            ? this.labelFor(hit.value)
            : 'keine Daten'
          : this.segments.length
            ? ''
            : this.emptyText,
      );
    setAttr(this.canvas, 'aria-label', this.label);
  }
}

/**
 * Leistungskurve: Bestwert je Dauer auf logarithmischer Zeitachse, Fläche im Akzent, FTP gestrichelt.
 * Zeigen mit Maus/Finger blendet Dauer und Watt ein (readout).
 */
export class PowerCurve extends BaseChart {
  /**
   * @param {HTMLElement} host
   * @param {{height?: number, readout?: HTMLElement | null, ariaLabel?: string}} [opts]
   */
  constructor(host, {height = 170, readout = null, ariaLabel = 'Leistungskurve'} = {}) {
    super(host, {height, pad: {l: 40, r: 12, t: 12, b: 24}, interactive: false, ariaLabel});
    this.canvas.setAttribute('aria-label', ariaLabel);
    this.canvas.classList.add('curve-canvas');
    this.readout = readout;
    /** @type {{seconds: number, watts: number, label: string}[]} */
    this.curve = [];
    /** @type {number | null} */
    this.ftp = null;
    /** @type {number | null} Index des gezeigten Punkts */
    this.hover = null;
    const pick = (/** @type {PointerEvent} */ e) => {
      const f = this.geometry();
      if (!f) return;
      const x = e.clientX - this.canvas.getBoundingClientRect().left;
      let best = null,
        dist = Infinity;
      this.curve.forEach((c, i) => {
        const d = Math.abs(f.xOf(c.seconds) - x);
        if (d < dist) {
          dist = d;
          best = i;
        }
      });
      if (best !== this.hover) {
        this.hover = best;
        this.draw();
      }
    };
    this.canvas.addEventListener('pointermove', pick);
    this.canvas.addEventListener('pointerdown', pick);
    this.canvas.addEventListener('pointerleave', () => {
      this.hover = null;
      this.draw();
    });
  }
  /**
   * @param {{seconds: number, watts: number, label: string}[]} curve
   * @param {number | null} [ftp]
   */
  setData(curve, ftp = null) {
    this.curve = curve;
    this.ftp = Number.isFinite(ftp) && /** @type {number} */ (ftp) > 0 ? ftp : null;
    this.hover = null;
    this.draw();
  }
  /** Maßstab aus Daten und Fläche (ohne zu zeichnen). */
  geometry() {
    const c = this.curve,
      w = this.cssW;
    if (c.length < 2 || !w) return null;
    const r = {
      x: this.pad.l,
      y: this.pad.t,
      w: Math.max(10, w - this.pad.l - this.pad.r),
      h: Math.max(10, this.cssH - this.pad.t - this.pad.b),
    };
    const l0 = Math.log(c[0].seconds),
      l1 = Math.log(c.at(-1).seconds);
    const top = c.reduce((m, p) => Math.max(m, p.watts), this.ftp ?? 0);
    const ys = niceScale(0, top * 1.08, 4);
    return {
      r,
      ys,
      xOf: (/** @type {number} */ s) => r.x + ((Math.log(s) - l0) / Math.max(1e-9, l1 - l0)) * r.w,
      yOf: (/** @type {number} */ v) => r.y + r.h - ((v - ys.min) / (ys.max - ys.min)) * r.h,
    };
  }
  draw() {
    const f = this.frame();
    if (!f) return;
    const g = this.geometry();
    const {ctx} = f;
    if (!g) {
      setText(this.readout, '');
      return;
    }
    const {r, ys, xOf, yOf} = g,
      c = this.curve,
      accent = tok('--ch-power');
    ctx.font = this.font;
    ctx.textBaseline = 'middle';
    for (const v of ys.ticks) {
      const y = Math.round(yOf(v)) + 0.5;
      ctx.strokeStyle = tok('--chart-grid');
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(r.x, y);
      ctx.lineTo(r.x + r.w, y);
      ctx.stroke();
      ctx.fillStyle = tok('--text-3');
      const label = num(v);
      ctx.fillText(label, r.x - 8 - ctx.measureText(label).width, y);
    }
    // x-Achse: wenige feste Marken
    ctx.textBaseline = 'alphabetic';
    let lastEnd = -Infinity;
    for (const [s, label] of /** @type {[number, string][]} */ ([
      [1, '1 s'],
      [5, '5 s'],
      [15, '15 s'],
      [60, '1 min'],
      [300, '5 min'],
      [1200, '20 min'],
      [3600, '1 h'],
      [10800, '3 h'],
    ])) {
      if (s < c[0].seconds || s > c.at(-1).seconds) continue;
      const x = xOf(s),
        tw = ctx.measureText(label).width,
        lx = Math.max(r.x, Math.min(r.x + r.w - tw, x - tw / 2));
      if (lx < lastEnd + 8) continue;
      ctx.fillStyle = tok('--text-3');
      ctx.fillText(label, lx, f.h - 6);
      lastEnd = lx + tw;
    }
    if (this.ftp && this.ftp < ys.max) {
      const y = Math.round(yOf(this.ftp)) + 0.5;
      ctx.setLineDash([4, 4]);
      ctx.strokeStyle = tok('--text-3');
      ctx.beginPath();
      ctx.moveTo(r.x, y);
      ctx.lineTo(r.x + r.w, y);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = tok('--text-2');
      ctx.textBaseline = 'bottom';
      const t = `FTP ${this.ftp}`;
      ctx.fillText(t, r.x + r.w - ctx.measureText(t).width - 4, y - 3);
    }
    // Fläche und Linie
    const grad = ctx.createLinearGradient(0, r.y, 0, r.y + r.h);
    grad.addColorStop(0, alpha(accent, 0.35));
    grad.addColorStop(1, alpha(accent, 0.02));
    ctx.beginPath();
    ctx.moveTo(xOf(c[0].seconds), r.y + r.h);
    for (const p of c) ctx.lineTo(xOf(p.seconds), yOf(p.watts));
    ctx.lineTo(xOf(c.at(-1).seconds), r.y + r.h);
    ctx.closePath();
    ctx.fillStyle = grad;
    ctx.fill();
    ctx.beginPath();
    c.forEach((p, i) =>
      i ? ctx.lineTo(xOf(p.seconds), yOf(p.watts)) : ctx.moveTo(xOf(p.seconds), yOf(p.watts)),
    );
    ctx.strokeStyle = accent;
    ctx.lineWidth = 2;
    ctx.lineJoin = 'round';
    ctx.stroke();
    // gezeigter Punkt
    const i = this.hover;
    if (i !== null && c[i]) {
      const x = xOf(c[i].seconds),
        y = yOf(c[i].watts);
      ctx.strokeStyle = alpha(tok('--text-2'), 0.6);
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(Math.round(x) + 0.5, r.y);
      ctx.lineTo(Math.round(x) + 0.5, r.y + r.h);
      ctx.stroke();
      ctx.fillStyle = tok('--bg');
      ctx.beginPath();
      ctx.arc(x, y, 6, 0, 7);
      ctx.fill();
      ctx.fillStyle = accent;
      ctx.beginPath();
      ctx.arc(x, y, 4, 0, 7);
      ctx.fill();
    }
    setText(this.readout, i !== null && c[i] ? `${c[i].label} · ${num(c[i].watts)} W` : '');
  }
}

/**
 * Läufe gleicher Zone: [erster Index, letzter Index, Zone] – damit eine Fläche je Lauf gezeichnet wird.
 * @param {ArrayLike<number>} values
 * @param {(v: number) => number} zoneOf
 * @returns {[number, number, number][]}
 */
export function zoneRuns(values, zoneOf) {
  /** @type {[number, number, number][]} */
  const out = [];
  for (let j = 0; j < values.length; j++) {
    const z = zoneOf(values[j]),
      last = out.at(-1);
    if (last && last[2] === z && last[1] === j - 1) last[1] = j;
    else out.push([j, j, z]);
  }
  return out;
}

/**
 * Fitness und Form über die Tage: oben Fitness (CTL) und Ermüdung (ATL) als Linien, unten die Form (TSB)
 * als Säulen um die Null-Linie (positiv = frisch, negativ = belastet). Zeigen blendet den Tag ein.
 */
export class FitnessChart extends BaseChart {
  /**
   * @param {HTMLElement} host
   * @param {{height?: number, readout?: HTMLElement | null}} [opts]
   */
  constructor(host, {height = 190, readout = null} = {}) {
    super(host, {
      height,
      pad: {l: 40, r: 12, t: 10, b: 24},
      interactive: false,
      ariaLabel: 'Fitness und Form',
    });
    this.canvas.setAttribute('aria-label', 'Fitness, Ermüdung und Form je Tag');
    this.readout = readout;
    /** @type {{at: number, ctl: number, atl: number, tsb: number}[]} */
    this.series = [];
    /** @type {number | null} */
    this.hover = null;
    const pick = (/** @type {PointerEvent} */ e) => {
      const n = this.series.length;
      if (n < 2 || !this.cssW) return;
      const x = e.clientX - this.canvas.getBoundingClientRect().left;
      const w = Math.max(10, this.cssW - this.pad.l - this.pad.r);
      const i = Math.max(0, Math.min(n - 1, Math.round(((x - this.pad.l) / w) * (n - 1))));
      if (i !== this.hover) {
        this.hover = i;
        this.draw();
      }
    };
    this.canvas.addEventListener('pointermove', pick);
    this.canvas.addEventListener('pointerdown', pick);
    this.canvas.addEventListener('pointerleave', () => {
      this.hover = null;
      this.draw();
    });
  }
  /** @param {{at: number, ctl: number, atl: number, tsb: number}[]} series */
  setData(series) {
    this.series = series;
    this.hover = null;
    this.draw();
  }
  draw() {
    const f = this.frame();
    if (!f) return;
    const c = this.series,
      {ctx, r} = f;
    if (c.length < 2) {
      setText(this.readout, '');
      return;
    }
    const gap = Math.round(r.h * 0.06),
      top = {x: r.x, y: r.y, w: r.w, h: Math.round((r.h - gap) * 0.66)};
    const bot = {x: r.x, y: top.y + top.h + gap, w: r.w, h: r.h - top.h - gap};
    const xOf = (/** @type {number} */ i) => r.x + (i / (c.length - 1)) * r.w;
    const hi = c.reduce((m, p) => Math.max(m, p.ctl, p.atl), 10);
    const ys = niceScale(0, hi * 1.05, 3);
    const yTop = (/** @type {number} */ v) => top.y + top.h - ((v - ys.min) / (ys.max - ys.min)) * top.h;
    const tsbMax = Math.max(10, ...c.map(p => Math.abs(p.tsb)));
    const zero = bot.y + bot.h / 2,
      yBot = (/** @type {number} */ v) => zero - (v / tsbMax) * (bot.h / 2);
    ctx.font = this.font;
    ctx.textBaseline = 'middle';
    // Gitter und Achse oben
    for (const v of ys.ticks) {
      const y = Math.round(yTop(v)) + 0.5;
      ctx.strokeStyle = tok('--chart-grid');
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(r.x, y);
      ctx.lineTo(r.x + r.w, y);
      ctx.stroke();
      ctx.fillStyle = tok('--text-3');
      const label = num(v);
      ctx.fillText(label, r.x - 8 - ctx.measureText(label).width, y);
    }
    // Form: Säulen um die Null
    const bw = Math.max(1, r.w / c.length - 1);
    c.forEach((p, i) => {
      const y = yBot(p.tsb);
      ctx.fillStyle = alpha(tok(p.tsb >= 0 ? '--ok' : '--warn'), i === this.hover ? 0.95 : 0.6);
      ctx.fillRect(xOf(i) - bw / 2, Math.min(y, zero), bw, Math.max(1, Math.abs(zero - y)));
    });
    ctx.strokeStyle = tok('--line');
    ctx.beginPath();
    ctx.moveTo(r.x, Math.round(zero) + 0.5);
    ctx.lineTo(r.x + r.w, Math.round(zero) + 0.5);
    ctx.stroke();
    ctx.fillStyle = tok('--text-3');
    ctx.fillText('0', r.x - 8 - ctx.measureText('0').width, zero);
    // Fitness (Fläche + Linie) und Ermüdung (Linie)
    const fit = tok('--info'),
      tired = tok('--ch-hr');
    const grad = ctx.createLinearGradient(0, top.y, 0, top.y + top.h);
    grad.addColorStop(0, alpha(fit, 0.3));
    grad.addColorStop(1, alpha(fit, 0.02));
    ctx.beginPath();
    ctx.moveTo(xOf(0), top.y + top.h);
    c.forEach((p, i) => ctx.lineTo(xOf(i), yTop(p.ctl)));
    ctx.lineTo(xOf(c.length - 1), top.y + top.h);
    ctx.closePath();
    ctx.fillStyle = grad;
    ctx.fill();
    for (const [key, color, width] of /** @type {const} */ ([
      ['atl', tired, 1.5],
      ['ctl', fit, 2.25],
    ])) {
      ctx.beginPath();
      c.forEach((p, i) => (i ? ctx.lineTo(xOf(i), yTop(p[key])) : ctx.moveTo(xOf(i), yTop(p[key]))));
      ctx.strokeStyle = color;
      ctx.lineWidth = width;
      ctx.lineJoin = 'round';
      ctx.stroke();
    }
    // x-Achse: Monatsanfänge (bei kurzer Reihe: Wochenanfänge)
    ctx.textBaseline = 'alphabetic';
    ctx.fillStyle = tok('--text-3');
    const weekly = c.length <= 45;
    let lastEnd = -Infinity;
    c.forEach((p, i) => {
      const d = new Date(p.at);
      if (weekly ? d.getDay() !== 1 : d.getDate() !== 1) return;
      const label = weekly
        ? d.toLocaleDateString('de-DE', {day: 'numeric', month: 'numeric'})
        : d.toLocaleDateString('de-DE', {month: 'short'});
      const tw = ctx.measureText(label).width,
        lx = Math.max(r.x, Math.min(r.x + r.w - tw, xOf(i) - tw / 2));
      if (lx < lastEnd + 10) return;
      ctx.fillText(label, lx, f.h - 6);
      lastEnd = lx + tw;
    });
    // gezeigter Tag
    const i = this.hover;
    if (i !== null && c[i]) {
      const x = Math.round(xOf(i)) + 0.5;
      ctx.strokeStyle = alpha(tok('--text-2'), 0.6);
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(x, r.y);
      ctx.lineTo(x, r.y + r.h);
      ctx.stroke();
      for (const [v, color] of /** @type {[number, string][]} */ ([
        [c[i].ctl, fit],
        [c[i].atl, tired],
      ])) {
        ctx.fillStyle = tok('--bg');
        ctx.beginPath();
        ctx.arc(xOf(i), yTop(v), 5, 0, 7);
        ctx.fill();
        ctx.fillStyle = color;
        ctx.beginPath();
        ctx.arc(xOf(i), yTop(v), 3.5, 0, 7);
        ctx.fill();
      }
    }
    const p = i !== null ? c[i] : null;
    setText(
      this.readout,
      p
        ? `${new Date(p.at).toLocaleDateString('de-DE', {weekday: 'short', day: 'numeric', month: 'short'})} · ` +
            `Fitness ${num(p.ctl)} · Ermüdung ${num(p.atl)} · Form ${p.tsb > 0 ? '+' : ''}${num(p.tsb)}`
        : '',
    );
  }
}

/**
 * Zugängliches Säulendiagramm aus DOM-Elementen (Trainingsvolumen je Woche/Monat). Jede Säule ist
 * fokussierbar und trägt ihren Wert als Text; Farbe ist nie der einzige Träger.
 * Klassen .vbars/.vbar-col/.vbar/.vbar-tip/.vbar-label (.bar ist der Fortschrittsbalken der 4.0-Oberfläche).
 * @template T
 * @param {HTMLElement} host
 * @param {T[]} items
 * @param {{value: (it: T) => number, format: (v: number) => string, label: (it: T) => string,
 *   title: (it: T) => string, key?: (it: T) => string, onPick?: ((it: T) => void) | null,
 *   current?: ((it: T) => boolean) | null}} opts
 *   key: data-k je Säule (Fokus bleibt beim Neuzeichnen); onPick: Säule wird ein Knopf (Klick, Enter, OK-Taste);
 *   current: diese Säule im Akzent (laufende Woche)
 */
export function renderBars(host, items, {value, format, label, title, key, onPick = null, current = null}) {
  const focused = document.activeElement;
  const keep = focused instanceof HTMLElement && host.contains(focused) ? focused.dataset.k : undefined;
  host.replaceChildren();
  let max = 0;
  for (const it of items) max = Math.max(max, value(it) || 0);
  const wrap = document.createElement('div');
  wrap.className = 'vbars';
  for (const it of items) {
    const v = value(it) || 0,
      col = document.createElement('div');
    col.className = 'vbar-col';
    const bar = document.createElement(onPick && v ? 'button' : 'div');
    bar.className = 'vbar';
    if (bar instanceof HTMLButtonElement) {
      bar.type = 'button';
      bar.addEventListener('click', () => onPick?.(it));
    } else {
      bar.tabIndex = 0;
      bar.setAttribute('role', 'img');
    }
    if (key) bar.dataset.k = key(it);
    if (current?.(it)) {
      bar.dataset.current = 'true';
      col.dataset.current = 'true';
    }
    bar.style.setProperty('--h', max ? String(Math.max(v > 0 ? 2 : 0, (v / max) * 100)) : '0');
    bar.title = title(it);
    bar.setAttribute('aria-label', `${title(it)}: ${format(v)}`);
    if (!v) bar.classList.add('is-empty');
    const tip = document.createElement('span');
    tip.className = 'vbar-tip';
    tip.textContent = format(v);
    bar.append(tip);
    const cap = document.createElement('span');
    cap.className = 'vbar-label';
    cap.textContent = label(it);
    col.append(bar, cap);
    wrap.append(col);
  }
  host.append(wrap);
  if (keep !== undefined)
    /** @type {HTMLElement | null} */ (wrap.querySelector(`[data-k="${CSS.escape(keep)}"]`))?.focus({
      preventScroll: true,
    });
}

export const motionOk = () => !reduceMotion();
