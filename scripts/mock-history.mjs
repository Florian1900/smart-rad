// @ts-check
// DEVELOPMENT ONLY – Beispiel-Historie für den Simulator (MOCK_HISTORY=12 node scripts/dev-mock.mjs).
// Schreibt vergangene Einheiten über die echte WorkoutStore-API (Start, 1-Hz-Messpunkte, Runden, Stopp),
// damit Verlauf, Wochenvolumen, Zonen und Bestwerte im Browser realistisch aussehen. Deterministisch
// (fester Zufallsgenerator), damit Screenshots vergleichbar bleiben.

/** Einfacher, reproduzierbarer Zufallsgenerator (mulberry32). @param {number} seed */
export function random(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Trainingsarten: Dauer in Minuten und Leistung (Anteil FTP) über die Zeit; laps = Rundenbeginn in Minuten.
 * @type {{title: string, minutes: number, laps: number[], target: (min: number) => number}[]}
 */
export const RIDE_TYPES = [
  {
    title: 'Grundlage',
    minutes: 60,
    laps: [10, 50],
    target: m => (m < 10 ? 0.5 + m * 0.015 : m < 50 ? 0.68 : 0.55),
  },
  {
    title: 'Sweet Spot 3×10',
    minutes: 55,
    laps: [12, 22, 27, 37, 42, 52],
    target: m => ((m >= 12 && m < 22) || (m >= 27 && m < 37) || (m >= 42 && m < 52) ? 0.9 : 0.55),
  },
  {
    title: 'VO2max 5×3',
    minutes: 50,
    laps: [12, 15, 18, 21, 24, 27, 30, 33, 36, 39, 42],
    target: m => (m >= 12 && m < 42 ? (Math.floor((m - 12) / 3) % 2 === 0 ? 1.15 : 0.5) : 0.55),
  },
  {
    title: 'Locker',
    minutes: 35,
    laps: [],
    target: () => 0.52,
  },
  {
    title: 'Schwelle 2×20',
    minutes: 70,
    laps: [12, 32, 40, 60],
    target: m => ((m >= 12 && m < 32) || (m >= 40 && m < 60) ? 0.98 : 0.55),
  },
];

/**
 * Momentaufnahme wie vom Server für einen Messpunkt.
 * @param {{power: number, heartRate: number, cadence: number, speed: number, temperature: number,
 *   humidity: number, level: string | null, demand: number}} v
 */
function snapshot(v) {
  const valid = (/** @type {number} */ value) => ({status: 'valid', value});
  return {
    measurements: {
      power: valid(v.power),
      heartRate: valid(v.heartRate),
      cadence: valid(v.cadence),
      speed: valid(v.speed),
      temperature: valid(v.temperature),
      humidity: valid(v.humidity),
    },
    control: {
      mode: 'Automatik',
      algorithm: 'smart',
      recordLevel: v.level,
      sentLevel: v.level,
      demand: v.demand,
    },
  };
}

/**
 * Schreibt `rides` Einheiten in die letzten Wochen vor `now` (etwa jeden zweiten bis dritten Tag, 18 Uhr).
 * Die Uhr des Stores muss `clock.now` lesen (siehe dev-mock.mjs und Test).
 * @param {import('../src/workouts.js').WorkoutStore} store
 * @param {{now: number, rides: number, clock: {now: number}, ftp?: number, hrMax?: number}} o
 * @returns {number[]} IDs der geschriebenen Einheiten
 */
export function seedHistory(store, {now, rides, clock, ftp = 200, hrMax = 188}) {
  const rnd = random(4711);
  const ids = [];
  const day = 86_400_000;
  // Älteste zuerst; die jüngste endet spätestens gestern.
  let at = new Date(now - day).setHours(18, 0, 0, 0) - (rides - 1) * 2.5 * day;
  for (let i = 0; i < rides; i++) {
    const type = RIDE_TYPES[i % RIDE_TYPES.length];
    const start = new Date(at).setHours(17 + Math.floor(rnd() * 3), Math.floor(rnd() * 60), 0, 0);
    clock.now = start;
    const fitness = 0.94 + (i / Math.max(1, rides)) * 0.08; // langsam fitter
    let hr = 95,
      temp = 20 + rnd() * 1.5,
      demand = 10;
    const level = (/** @type {number} */ d) =>
      d < 25 ? null : d < 50 ? 'Stufe I' : d < 75 ? 'Stufe II' : 'Stufe III';
    const values = (/** @type {number} */ s) => {
      const m = s / 60;
      const p = Math.max(0, ftp * type.target(m) * fitness * (1 + (rnd() - 0.5) * 0.12));
      const goal = 95 + (p / ftp) * 75;
      hr += (goal - hr) * 0.03 + (rnd() - 0.5);
      temp += (p / ftp) * 0.0009 - (demand > 50 ? 0.0006 : 0);
      demand += ((p / ftp) * 70 + (temp - 20) * 8 - demand) * 0.02;
      return {
        power: Math.round(p),
        heartRate: Math.round(Math.min(hrMax, hr)),
        cadence: Math.round(86 + (rnd() - 0.5) * 8 + (p / ftp > 1 ? 6 : 0)),
        speed: Math.round((22 + (p / ftp) * 12) * 10) / 10,
        temperature: Math.round(temp * 10) / 10,
        humidity: Math.round(48 + (temp - 20) * 2),
        level: level(demand),
        demand: Math.round(Math.max(0, Math.min(100, demand))),
      };
    };
    const started = store.start(type.title, snapshot(values(0)));
    if (!started.ok || !started.workout) throw new Error(`Start fehlgeschlagen: ${started.error}`);
    ids.push(started.workout.id);
    const total = type.minutes * 60;
    const lapAt = new Set(type.laps.map(m => m * 60));
    // Messpunkte in einer Transaktion je Abschnitt (Start, Runde und Stopp öffnen eigene Transaktionen).
    store.db.exec('BEGIN');
    for (let s = 1; s < total; s++) {
      clock.now = start + s * 1000;
      if (lapAt.has(s)) {
        store.db.exec('COMMIT');
        store.lap(snapshot(values(s)));
        store.db.exec('BEGIN');
        continue;
      }
      store.sample(snapshot(values(s)), {checkInactivity: false});
    }
    store.db.exec('COMMIT');
    clock.now = start + total * 1000;
    store.stop(snapshot(values(total)));
    at += 2.5 * day;
  }
  return ids;
}
