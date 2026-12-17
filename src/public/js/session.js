// @ts-check
// 4.0: Daten vom Server und Bedienaktionen. Start: ein Abruf /api/app; danach nur, was gebraucht wird
// (laufende Einheit alle 5 s, Analyse beim Fahren, Übersicht im Verlauf, Protokoll in den Einstellungen).
// Aktionen: Training starten (mit Automatik), Runde, beenden, Lüfter-Aktionen, Sperren.
import {api, confirmDialog} from './ui.js';
import {duration} from './core.js';

/**
 * @param {ReturnType<typeof import('./store.js').createStore>} store
 * @param {{go: (hash: string) => void, toast: (text: string, tone?: string) => void}} deps
 */
export function createSession(store, {go, toast}) {
  const st = /** @type {any} */ (store.state);
  const lastRun = new Map(),
    inFlight = new Set();
  let analysisReq = 0;
  let busy = false;
  let lastLapAt = 0;

  /** @param {string} text @param {string} [tone] */
  function log(text, tone = '') {
    st.events.unshift({at: Date.now(), text, tone});
    st.events.length = Math.min(st.events.length, 80);
    store.emit('events');
  }
  /** @param {string} key @param {() => Promise<void>} fn */
  async function once(key, fn) {
    if (inFlight.has(key)) return;
    inFlight.add(key);
    lastRun.set(key, Date.now());
    try {
      await fn();
    } catch (e) {
      if (/** @type {any} */ (e)?.status !== 401) console.warn(key, /** @type {any} */ (e)?.message);
    } finally {
      inFlight.delete(key);
    }
  }

  /** @param {any} w Antwort von /api/workouts bzw. /api/app.workouts */
  function takeWorkouts(w) {
    const before = st.active;
    st.active = w.active ?? null;
    st.latest = w.items ?? [];
    const err = w.recording?.error ?? null;
    if (err && err !== st.recording.error) log(err, 'crit');
    st.recording = {error: err};
    const resumed = w.recording?.resumed;
    if (resumed && st.active?.id === resumed.workoutId && st.resumedNoted !== resumed.workoutId) {
      st.resumedNoted = resumed.workoutId;
      toast(`Aufzeichnung nach Neustart fortgesetzt (Lücke ${resumed.gapSeconds} s)`, 'warn');
    }
    if (before && !st.active) {
      const ended = st.latest.find((/** @type {any} */ x) => x.id === before.id);
      if (!st.stopping && ended) toast(`Aufzeichnung beendet: ${ended.stop_reason ?? 'unbekannt'}`, 'warn');
      st.analysis = null;
      refreshOverview(true);
    }
    if (st.active && st.active.id !== before?.id) {
      st.analysis = null;
      refreshAnalysis(true);
    }
    store.emit('workouts');
  }

  async function boot() {
    await once('app', async () => {
      const d = await api.get('/api/app');
      st.version = d.version;
      st.athlete = d.athlete;
      st.smartInfo = d.smart;
      lastRun.set('workouts', Date.now());
      takeWorkouts(d.workouts);
      store.emit('athlete', 'smart');
    });
  }
  const refreshWorkouts = () =>
    once('workouts', async () => takeWorkouts(await api.get('/api/workouts?limit=5')));
  /** @param {boolean} [force] */
  function refreshAnalysis(force = false) {
    if (!st.active) return;
    if (force) inFlight.delete('analysis');
    return once('analysis', async () => {
      const id = st.active.id,
        req = ++analysisReq;
      const d = await api.get(`/api/workouts/${id}/analysis`);
      if (req !== analysisReq || st.active?.id !== id) return;
      st.analysis = d.analysis;
      st.active = {...st.active, ...d.workout};
      store.emit('analysis');
    });
  }
  /** @param {boolean} [force] */
  function refreshOverview(force = false) {
    if (force) inFlight.delete('overview');
    return once('overview', async () => {
      const d = await api.get('/api/training/overview?days=365');
      st.overview = {items: d.items ?? [], at: Date.now()};
      store.emit('overview');
    });
  }
  const refreshActivity = () =>
    once('activity', async () => {
      st.activity = (await api.get('/api/activity')).items ?? [];
      store.emit('activity');
    });
  const refreshAthlete = () =>
    once('athlete', async () => {
      st.athlete = await api.get('/api/athlete');
      store.emit('athlete');
    });
  const refreshSmart = () =>
    once('smart', async () => {
      st.smartInfo = await api.get('/api/smart');
      store.emit('smart');
    });

  const due = (/** @type {string} */ key, /** @type {number} */ ms) =>
    Date.now() - (lastRun.get(key) ?? 0) >= ms;
  /** Jede Sekunde: nur nachladen, was die sichtbare Seite braucht. */
  function schedule() {
    const area = st.route?.area;
    const riding = area === 'ride' || area === 'full';
    if (due('workouts', st.active || riding ? 5000 : 20000)) refreshWorkouts();
    if (st.active && due('analysis', riding ? 5000 : 15000)) refreshAnalysis();
    if (area === 'history' && due('overview', 60000)) refreshOverview();
    if (area === 'settings' && due('activity', 10000)) refreshActivity();
  }

  // ---------- Aktionen ----------
  /** @param {string} [title] */
  async function start(title = 'Indoor Cycling') {
    if (busy) return;
    busy = true;
    store.emit('busy');
    try {
      const r = await api.post('/api/workouts/start', {title: title.trim() || 'Indoor Cycling'});
      st.active = r.workout;
      st.analysis = null;
      toast(`Aufzeichnung läuft: ${r.workout.title}`, 'ok');
      await refreshWorkouts();
      refreshAnalysis(true);
    } catch (e) {
      toast(/** @type {Error} */ (e).message, 'crit');
    } finally {
      busy = false;
      store.emit('busy', 'workouts');
    }
  }
  async function lap() {
    if (!st.active || busy || Date.now() - lastLapAt < 1200) return;
    lastLapAt = Date.now();
    try {
      const r = await api.post('/api/workouts/lap');
      toast(`Runde ${r.lap}`, 'ok');
      await refreshAnalysis(true);
    } catch (e) {
      toast(/** @type {Error} */ (e).message, 'crit');
    }
  }
  async function stop() {
    const a = st.active;
    if (!a || busy) return;
    const ok = await confirmDialog({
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
      const r = await api.post('/api/workouts/stop');
      st.active = null;
      st.analysis = null;
      toast('Training gespeichert', 'ok');
      await refreshWorkouts();
      refreshOverview(true);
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
   * Lüfter-Aktion über /api/action. Power und Boost bei unklarem Lüfterzustand nur nach Rückfrage.
   * @param {string} action
   * @param {string} [confirm]
   */
  async function fan(action, confirm = '') {
    if (busy || !action) return false;
    const c = st.snap?.control;
    if (action === 'fan_power_on' || action === 'fan_power_off' || action === 'toggle_power') {
      const ok = await confirmDialog({
        title:
          action === 'fan_power_on'
            ? 'Lüfter einschalten?'
            : action === 'fan_power_off'
              ? 'Lüfter ausschalten?'
              : 'Power-Taste senden?',
        tone: 'warn',
        confirmLabel: 'Power-Taste senden',
        body: [
          'Sendet einmal die Power-Taste. Der Lüfter meldet nichts zurück – kurz hinschauen, ob er umgeschaltet hat.',
        ],
      });
      if (!ok) return false;
      if (action !== 'toggle_power') confirm = 'POWER_TOGGLE';
    }
    if (action === 'boost_start' && c?.smart?.fanPower !== 'an') {
      const ok = await confirmDialog({
        title: 'Boost senden?',
        tone: 'warn',
        confirmLabel: 'Boost',
        body: [
          'Der Lüfter ist laut SMART RAD nicht sicher an. Boost sendet die höchste Stufe, aber nie Power.',
        ],
      });
      if (!ok) return false;
      confirm = 'BOOST';
    }
    busy = true;
    store.emit('busy');
    try {
      const r = await api.post('/api/action', {action, confirm});
      if (r?.message) toast(r.message, 'ok');
      log(r?.message ?? action, 'ok');
      return true;
    } catch (e) {
      toast(/** @type {Error} */ (e).message, 'crit');
      return false;
    } finally {
      busy = false;
      store.emit('busy');
    }
  }

  async function lock() {
    try {
      await api.post('/api/logout');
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
    start,
    lap,
    stop,
    fan,
    lock,
    log,
    get busy() {
      return busy;
    },
  };
}
