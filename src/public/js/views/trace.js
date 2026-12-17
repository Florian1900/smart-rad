// @ts-check
// 4.0: Cockpit-Kurve der letzten 10 Minuten (aus dem TV-Modus von 3.x): Leistungssäulen in Zonenfarbe, FTP-Linie,
// Rundenbeginn und die Pulslinie. Für schwache Fire-TV-Sticks: kein Schatten, Farbverläufe nur bei
// Größenänderung neu, höchstens alle 2 s gezeichnet (siehe Aufrufer).
import {ZONES, zoneOf, num, niceScale} from '../core.js';
import {tok, alpha} from '../charts.js';

const SPAN_MS = 10 * 60_000,
  GAP_MS = 3500;

/**
 * @typedef {{points: any[], now: number, ftp: number | null, hrMax: number | null, laps: any[]}} TraceInput
 */

export class Trace {
  /** @param {HTMLElement} host */
  constructor(host) {
    this.host = host;
    this.canvas = document.createElement('canvas');
    this.canvas.className = 'trace-canvas';
    this.canvas.setAttribute('role', 'img');
    this.canvas.setAttribute('aria-label', 'Leistung nach Zone und Puls, letzte 10 Minuten');
    host.append(this.canvas);
    /** @type {TraceInput | null} */
    this.last = null;
    /** @type {{h: number, fills: CanvasGradient[]} | null} */
    this.cache = null;
    this.ro = new ResizeObserver(() => this.draw(this.last));
    this.ro.observe(host);
  }
  destroy() {
    this.ro.disconnect();
    this.canvas.remove();
  }
  /** @param {TraceInput | null} input */
  draw(input) {
    this.last = input;
    if (!input) return;
    const w = this.host.clientWidth,
      h = this.host.clientHeight;
    if (!w || !h) return;
    const dpr = Math.min(2, Math.max(1, window.devicePixelRatio || 1));
    if (this.canvas.width !== Math.round(w * dpr) || this.canvas.height !== Math.round(h * dpr)) {
      this.canvas.width = Math.round(w * dpr);
      this.canvas.height = Math.round(h * dpr);
      this.cache = null;
    }
    const ctx = /** @type {CanvasRenderingContext2D} */ (this.canvas.getContext('2d'));
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    const {points, now, ftp, hrMax, laps} = input;
    const fs = Math.round(Math.max(11, Math.min(20, h * 0.06)));
    const pad = {l: fs * 2.8, r: fs * 2.6, t: fs * 1.1, b: fs * 1.7},
      r = {x: pad.l, y: pad.t, w: w - pad.l - pad.r, h: h - pad.t - pad.b};
    if (r.w < 40 || r.h < 30) return;
    const t0 = now - SPAN_MS,
      xOf = (/** @type {number} */ t) => r.x + ((t - t0) / SPAN_MS) * r.w;
    let pMax = 0,
      hLo = Infinity,
      hHi = 0;
    for (const p of points) {
      if (p.at < t0) continue;
      if (Number.isFinite(p.power)) pMax = Math.max(pMax, p.power);
      if (Number.isFinite(p.heartRate)) {
        hLo = Math.min(hLo, p.heartRate);
        hHi = Math.max(hHi, p.heartRate);
      }
    }
    const ps = niceScale(0, Math.max(200, (ftp || 0) * 1.3, pMax * 1.08), 4);
    const yP = (/** @type {number} */ v) => r.y + r.h - ((v - ps.min) / (ps.max - ps.min)) * r.h;
    const hrTop = Math.max(hrMax || 0, hHi + 8, 120),
      hrBottom = hrMax ? Math.round(hrMax * 0.45) : Math.min(80, hLo - 10);
    const hs = niceScale(Number.isFinite(hrBottom) ? hrBottom : 60, hrTop, 4);
    const yH = (/** @type {number} */ v) => r.y + r.h - ((v - hs.min) / (hs.max - hs.min)) * r.h;
    ctx.font = `500 ${fs}px "Barlow Semi Condensed", system-ui, sans-serif`;
    ctx.textBaseline = 'middle';
    ctx.lineWidth = 1;
    for (const v of ps.ticks) {
      const y = Math.round(yP(v)) + 0.5;
      ctx.strokeStyle = tok('--chart-grid');
      ctx.beginPath();
      ctx.moveTo(r.x, y);
      ctx.lineTo(r.x + r.w, y);
      ctx.stroke();
      ctx.fillStyle = tok('--text-3');
      ctx.textAlign = 'right';
      ctx.fillText(num(v), r.x - fs * 0.5, y);
    }
    ctx.textAlign = 'left';
    ctx.fillStyle = alpha(tok('--ch-hr'), 0.75);
    for (const v of hs.ticks) if (v > hs.min && v < hs.max) ctx.fillText(num(v), r.x + r.w + fs * 0.5, yH(v));
    if (!this.cache || this.cache.h !== h)
      this.cache = {
        h,
        fills: ZONES.map((_, i) => {
          const c = tok(`--z${i + 1}`),
            g = ctx.createLinearGradient(0, r.y, 0, r.y + r.h);
          g.addColorStop(0, c);
          g.addColorStop(1, alpha(c, 0.3));
          return g;
        }),
      };
    // Säulen: jeder Messpunkt füllt die Zeit seit dem vorigen; nach einer Lücke nur seine eigene Sekunde.
    /** @type {any} */
    let prev = null;
    for (const p of points) {
      if (p.at < t0 - 1000 || !Number.isFinite(p.power)) {
        prev = null;
        continue;
      }
      const contiguous = prev && p.at - prev.at <= GAP_MS;
      const left = Math.max(r.x, xOf(contiguous ? prev.at : p.at - 1000)),
        right = xOf(p.at);
      const z = zoneOf(p.power, ftp) ?? 1,
        y = yP(Math.min(p.power, ps.max));
      ctx.fillStyle = this.cache.fills[z - 1];
      ctx.fillRect(left, y, Math.max(1, right - left + 0.6), r.y + r.h - y);
      prev = p;
    }
    if (ftp && ftp > 0 && ftp < ps.max) {
      const y = Math.round(yP(ftp)) + 0.5;
      ctx.setLineDash([fs * 0.5, fs * 0.4]);
      ctx.strokeStyle = alpha(tok('--text'), 0.55);
      ctx.beginPath();
      ctx.moveTo(r.x, y);
      ctx.lineTo(r.x + r.w, y);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = tok('--text-2');
      ctx.textAlign = 'left';
      ctx.fillText(`FTP ${ftp}`, r.x + fs * 0.4, y - fs * 0.7);
    }
    ctx.textAlign = 'left';
    let labelEnd = -Infinity;
    for (const lap of laps ?? []) {
      if (lap.number < 2 || lap.started_at < t0 || lap.started_at > now) continue;
      const x = Math.round(xOf(lap.started_at)) + 0.5;
      ctx.strokeStyle = alpha(tok('--text'), 0.35);
      ctx.beginPath();
      ctx.moveTo(x, r.y);
      ctx.lineTo(x, r.y + r.h);
      ctx.stroke();
      const text = `R${lap.number}`,
        tw = ctx.measureText(text).width,
        lx = Math.min(x + fs * 0.35, r.x + r.w - tw - fs * 0.2);
      if (lx > labelEnd + fs * 0.4) {
        ctx.fillStyle = tok('--text-2');
        ctx.fillText(text, lx, r.y + fs * 0.6);
        labelEnd = lx + tw;
      }
    }
    const hr = tok('--ch-hr');
    ctx.strokeStyle = hr;
    ctx.lineWidth = Math.max(2, fs * 0.17);
    ctx.lineJoin = 'round';
    ctx.beginPath();
    let pen = false;
    /** @type {any} */
    let last = null,
      lastHr = null;
    for (const p of points) {
      if (p.at < t0) continue;
      if (!Number.isFinite(p.heartRate) || (last && p.at - last.at > 5000)) pen = false;
      if (Number.isFinite(p.heartRate)) {
        const x = xOf(p.at),
          y = yH(p.heartRate);
        if (pen) ctx.lineTo(x, y);
        else ctx.moveTo(x, y);
        pen = true;
        lastHr = p;
      }
      last = p;
    }
    ctx.stroke();
    if (lastHr && now - lastHr.at < 5000) {
      ctx.fillStyle = hr;
      ctx.beginPath();
      ctx.arc(xOf(lastHr.at), yH(lastHr.heartRate), fs * 0.32, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.fillStyle = tok('--text-3');
    ctx.textBaseline = 'alphabetic';
    for (const [m, label, align] of /** @type {[number, string, CanvasTextAlign][]} */ ([
      [10, '−10 min', 'left'],
      [5, '−5 min', 'center'],
      [0, 'jetzt', 'right'],
    ])) {
      ctx.textAlign = align;
      ctx.fillText(label, xOf(now - m * 60000), h - fs * 0.35);
    }
  }
}
