// @ts-check
// Cockpit for Race and TV: zone-tinted power, heart-rate zone, lap comparison and a live trace with
// zone-colored power columns plus the heart-rate line. Built for a TV read from a few meters away.
import {
  hardwareOf,
  BOUNDS,
  HR_BOUNDS,
  ZONES,
  HR_ZONES,
  zoneOf,
  hrZoneOf,
  liveValue,
  isLive,
  num,
  niceScale,
  shortLevel,
} from './core.js';
import {tok, alpha} from './charts.js';
import {$, el, setText} from './ui.js';

const SPAN_MS = 10 * 60_000,
  GAP_MS = 3500,
  HR_ZONE_TOKENS = ['--z1', '--z2', '--z3', '--z5', '--z6'];
let trace = null,
  lastTraceAt = 0,
  built = false;

// ---------- Rulers: zone scale with a live marker ----------
function buildRuler(node, edges, tokens, labels) {
  node.replaceChildren();
  const track = el('div', {class: 'ruler-track'});
  const span = edges.at(-1) - edges[0];
  edges.slice(0, -1).forEach((e, i) =>
    track.append(
      el('span', {
        class: 'ruler-seg',
        data: {i},
        style: {'--w': (((edges[i + 1] - e) / span) * 100).toFixed(3), '--c': `var(${tokens[i]})`},
      }),
    ),
  );
  node.append(
    track,
    el('span', {class: 'ruler-marker'}),
    el(
      'div',
      {class: 'ruler-labels'},
      ...labels.map(l =>
        el('span', {text: l.text, style: {'--at': (((l.at - edges[0]) / span) * 100).toFixed(2)}}),
      ),
    ),
  );
  node.dataset.built = '1';
}
function setRuler(node, pos, active) {
  const on = Number.isFinite(pos);
  node.dataset.off = String(!on);
  if (on)
    node
      .querySelector('.ruler-marker')
      ?.style.setProperty('--pos', (Math.max(0, Math.min(1, pos)) * 100).toFixed(2));
  node.querySelectorAll('.ruler-seg').forEach((s, i) => s.classList.toggle('is-on', i === active));
}

// ---------- Live trace (canvas) ----------
class Trace {
  constructor(host) {
    this.host = host;
    this.canvas = el('canvas', {
      class: 'trace-canvas',
      attrs: {role: 'img', 'aria-label': 'Leistung nach Zone und Puls, letzte 10 Minuten'},
    });
    host.append(this.canvas);
    this.ro = new ResizeObserver(() => this.draw(this.last));
    this.ro.observe(host);
    this.last = null;
  }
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
    }
    const ctx = this.canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    const {points, now, ftp, hrMax, laps} = input;
    const fs = Math.round(Math.max(11, Math.min(20, h * 0.06)));
    const font = `500 ${fs}px "Barlow Semi Condensed","Inter",system-ui,sans-serif`;
    const pad = {l: fs * 3, r: fs * 3, t: fs * 1.2, b: fs * 1.8},
      r = {x: pad.l, y: pad.t, w: w - pad.l - pad.r, h: h - pad.t - pad.b};
    if (r.w < 40 || r.h < 30) return;
    const t0 = now - SPAN_MS,
      xOf = t => r.x + ((t - t0) / SPAN_MS) * r.w;
    // scales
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
    const yP = v => r.y + r.h - ((v - ps.min) / (ps.max - ps.min)) * r.h;
    const hrTop = Math.max(hrMax || 0, hHi + 8, 120),
      hrBottom = hrMax ? Math.round(hrMax * 0.45) : Math.min(80, hLo - 10);
    const hs = niceScale(Number.isFinite(hrBottom) ? hrBottom : 60, hrTop, 4);
    const yH = v => r.y + r.h - ((v - hs.min) / (hs.max - hs.min)) * r.h;
    ctx.font = font;
    ctx.textBaseline = 'middle';
    // grid + watt axis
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
    // heart-rate axis (right)
    ctx.textAlign = 'left';
    ctx.fillStyle = alpha(tok('--ch-hr'), 0.75);
    for (const v of hs.ticks) if (v > hs.min && v < hs.max) ctx.fillText(num(v), r.x + r.w + fs * 0.5, yH(v));
    // power columns colored by zone
    // Each sample fills the time since the previous one; after a gap only its own second.
    const fills = ZONES.map((_, i) => {
      const c = tok(`--z${i + 1}`),
        g = ctx.createLinearGradient(0, r.y, 0, r.y + r.h);
      g.addColorStop(0, c);
      g.addColorStop(1, alpha(c, 0.3));
      return g;
    });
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
      ctx.fillStyle = fills[z - 1];
      ctx.fillRect(left, y, Math.max(1, right - left + 0.6), r.y + r.h - y);
      prev = p;
    }
    // FTP reference
    if (ftp > 0 && ftp < ps.max) {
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
    // lap starts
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
      // Label only when there is room: no overlap with the previous label or the plot edge.
      const text = `R${lap.number}`,
        tw = ctx.measureText(text).width,
        lx = Math.min(x + fs * 0.35, r.x + r.w - tw - fs * 0.2);
      if (lx > labelEnd + fs * 0.4) {
        ctx.fillStyle = tok('--text-2');
        ctx.fillText(text, lx, r.y + fs * 0.6);
        labelEnd = lx + tw;
      }
    }
    // heart-rate line (breaks across gaps)
    const hr = tok('--ch-hr');
    ctx.strokeStyle = hr;
    ctx.lineWidth = Math.max(2, fs * 0.17);
    ctx.lineJoin = 'round';
    ctx.shadowColor = alpha(hr, 0.55);
    ctx.shadowBlur = fs * 0.5;
    ctx.beginPath();
    let pen = false,
      last = null,
      lastHr = null;
    for (const p of points) {
      if (p.at < t0) continue;
      if (!Number.isFinite(p.heartRate) || (last && p.at - last.at > 5000)) {
        pen = false;
      }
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
    ctx.shadowBlur = 0;
    // end markers
    if (lastHr && now - lastHr.at < 5000) {
      ctx.fillStyle = hr;
      ctx.beginPath();
      ctx.arc(xOf(lastHr.at), yH(lastHr.heartRate), fs * 0.32, 0, Math.PI * 2);
      ctx.fill();
    }
    // time axis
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

// ---------- Build & render ----------
export function initCockpit(_app) {
  trace = new Trace($('[data-hud-trace]'));
  built = true;
}
export function showCockpit(app, mode) {
  setText($('[data-ck-mode]'), mode === 'tv' ? 'TV' : 'Race');
  $('#cockpit').setAttribute('aria-label', mode === 'tv' ? 'TV-Ansicht' : 'Race-Modus');
  $('#cockpit').dataset.mode = mode;
  requestAnimationFrame(() => renderCockpit(app, 'route'));
}
function chip(list, key, text, tone, present = true) {
  let li = list.querySelector(`[data-chip="${key}"]`);
  if (!li) {
    li = el(
      'li',
      {class: 'ck-chip', data: {chip: key}},
      el('span', {class: 'dot', attrs: {'aria-hidden': 'true'}}),
      el('span'),
    );
    list.append(li);
  }
  li.hidden = !present;
  li.dataset.tone = tone;
  setText(li.lastChild, text);
}
function renderChips(app) {
  const list = $('[data-ck-chips]'),
    s = app.state.snap,
    d = s?.devices ?? {},
    k = d.kickr ?? {},
    stale = app.streamStale;
  const hw = hardwareOf(s);
  const via = k.source === 'ble' ? 'Bluetooth' : 'WLAN';
  chip(
    list,
    'kickr',
    `${hw.trainer.name} ${via}`,
    stale || !s ? 'crit' : k.fresh ? 'ok' : 'warn',
    hw.trainer.present,
  );
  const hrOk = isLive(app.measurements()?.heartRate);
  chip(list, 'hr', 'Puls', stale || !s ? 'crit' : hrOk ? 'ok' : 'warn', hw.heartRate.present);
  const c = s?.control,
    sent = c?.recordLevel ?? null;
  chip(
    list,
    'fan',
    sent ? `Lüfter ${shortLevel(sent)}${c.mode === 'Simulation' ? ' (Sim.)' : ''}` : 'Lüfter —',
    d.funkstation?.online ? 'idle' : 'warn',
    hw.fan.present,
  );
  // 3.4: Ohne HTTPS kein Wake Lock – Bildschirm kann ausgehen.
  chip(list, 'wake', 'Display-Sperre: nur über HTTPS', 'warn', Boolean(app.state.wakeLockMissing));
}
function renderPower(app) {
  const node = $('[data-hud-power]'),
    m = app.measurements(),
    p = liveValue(m?.power),
    ftp = app.ftp(),
    z = zoneOf(p, ftp);
  if (z) node.dataset.z = String(z);
  else delete node.dataset.z;
  setText($('[data-hud-zone]'), z ? `Z${z} ${ZONES[z - 1].name}` : 'Keine Zone');
  const ruler = $('[data-hud-ruler="power"]');
  if (ruler.dataset.ftp !== String(ftp)) {
    ruler.dataset.ftp = String(ftp);
    buildRuler(
      ruler,
      [0, ...BOUNDS, 1.6],
      ZONES.map((_, i) => `--z${i + 1}`),
      [
        {at: 0, text: '0'},
        {at: 1, text: ftp ? `FTP ${ftp}` : 'FTP'},
        {at: 1.5, text: '150 %'},
      ],
    );
  }
  setRuler(ruler, z && ftp ? p / ftp / 1.6 : NaN, z ? z - 1 : -1);
}
function renderHr(app) {
  const node = $('[data-hud-hr]'),
    m = app.measurements(),
    h = liveValue(m?.heartRate),
    hrMax = app.hrMax(),
    z = hrZoneOf(h, hrMax);
  if (z) node.dataset.z = String(z);
  else delete node.dataset.z;
  const present = hardwareOf(app.state.snap).heartRate.present;
  setText(
    $('[data-hud-hrzone]'),
    !present
      ? 'Kein Pulsgurt eingerichtet'
      : z
        ? `Zone ${z} ${HR_ZONES[z - 1].name}`
        : hrMax
          ? 'Keine Zone'
          : 'HFmax im Profil eintragen',
  );
  const ruler = $('[data-hud-ruler="hr"]');
  ruler.hidden = !hrMax || !present;
  if (hrMax && ruler.dataset.max !== String(hrMax)) {
    ruler.dataset.max = String(hrMax);
    buildRuler(ruler, [0.5, ...HR_BOUNDS, 1], HR_ZONE_TOKENS, [
      {at: 0.5, text: String(Math.round(hrMax * 0.5))},
      {at: 0.8, text: String(Math.round(hrMax * 0.8))},
      {at: 1, text: `${hrMax}`},
    ]);
  }
  if (hrMax) setRuler(ruler, z ? (h / hrMax - 0.5) / 0.5 : NaN, z ? z - 1 : -1);
}
function renderLap(app) {
  const laps = app.state.analysis?.laps ?? [],
    cur = laps.at(-1),
    prev = laps.at(-2),
    rec = Boolean(app.state.active);
  const box = $('[data-hud-lap]');
  box.dataset.rec = String(rec);
  let cmp = '';
  if (
    rec &&
    cur &&
    prev &&
    Number.isFinite(cur.metrics?.avgPower) &&
    Number.isFinite(prev.metrics?.avgPower)
  ) {
    const d = Math.round(cur.metrics.avgPower - prev.metrics.avgPower);
    cmp = `${d > 0 ? '+' : d < 0 ? '−' : '±'}${Math.abs(d)} W zu Runde ${prev.number}`;
  } else if (!rec)
    cmp =
      app.state.route.mode === 'tv'
        ? 'OK auf der Fernbedienung startet die Aufzeichnung'
        : 'Aufzeichnung starten, um Runden zu messen';
  setText($('[data-hud-lapcmp]'), cmp);
}
function renderZoneBar(app) {
  const bar = $('[data-hud-zonebar]'),
    secs = app.state.analysis?.stats?.zoneSeconds ?? null;
  const total = (secs ?? []).reduce((a, b) => a + (Number.isFinite(b) ? b : 0), 0);
  bar.parentElement.hidden = !(total > 0);
  if (!(total > 0)) return;
  if (bar.children.length !== 7)
    bar.replaceChildren(
      ...ZONES.map((z, i) =>
        el('span', {
          class: 'zb-seg',
          style: {'--c': `var(--z${i + 1})`},
          attrs: {title: `Z${z.n} ${z.name}`},
        }),
      ),
    );
  secs.forEach((s, i) =>
    bar.children[i].style.setProperty('--w', (((Number.isFinite(s) ? s : 0) / total) * 100).toFixed(2)),
  );
}
export function renderCockpit(app, reason) {
  if (!built || app.state.route.mode === 'standard') return;
  renderPower(app);
  renderHr(app);
  renderLap(app);
  renderChips(app);
  renderZoneBar(app);
  const now = Date.now();
  if (reason === 'route' || reason === 'buffer' || now - lastTraceAt >= 900) {
    lastTraceAt = now;
    trace.draw({
      points: app.state.buffer,
      now: app.now(),
      ftp: app.ftp(),
      hrMax: app.hrMax(),
      laps: app.state.analysis?.laps ?? app.state.active?.laps ?? [],
    });
  }
}
