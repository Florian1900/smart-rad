// @ts-check
// 3.5: Profile und lernende Vorschläge für Smart Auto. Reine Rechnung: Komfort-Rückmeldungen der letzten Fahrten
// rein, höchstens wenige begrenzte Vorschläge raus. Regler und Aufwärmzeit ändern sich nie von selbst – jeder
// Vorschlag braucht Zustimmung, jede Änderung ist rückgängig zu machen (Verlauf in der Einstellungsdatei).
// 4.5: Von selbst lernt nur das Komfort-Gedächtnis (body.js); solange es etwas weiß, ruhen diese Vorschläge.
import {PERSONAL_BIAS_LIMIT} from './demand.js';

/** Benannte Einstellungssätze. „Individuell“ nutzt nur den persönlichen Regler und gelernte Werte. */
export const PROFILES = Object.freeze({
  smart: {label: 'Smart Auto', text: 'Ausgewogen – Standard', settings: {}},
  sanft: {
    label: 'Sanft',
    text: 'Später und weniger Wind, langsamer hoch',
    settings: {personalBias: -8, riseTau: 60, fallTau: 300},
  },
  intensiv: {
    label: 'Intensiv',
    text: 'Früher und mehr Wind, schnell hoch',
    settings: {personalBias: 8, riseTau: 30, fallTau: 240},
  },
  intervalle: {
    label: 'Intervalle',
    text: 'Reagiert schnell, hält Pausen länger',
    settings: {riseTau: 25, fallTau: 420},
  },
  individuell: {label: 'Individuell', text: 'Deine eigenen und gelernten Werte', settings: {}},
});
/** @typedef {keyof typeof PROFILES} ProfileName */

/** Ab so vielen vergleichbaren Fahrten mit gleicher Tendenz gibt es einen Vorschlag. */
export const MIN_RIDES = 3;
/** Nur die letzten Fahrten zählen. */
export const LOOKBACK_RIDES = 8;
/** Größter Schritt je Vorschlag. */
export const BIAS_STEP = 4;
export const WARMUP_STEP = 0.15;
export const WARMUP_SCALE_LIMITS = Object.freeze([0.5, 1.5]);

/**
 * @typedef {{id: number, startedAt?: number, algorithm: string | null, events: {at: number, detail: string}[]}} RideFeedback
 * @typedef {{id: string, key: 'personalBias' | 'warmupScale', from: number, to: number, title: string, why: string, rides: number[]}} Suggestion
 */

/** @param {string} detail */
export function parseComfort(detail) {
  const m = /^Komfort: (zu kalt|passt|zu warm): (.*)$/.exec(detail);
  if (!m) return null;
  return {
    label: /** @type {'zu kalt' | 'passt' | 'zu warm'} */ (m[1]),
    warmup: /Aufwärmen ohne Wind/.test(m[2]),
  };
}

/**
 * Vorschläge aus den Rückmeldungen. Fahrten ohne Rückmeldung zählen NICHT als „zufrieden“ – sie werden
 * übergangen. Eine Fahrt zählt mit ihrer Tendenz (mehr „zu warm“ oder mehr „zu kalt“); widersprüchliche
 * Fahrten heben sich auf.
 * Nach einer Änderung zählen nur Fahrten, die danach begonnen haben – sonst würden dieselben alten
 * Rückmeldungen sofort den nächsten, größeren Schritt vorschlagen.
 * @param {RideFeedback[]} rides neueste zuerst
 * @param {{personalBias: number, warmupScale?: number, history?: {at: string, key: string}[]}} current
 * @returns {Suggestion[]}
 */
export function suggest(rides, current) {
  const lastChange = (/** @type {string[]} */ keys) =>
    Math.max(
      -Infinity,
      ...(current.history ?? []).filter(h => keys.includes(h.key)).map(h => Date.parse(h.at)),
    );
  // Profil und Regler wirken beide auf den Wind; das Aufwärmen hat seinen eigenen Faktor.
  const sinceBias = lastChange(['personalBias', 'profile']),
    sinceWarmup = lastChange(['warmupScale', 'profile']);
  const out = [
    ...suggestFrom(rides, current, sinceBias).filter(s => s.key === 'personalBias'),
    ...suggestFrom(rides, current, sinceWarmup).filter(s => s.key === 'warmupScale'),
  ];
  return out;
}

/**
 * @param {RideFeedback[]} rides
 * @param {{personalBias: number, warmupScale?: number}} current
 * @param {number} since nur Fahrten, die danach begonnen haben
 * @returns {Suggestion[]}
 */
function suggestFrom(rides, current, since) {
  const smartRides = rides
    .filter(r => r.algorithm === 'smart' && (r.startedAt ?? Infinity) > since)
    .slice(0, LOOKBACK_RIDES);
  /** @type {{id: number, lean: number, warmLean: number}[]} */
  const leans = [];
  for (const r of smartRides) {
    let lean = 0,
      warmLean = 0,
      n = 0;
    for (const e of r.events) {
      const c = parseComfort(e.detail);
      if (!c) continue;
      n++;
      const v = c.label === 'zu warm' ? 1 : c.label === 'zu kalt' ? -1 : 0;
      if (c.warmup) warmLean += v;
      else lean += v;
    }
    if (n) leans.push({id: r.id, lean: Math.sign(lean), warmLean: Math.sign(warmLean)});
  }
  /** @type {Suggestion[]} */
  const out = [];
  const de = (/** @type {number} */ v) => String(v).replace('.', ',');
  for (const dir of [1, -1]) {
    const same = leans.filter(l => l.lean === dir),
      against = leans.filter(l => l.lean === -dir);
    if (same.length >= MIN_RIDES && same.length >= 2 * against.length + MIN_RIDES - 1) {
      const to = Math.max(
        -PERSONAL_BIAS_LIMIT,
        Math.min(PERSONAL_BIAS_LIMIT, current.personalBias + dir * BIAS_STEP),
      );
      if (to !== current.personalBias)
        out.push({
          id: `bias${to > current.personalBias ? '+' : '-'}${to}`,
          key: 'personalBias',
          from: current.personalBias,
          to,
          title: dir > 0 ? 'Etwas mehr Wind' : 'Etwas weniger Wind',
          why: `In ${same.length} von ${leans.length} Fahrten mit Rückmeldung war es dir ${dir > 0 ? 'zu warm' : 'zu kalt'}${against.length ? ` (${against.length}× das Gegenteil)` : ''}. Persönlicher Regler ${current.personalBias > 0 ? '+' : ''}${current.personalBias} → ${to > 0 ? '+' : ''}${to}.`,
          rides: same.map(l => l.id),
        });
    }
    const wsame = leans.filter(l => l.warmLean === dir),
      wagainst = leans.filter(l => l.warmLean === -dir);
    const scale = current.warmupScale ?? 1;
    if (wsame.length >= MIN_RIDES && wagainst.length === 0) {
      const [lo, hi] = WARMUP_SCALE_LIMITS;
      // zu warm beim Aufwärmen → kürzer aufwärmen (kleinerer Faktor)
      const to = Math.round(Math.max(lo, Math.min(hi, scale - dir * WARMUP_STEP)) * 100) / 100;
      if (to !== scale)
        out.push({
          id: `warmup${to}`,
          key: 'warmupScale',
          from: scale,
          to,
          title: dir > 0 ? 'Kürzer ohne Wind aufwärmen' : 'Länger ohne Wind aufwärmen',
          why: `In ${wsame.length} Fahrten war es dir beim Aufwärmen ${dir > 0 ? 'zu warm' : 'zu kalt'}. Aufwärmdauer ×${de(scale)} → ×${de(to)}.`,
          rides: wsame.map(l => l.id),
        });
    }
  }
  return out;
}
