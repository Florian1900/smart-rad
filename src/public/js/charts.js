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
   *   readout?: HTMLElement | null, live?: boolean, label?: string, area?: boolean, zoneBand?: boolean}} opts
   *   area: Fläche unter der Kurve mit Verlauf (Kanalfarbe → transparent);
   *   zoneBand: schmales Band in Zonenfarben am Boden statt der Zonen-Hintergrundstreifen (braucht setFtp).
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
    if (this.ftp && !this.zoneBand) {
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
      if (this.area) {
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
      ctx.fillStyle = alpha(color, this.area ? 0.18 : 0.28);
      for (const s of segments)
        for (const c of s) {
          const y0 = yOf(c.max),
            y1 = yOf(c.min);
          ctx.fillRect(c.x, y0, 1, Math.max(1, y1 - y0));
        }
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.5;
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
        seg.push([this.xOf(p.at, r), yOf(v)]);
      }
      if (seg.length) segments.push(seg);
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
      ctx.strokeStyle = color;
      ctx.lineWidth = 2;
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
    if (this.zoneBand && this.ftp) this.drawZoneBand(ctx, r, i0, i1);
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
 * Zugängliches Säulendiagramm aus DOM-Elementen (Trainingsvolumen je Woche/Monat). Jede Säule ist
 * fokussierbar und trägt ihren Wert als Text; Farbe ist nie der einzige Träger.
 * Klassen .vbars/.vbar-col/.vbar/.vbar-tip/.vbar-label (.bar ist der Fortschrittsbalken der 4.0-Oberfläche).
 * @template T
 * @param {HTMLElement} host
 * @param {T[]} items
 * @param {{value: (it: T) => number, format: (v: number) => string, label: (it: T) => string,
 *   title: (it: T) => string, key?: (it: T) => string, onPick?: ((it: T) => void) | null}} opts
 *   key: data-k je Säule (Fokus bleibt beim Neuzeichnen); onPick: Säule wird ein Knopf (Klick, Enter, OK-Taste)
 */
export function renderBars(host, items, {value, format, label, title, key, onPick = null}) {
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
