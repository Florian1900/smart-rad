// @ts-check
// 4.4.1: Bild zur Fahrt (1080 × 1080, PNG) – zum Hinzufügen in der Strava-App. Die Strava-API nimmt keine Bilder an.
// Ruhig wie die App: dunkler Grund, ein Akzent (Lime) für Leistung, große Zahlen. Farben aus den CSS-Tokens.
import {tok, alpha} from './charts.js';

const SIZE = 1080;
const PAD = 84;

/**
 * Text auf höchstens `lines` Zeilen umbrechen; was nicht passt, endet mit „…“.
 * @param {CanvasRenderingContext2D} c @param {string} text @param {number} width @param {number} lines
 */
function wrap(c, text, width, lines) {
  const words = text.split(/\s+/).filter(Boolean);
  /** @type {string[]} */
  const out = [];
  let line = '';
  for (const word of words) {
    const next = line ? `${line} ${word}` : word;
    if (c.measureText(next).width <= width || !line) line = next;
    else {
      out.push(line);
      line = word;
    }
  }
  if (line) out.push(line);
  if (out.length <= lines) return out;
  const kept = out.slice(0, lines);
  let last = kept[lines - 1];
  while (last.length > 1 && c.measureText(`${last} …`).width > width) last = last.slice(0, -1);
  kept[lines - 1] = `${last.trimEnd()} …`;
  return kept;
}

/**
 * Bild zeichnen und als PNG liefern.
 * @param {ReturnType<typeof import('./core.js').stravaCardModel>} m
 * @returns {Promise<Blob>}
 */
export async function stravaCardBlob(m) {
  const num = 'Barlow Semi Condensed, Segoe UI, Roboto, Arial, sans-serif';
  const ui = getComputedStyle(document.body).fontFamily || 'system-ui, sans-serif';
  // Zahlenschrift sicher geladen, bevor gezeichnet wird (sonst Ersatzschrift im Bild)
  await Promise.all(
    ['600 40px', '700 40px'].map(f => document.fonts?.load(`${f} "Barlow Semi Condensed"`).catch(() => [])),
  );
  const canvas = document.createElement('canvas');
  canvas.width = SIZE;
  canvas.height = SIZE;
  const c = /** @type {CanvasRenderingContext2D} */ (canvas.getContext('2d'));
  const bg = tok('--bg');
  const surface = tok('--surface');
  const text = tok('--text');
  const accent = tok('--accent');
  const muted = tok('--line-strong');
  c.fillStyle = bg;
  c.fillRect(0, 0, SIZE, SIZE);
  c.textBaseline = 'alphabetic';

  // Kopf: Marke links, Datum rechts
  c.fillStyle = accent;
  c.font = `700 30px ${num}`;
  c.letterSpacing = '4px';
  c.fillText('SMART RAD', PAD, PAD + 26);
  c.letterSpacing = '0px';
  c.fillStyle = muted;
  c.font = `500 30px ${ui}`;
  c.textAlign = 'right';
  c.fillText(m.date, SIZE - PAD, PAD + 26);
  c.textAlign = 'left';

  // Titel (höchstens zwei Zeilen)
  c.fillStyle = text;
  c.font = `700 76px ${num}`;
  const title = wrap(c, m.title, SIZE - 2 * PAD, 2);
  title.forEach((line, i) => c.fillText(line, PAD, PAD + 130 + i * 80));
  let y = PAD + 130 + (title.length - 1) * 80 + 50;

  // Leistungsverlauf als Fläche
  const chartH = 260;
  if (m.series.length >= 2 && m.max > 0) {
    const w = SIZE - 2 * PAD;
    const top = y + 10;
    const base = top + chartH;
    const xOf = (/** @type {number} */ i) => PAD + (i / (m.series.length - 1)) * w;
    const yOf = (/** @type {number} */ v) => base - (v / (m.max * 1.08)) * chartH;
    const grad = c.createLinearGradient(0, top, 0, base);
    grad.addColorStop(0, alpha(accent, 0.42));
    grad.addColorStop(1, alpha(accent, 0));
    // Abschnitte ohne Lücke einzeln füllen und nachziehen
    /** @type {number[][]} */
    const runs = [];
    m.series.forEach((v, i) => {
      if (v === null) return;
      const last = runs.at(-1);
      if (last && last.at(-1) === i - 1) last.push(i);
      else runs.push([i]);
    });
    for (const run of runs) {
      c.beginPath();
      run.forEach((i, k) =>
        k
          ? c.lineTo(xOf(i), yOf(/** @type {number} */ (m.series[i])))
          : c.moveTo(xOf(i), yOf(/** @type {number} */ (m.series[i]))),
      );
      c.lineTo(xOf(/** @type {number} */ (run.at(-1))), base);
      c.lineTo(xOf(run[0]), base);
      c.closePath();
      c.fillStyle = grad;
      c.fill();
      c.beginPath();
      run.forEach((i, k) =>
        k
          ? c.lineTo(xOf(i), yOf(/** @type {number} */ (m.series[i])))
          : c.moveTo(xOf(i), yOf(/** @type {number} */ (m.series[i]))),
      );
      c.strokeStyle = accent;
      c.lineWidth = 5;
      c.lineJoin = 'round';
      c.stroke();
    }
    c.fillStyle = tok('--line');
    c.fillRect(PAD, base, w, 2);
    y = base + 60;
  }

  // Werte: bis zu sechs Kacheln, drei je Zeile
  const cols = 3;
  const gap = 20;
  const tileW = (SIZE - 2 * PAD - (cols - 1) * gap) / cols;
  const rows = Math.ceil(m.tiles.length / cols);
  const tileH = Math.min(170, (SIZE - PAD - y - (rows - 1) * gap) / Math.max(rows, 1));
  m.tiles.forEach((t, i) => {
    const x = PAD + (i % cols) * (tileW + gap);
    const ty = y + Math.floor(i / cols) * (tileH + gap);
    c.fillStyle = surface;
    c.beginPath();
    c.roundRect(x, ty, tileW, tileH, 22);
    c.fill();
    c.fillStyle = muted;
    c.font = `500 26px ${ui}`;
    c.fillText(t.label, x + 28, ty + 48);
    c.fillStyle = t.key === 'power' ? accent : text;
    c.font = `700 72px ${num}`;
    c.fillText(t.value, x + 28, ty + tileH - 32);
    const vw = c.measureText(t.value).width;
    c.fillStyle = muted;
    c.font = `600 32px ${num}`;
    c.fillText(t.unit, x + 28 + vw + 10, ty + tileH - 32);
  });

  return new Promise((resolve, reject) =>
    canvas.toBlob(
      b => (b ? resolve(b) : reject(new Error('Bild konnte nicht erstellt werden'))),
      'image/png',
    ),
  );
}

/**
 * Bild teilen (Handy, sichere Verbindung: Teilen-Menü, z. B. direkt zu Strava oder in die Fotos) oder herunterladen.
 * @param {Blob} blob @param {string} fileName @param {string} title
 * @returns {Promise<'shared' | 'saved' | 'cancelled'>}
 */
export async function saveCard(blob, fileName, title) {
  const file = new File([blob], fileName, {type: 'image/png'});
  if (typeof navigator.canShare === 'function' && navigator.canShare({files: [file]})) {
    try {
      await navigator.share({files: [file], title});
      return 'shared';
    } catch (e) {
      if (/** @type {Error} */ (e)?.name === 'AbortError') return 'cancelled';
      // Teilen nicht möglich: herunterladen
    }
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
  return 'saved';
}
