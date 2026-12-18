// @ts-check
// 4.0: Daten vom Server und Bedienaktionen. Start: ein Abruf /api/app; danach nur, was gebraucht wird
// (laufende Einheit alle 5 s, Analyse beim Fahren, Übersicht im Verlauf, Protokoll in den Einstellungen).
// Aktionen: Training starten (die Automatik kommt über den Selbststart), Runde, beenden, Lüfter-Aktionen, Sperren.
// Schlägt /api/app fehl, wird alle 5 s nachgefasst; bis dahin lädt schedule() nichts anderes (sonst
// doppelte Abrufe beim Start). Eigene Änderungen (Start, Stopp, Runde) erhöhen einen Generationszähler:
// ältere Antworten werden verworfen und gleich neu geladen – sonst setzte eine Abfrage, die vor dem Start
// lief, die Aufzeichnung wieder zurück.
import {api, confirmDialog} from './ui.js';
import {duration, clockTime} from './core.js';
import {fanAsk, serverAction} from './model.js';

/** Nach einem Fehlschlag von /api/app erneut versuchen nach … */
export const BOOT_RETRY_MS = 5000;
/** Woanders beendete Aufzeichnung (Stillstand, anderes Gerät, Server): Hinweis bleibt so lange stehen. */
export const ENDED_NOTICE_MS = 60_000;

/**
 * @param {ReturnType<typeof import('./store.js').createStore>} store
 * @param {{
 *   go: (hash: string) => void,
 *   toast: (text: string, tone?: string, opts?: {ms?: number}) => void,
 *   api?: {get: (path: string) => Promise<any>, post: (path: string, body?: any) => Promise<any>},
 *   confirm?: (opts: any) => Promise<boolean>,
 * }} deps api/confirm: im Test ersetzbar
 */
export function createSession(store, {go, toast, api: http = api, confirm = confirmDialog}) {
  const st = /** @type {any} */ (store.state);
  const lastRun = new Map();
  /** @type {Map<string, {again: boolean, done: Promise<void>}>} */
  const running = new Map();
  let busy = false;
  let lastLapAt = 0;
  let booted = false;
  /** Einheiten schon einmal geladen: erst danach ist eine neue Aufzeichnung „gestartet“ (nicht beim Laden). */
  let seenWorkouts = false;
  /** Eigener Start läuft: er meldet sich selbst (keine zweite Zeile, falls eine Abfrage ihn zuerst sieht). */
  let starting = false;
  /** Zählt eigene Änderungen (Start, Stopp, Runde): Antworten auf ältere Abfragen sind veraltet. */
  let gen = 0;

  /** @param {string} text @param {string} [tone] */
  function log(text, tone = '') {
    st.events.unshift({at: Date.now(), text, tone});
    st.events.length = Math.min(st.events.length, 80);
    store.emit('events');
  }
  /**
   * Eine Abfrage je Schlüssel. Läuft sie schon, wartet der Aufrufer auf sie; mit force wird danach noch
   * einmal geladen (die laufende Antwort kann älter sein als die eigene Änderung). Liefert fn false
   * (Antwort veraltet), wird ebenfalls gleich neu geladen.
   * @param {string} key
   * @param {() => Promise<boolean | void>} fn
   * @param {boolean} [force]
   * @returns {Promise<void>}
   */
  function once(key, fn, force = false) {
    const job = running.get(key);
    if (job) {
      if (force) job.again = true;
      return job.done;
    }
    const next = {again: false, done: Promise.resolve()};
    running.set(key, next);
    next.done = (async () => {
      try {
        // Höchstens viermal hintereinander (gegen eine Schleife, falls sich ständig etwas ändert).
        for (let n = 0; n < 4 && (n === 0 || next.again); n++) {
          next.again = false;
          lastRun.set(key, Date.now());
          try {
            if ((await fn()) === false) next.again = true;
          } catch (e) {
            if (/** @type {any} */ (e)?.status !== 401) console.warn(key, /** @type {any} */ (e)?.message);
          }
        }
      } finally {
        running.delete(key);
      }
    })();
    return next.done;
  }

  /** @param {any} w Antwort von /api/workouts bzw. /api/app.workouts */
  function takeWorkouts(w) {
    const before = st.active;
    st.active = w.active ?? null;
    st.latest = w.items ?? [];
    const err = w.recording?.error ?? null;
    if (err && err !== st.recording.error) log(err, 'crit');
    st.recording = {error: err, sampleIntervalMs: w.recording?.sampleIntervalMs ?? 1000};
    const resumed = w.recording?.resumed;
    if (resumed && st.active?.id === resumed.workoutId && st.resumedNoted !== resumed.workoutId) {
      st.resumedNoted = resumed.workoutId;
      const text = `Aufzeichnung nach Neustart fortgesetzt (Lücke ${resumed.gapSeconds} s)`;
      toast(text, 'warn');
      log(text, 'warn');
    }
    if (before && !st.active) {
      const ended = st.latest.find((/** @type {any} */ x) => x.id === before.id);
      // Woanders beendet (Stillstand, anderes Gerät, Server): länger sichtbar und im Protokoll.
      if (!st.stopping && ended) {
        const text = `Aufzeichnung beendet: ${ended.stop_reason ?? 'unbekannt'}`;
        toast(text, 'warn', {ms: ENDED_NOTICE_MS});
        log(text, 'warn');
      }
      st.analysis = null;
      refreshOverview(true);
    }
    if (st.active && st.active.id !== before?.id) {
      // Woanders gestartet (eigener Start setzt st.active vorher); beim ersten Laden nicht melden.
      if (seenWorkouts && !starting) log(`Aufzeichnung gestartet: ${st.active.title ?? 'Einheit'}`, 'ok');
      st.analysis = null;
      refreshAnalysis(true);
    }
    seenWorkouts = true;
    store.emit('workouts');
  }

  /** Start: Athlet, Version, Lüfter-Info und Einheiten in einem Abruf. Fehlschlag: schedule() fasst nach. */
  function boot() {
    return once('app', async () => {
      const g = gen;
      const d = await http.get('/api/app');
      st.version = d.version;
      st.athlete = d.athlete;
      st.smartInfo = d.smart;
      booted = true;
      store.emit('athlete', 'smart');
      // Start/Stopp während des Ladens: die mitgelieferten Einheiten sind veraltet.
      if (g !== gen) refreshWorkouts(true);
      else {
        lastRun.set('workouts', Date.now());
        takeWorkouts(d.workouts);
      }
    });
  }
  /** @param {boolean} [force] nach eigener Änderung: auch eine laufende Abfrage nachladen */
  const refreshWorkouts = (force = false) =>
    once(
      'workouts',
      async () => {
        const g = gen;
        const w = await http.get('/api/workouts?limit=5');
        if (g !== gen) return false;
        takeWorkouts(w);
      },
      force === true,
    );
  /** @param {boolean} [force] */
  function refreshAnalysis(force = false) {
    if (!st.active) return Promise.resolve();
    return once(
      'analysis',
      async () => {
        if (!st.active) return;
        const id = st.active.id,
          g = gen;
        const d = await http.get(`/api/workouts/${id}/analysis`);
        if (g !== gen) return false;
        if (st.active?.id !== id) return;
        st.analysis = d.analysis;
        st.active = {...st.active, ...d.workout};
        store.emit('analysis');
      },
      force === true,
    );
  }
  /** @param {boolean} [force] */
  function refreshOverview(force = false) {
    return once(
      'overview',
      async () => {
        // Ein Ladefehler wird sichtbar (st.overviewError), statt dass die Liste ewig „Lädt …“ zeigt.
        try {
          const d = await http.get('/api/training/overview?days=365');
          st.overview = {items: d.items ?? [], at: Date.now()};
          st.overviewError = null;
        } catch (e) {
          if (/** @type {any} */ (e)?.status === 401) throw e;
          st.overviewError = /** @type {Error} */ (e)?.message || 'Laden fehlgeschlagen';
        }
        store.emit('overview');
      },
      force === true,
    );
  }
  const refreshActivity = () =>
    once('activity', async () => {
      st.activity = (await http.get('/api/activity')).items ?? [];
      store.emit('activity');
    });
  const refreshAthlete = () =>
    once('athlete', async () => {
      st.athlete = await http.get('/api/athlete');
      store.emit('athlete');
    });
  // 4.2: FTP-Schätzung – im Verlauf, im Profil und vor dem Losfahren.
  const refreshFtp = (force = false) =>
    once(
      'ftp',
      async () => {
        st.ftp = await http.get('/api/athlete/ftp-estimate');
        store.emit('ftp');
      },
      force === true,
    );
  const refreshSmart = () =>
    once('smart', async () => {
      st.smartInfo = await http.get('/api/smart');
      store.emit('smart');
    });

  const due = (/** @type {string} */ key, /** @type {number} */ ms) =>
    Date.now() - (lastRun.get(key) ?? -Infinity) >= ms;
  /** Jede Sekunde: nur nachladen, was die sichtbare Seite braucht. */
  function schedule() {
    if (!booted) {
      if (due('app', BOOT_RETRY_MS)) boot();
      return;
    }
    const area = st.route?.area;
    const riding = area === 'ride' || area === 'full';
    if (due('workouts', st.active || riding ? 5000 : 20000)) refreshWorkouts();
    if (st.active && due('analysis', riding ? 5000 : 15000)) refreshAnalysis();
    // Die Liste braucht die Übersicht im Takt; die Detailseite einer Einheit lädt ihre Daten selbst.
    // Fahren (ohne laufende Aufnahme) zeigt „Diese Woche“ aus derselben Übersicht.
    const wantsOverview = (area === 'history' && !st.route?.param) || (area === 'ride' && !st.active);
    if (wantsOverview && due('overview', st.overviewError ? 10000 : 60000)) refreshOverview();
    if (area === 'settings' && due('activity', 10000)) refreshActivity();
    const wantsFtp =
      (area === 'history' && !st.route?.param) || area === 'settings' || (area === 'ride' && !st.active);
    if (wantsFtp && due('ftp', 120_000)) refreshFtp();
  }

  // ---------- Aktionen ----------
  /** @param {string} [title] */
  async function start(title = 'Indoor Cycling') {
    if (busy) return;
    busy = true;
    starting = true;
    store.emit('busy');
    try {
      const r = await http.post('/api/workouts/start', {title: title.trim() || 'Indoor Cycling'});
      gen++;
      st.active = r.workout;
      st.analysis = null;
      toast(`Aufzeichnung läuft: ${r.workout.title}`, 'ok');
      log(`Aufzeichnung gestartet: ${r.workout.title}`, 'ok');
      await refreshWorkouts(true);
      refreshAnalysis(true);
    } catch (e) {
      toast(/** @type {Error} */ (e).message, 'crit');
    } finally {
      busy = false;
      starting = false;
      store.emit('busy', 'workouts');
    }
  }
  async function lap() {
    if (!st.active || busy || Date.now() - lastLapAt < 1200) return;
    lastLapAt = Date.now();
    try {
      const r = await http.post('/api/workouts/lap');
      gen++;
      toast(`Runde ${r.lap}`, 'ok');
      await refreshAnalysis(true);
    } catch (e) {
      toast(/** @type {Error} */ (e).message, 'crit');
    }
  }
  async function stop() {
    const a = st.active;
    if (!a || busy) return;
    const ok = await confirm({
      title: 'Training beenden?',
      tone: 'warn',
      confirmLabel: 'Beenden und speichern',
      cancelLabel: 'Weiterfahren',
      body: [`„${a.title}“ läuft seit ${duration(Date.now() + st.offset - a.started_at, {hours: true})}.`],
    });
    if (!ok) return;
    busy = true;
    st.stopping = true;
    try {
      const r = await http.post('/api/workouts/stop');
      gen++;
      st.active = null;
      st.analysis = null;
      toast('Training gespeichert', 'ok');
      log(`Aufzeichnung beendet: ${a.title}`, 'ok');
      await refreshWorkouts(true);
      refreshOverview(true);
      refreshFtp(true);
      go(`#/history/${r.workout?.id ?? a.id}`);
    } catch (e) {
      toast(/** @type {Error} */ (e).message, 'crit');
    } finally {
      busy = false;
      st.stopping = false;
      store.emit('busy');
    }
  }

  /**
   * Lüfter-Aktion über /api/action. Rückfragen kommen aus model.fanAsk (für alle Ansichten gleich).
   * @param {string} action auch auto_start_on / auto_start_off (Start mit Angabe, ob der Lüfter läuft)
   */
  async function fan(action) {
    if (busy || !action) return false;
    const ask = fanAsk(action, st.snap?.control);
    if (ask.dialog && !(await confirm(ask.dialog))) return false;
    busy = true;
    store.emit('busy');
    try {
      const r = await http.post('/api/action', {action: serverAction(action), confirm: ask.confirm});
      if (r?.message) toast(r.message, 'ok');
      log(r?.message ?? action, 'ok');
      return true;
    } catch (e) {
      const msg = /** @type {Error} */ (e).message;
      toast(msg, 'crit');
      log(msg, 'crit');
      return false;
    } finally {
      busy = false;
      store.emit('busy');
    }
  }

  /**
   * Selbststart an/aus (Smart Auto startet beim Losfahren, stoppt nach Stillstand).
   * @param {boolean} on
   */
  async function setAutoArm(on) {
    try {
      await http.post('/api/control/smart', {autoArm: on});
      toast(on ? 'Selbststart an' : 'Selbststart aus', 'ok');
      return true;
    } catch (e) {
      toast(/** @type {Error} */ (e).message, 'crit');
      return false;
    }
  }

  /**
   * 4.2: FTP-Vorschlag übernehmen oder „Nicht jetzt“.
   * @param {'accept' | 'dismiss'} what
   * @param {number} watts
   */
  async function ftpDecide(what, watts) {
    try {
      const r = await http.post(`/api/athlete/ftp-estimate/${what}`, {watts});
      if (what === 'accept') {
        if (r?.athlete) st.athlete = r.athlete;
        toast(`FTP auf ${watts} W gesetzt`, 'ok');
        log(`FTP übernommen: ${watts} W`, 'ok');
        store.emit('athlete');
      }
    } catch (e) {
      toast(/** @type {Error} */ (e).message, 'crit');
    }
    await refreshFtp(true);
  }

  /** 4.2: geführter 20-min-FTP-Test – startet die Aufzeichnung, falls noch keine läuft. */
  async function ftpTestStart() {
    if (busy) return false;
    const ok = await confirm({
      title: 'FTP-Test fahren?',
      confirmLabel: 'Test starten',
      cancelLabel: 'Abbrechen',
      body: [
        'Ablauf: 10 min einfahren, 3 × 1 min zügig, 5 min locker, 20 min so hart wie gleichmäßig möglich, dann ausfahren.',
        'Die App setzt die Runden selbst und schlägt danach die neue FTP vor (Ø 20 min × 0,95).',
      ],
    });
    if (!ok) return false;
    busy = true;
    starting = true;
    store.emit('busy');
    try {
      const r = await http.post('/api/ftp-test/start', {});
      gen++;
      if (r.workout) st.active = r.workout;
      toast('FTP-Test läuft – erst einmal 10 min einfahren', 'ok');
      log('FTP-Test gestartet', 'ok');
      await refreshWorkouts(true);
      refreshAnalysis(true);
      return true;
    } catch (e) {
      toast(/** @type {Error} */ (e).message, 'crit');
      // Die Aufzeichnung kann trotzdem begonnen haben
      gen++;
      refreshWorkouts(true);
      return false;
    } finally {
      busy = false;
      starting = false;
      store.emit('busy', 'workouts');
    }
  }
  /** @param {boolean} [done] Ergebnis steht schon: nur die Anzeige schließen (das Ergebnis bleibt) */
  async function ftpTestCancel(done = false) {
    if (done) {
      try {
        await http.post('/api/ftp-test/cancel', {});
      } catch (e) {
        toast(/** @type {Error} */ (e).message, 'crit');
      }
      return;
    }
    const ok = await confirm({
      title: 'FTP-Test abbrechen?',
      tone: 'warn',
      confirmLabel: 'Test abbrechen',
      cancelLabel: 'Weiter testen',
      body: ['Die Aufzeichnung läuft normal weiter; es gibt dann kein Testergebnis.'],
    });
    if (!ok) return;
    try {
      await http.post('/api/ftp-test/cancel', {});
      toast('FTP-Test abgebrochen', 'ok');
      log('FTP-Test abgebrochen');
    } catch (e) {
      toast(/** @type {Error} */ (e).message, 'crit');
    }
  }

  /**
   * 4.3: Hütte vorheizen – jetzt oder „warm um“ (readyAt); läuft es schon, gilt das neue Ziel.
   * @param {{targetC?: number, readyAt?: number}} [opts]
   */
  /** @param {{targetC?: number, readyAt?: number | null}} [opts] readyAt fehlt = Zeit unverändert, null = sofort */
  async function heaterStart({targetC, readyAt} = {}) {
    try {
      const r = await http.post('/api/heater/start', {
        ...(targetC !== undefined ? {targetC} : {}),
        ...(readyAt !== undefined ? {readyAt} : {}),
      });
      const v = r?.heater;
      if (v) mergeHeater(v);
      if (v?.phase === 'planned') toast(`Vorheizen geplant – warm um ${clockTime(v.readyAt)}`, 'ok');
      else if (targetC !== undefined && v && v.phase !== 'off')
        toast(`Ziel ${String(v.target).replace('.', ',')} °C`, 'ok');
      else toast('Vorheizen läuft', 'ok');
      log(v?.phase === 'planned' ? 'Vorheizen geplant' : 'Vorheizen gestartet', 'ok');
      return true;
    } catch (e) {
      toast(/** @type {Error} */ (e).message, 'crit');
      return false;
    }
  }
  async function heaterStop() {
    try {
      const r = await http.post('/api/heater/stop', {});
      if (r?.heater) mergeHeater(r.heater);
      toast('Vorheizen beendet – Heizung aus', 'ok');
      log('Vorheizen beendet');
      return true;
    } catch (e) {
      toast(/** @type {Error} */ (e).message, 'crit');
      return false;
    }
  }
  /** Antwort sofort anzeigen (der Live-Strom bestätigt sie spätestens nach einer Sekunde). @param {any} v */
  function mergeHeater(v) {
    if (!st.snap) return;
    st.snap = {...st.snap, training: {...(st.snap.training ?? {}), heater: v}};
    store.emit('live');
  }

  async function lock() {
    try {
      await http.post('/api/logout');
    } catch {
      // auch ohne Antwort zur Anmeldung
    }
    location.assign('/login');
  }

  return {
    boot,
    schedule,
    refreshWorkouts,
    refreshAnalysis,
    refreshOverview,
    refreshActivity,
    refreshAthlete,
    refreshSmart,
    refreshFtp,
    ftpDecide,
    ftpTestStart,
    ftpTestCancel,
    heaterStart,
    heaterStop,
    start,
    lap,
    stop,
    fan,
    setAutoArm,
    lock,
    log,
    get busy() {
      return busy;
    },
  };
}
