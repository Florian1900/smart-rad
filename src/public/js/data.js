// @ts-check
// Daten vom Server nachladen: Trainings, Analyse, Übersicht, Protokoll, Profil.
// Pro Art läuft höchstens eine Anfrage gleichzeitig; schedule() fragt nur ab, was gerade sichtbar ist.
import {api} from './ui.js';

/** @param {any} app */
export function createData(app) {
  const {state} = app;
  const lastRun = new Map(),
    inFlight = new Set();
  let analysisReq = 0;

  async function once(key, fn) {
    if (inFlight.has(key)) return;
    inFlight.add(key);
    lastRun.set(key, Date.now());
    try {
      await fn();
    } catch (e) {
      if (e?.status !== 401) console.warn(key, e?.message);
    } finally {
      inFlight.delete(key);
    }
  }
  function refreshWorkouts() {
    return once('workouts', async () => {
      const data = await api.get('/api/workouts?limit=5');
      const before = state.active;
      state.active = data.active ?? null;
      state.latest = data.items ?? [];
      const err = data.recording?.error ?? null;
      if (err !== state.recording.error && err) app.logEvent(err, 'crit');
      state.recording = {error: err, sampleIntervalMs: data.recording?.sampleIntervalMs ?? 1000};
      const resumed = data.recording?.resumed;
      if (resumed && state.active?.id === resumed.workoutId && state.resumedNoted !== resumed.workoutId) {
        state.resumedNoted = resumed.workoutId;
        app.logEvent(
          `Aufzeichnung nach Server-Neustart fortgesetzt (Lücke ${resumed.gapSeconds} s). Lüfterautomatik ist aus – bei Bedarf neu freigeben.`,
          'warn',
        );
      }
      if (before && !state.active) {
        const ended = state.latest.find(w => w.id === before.id);
        if (!state.stopping && ended) {
          state.notice = {
            text: `Aufzeichnung beendet: ${ended.stop_reason ?? 'unbekannt'}`,
            tone: 'warn',
            until: Date.now() + 120000,
          };
          app.logEvent(state.notice.text, 'warn');
        }
        state.analysis = null;
        refreshOverview(true);
      }
      if (state.active && state.active.id !== before?.id) {
        state.analysis = null;
        refreshAnalysis(true);
      }
      app.emit('workouts');
    });
  }
  function refreshAnalysis(force = false) {
    if (!state.active) return;
    if (force) inFlight.delete('analysis');
    return once('analysis', async () => {
      const id = state.active.id,
        req = ++analysisReq;
      const data = await api.get(`/api/workouts/${id}/analysis`);
      if (req !== analysisReq || state.active?.id !== id) return; // a newer request or another ride won
      state.analysis = data.analysis;
      state.active = {...state.active, ...data.workout};
      app.emit('analysis');
    });
  }
  function refreshOverview(force = false) {
    if (force) inFlight.delete('overview');
    return once('overview', async () => {
      const data = await api.get('/api/training/overview?days=365');
      state.overview = {items: data.items ?? [], at: Date.now()};
      app.emit('overview');
    });
  }
  function refreshActivity() {
    return once('activity', async () => {
      state.activity = (await api.get('/api/activity')).items ?? [];
      app.emit('activity');
    });
  }
  function refreshAthlete() {
    return once('athlete', async () => {
      state.athlete = await api.get('/api/athlete');
      app.emit('athlete');
    });
  }
  const due = (key, ms) => Date.now() - (lastRun.get(key) ?? 0) >= ms;
  function schedule() {
    const live = state.route.mode !== 'standard' || ['ride', 'overview'].includes(state.route.view);
    if (due('workouts', state.active || live ? 5000 : 20000)) refreshWorkouts();
    if (state.active && due('analysis', live ? 5000 : 15000)) refreshAnalysis();
    if ((app.isVisible('overview') || app.isVisible('training')) && due('overview', 60000)) refreshOverview();
    if ((app.isVisible('cooling') || app.isVisible('system')) && due('activity', 10000)) refreshActivity();
  }
  return {refreshWorkouts, refreshAnalysis, refreshOverview, refreshActivity, refreshAthlete, schedule};
}
