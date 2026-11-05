// @ts-check
// Gemeinsame Bedienaktionen aller Ansichten: Aufzeichnung starten, Runde, beenden, Sperren.
import {duration} from './core.js';
import {$$, api, feedback, confirmDialog} from './ui.js';

/**
 * @param {any} app
 * @param {{frame: (reason: string) => void}} deps
 */
export function createActions(app, {frame}) {
  const {state} = app;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let feedbackTimer = null;
  let busy = false;
  let lastLapAt = 0;

  function sessionFeedback(msg, tone) {
    for (const n of $$('[data-feedback="session"]')) feedback(n, msg, tone);
    clearTimeout(feedbackTimer);
    if (tone === 'ok')
      feedbackTimer = setTimeout(() => {
        for (const n of $$('[data-feedback="session"]')) feedback(n, '');
      }, 6000);
  }
  async function startWorkout(form) {
    if (busy) return;
    busy = true;
    const title = (form.elements.title?.value ?? '').trim() || 'Indoor Cycling';
    sessionFeedback('Starte Aufzeichnung …');
    try {
      const r = await api.post('/api/workouts/start', {title});
      state.notice = null;
      state.active = r.workout;
      state.analysis = null;
      sessionFeedback(`Aufzeichnung läuft: ${r.workout.title}`, 'ok');
      app.logEvent(`Aufzeichnung gestartet: ${r.workout.title}`, 'ok');
      await app.refreshWorkouts();
      app.refreshAnalysis(true);
    } catch (e) {
      sessionFeedback(e.message, 'crit');
    } finally {
      busy = false;
      frame('workouts');
    }
  }
  async function lap() {
    if (!state.active || busy || Date.now() - lastLapAt < 1200) return;
    lastLapAt = Date.now();
    busy = true;
    try {
      const r = await api.post('/api/workouts/lap');
      sessionFeedback(`Runde ${r.lap} gestartet`, 'ok');
      await app.refreshAnalysis(true);
    } catch (e) {
      sessionFeedback(e.message, 'crit');
    } finally {
      busy = false;
    }
  }
  async function stopWorkout() {
    const a = state.active;
    if (!a || busy) return;
    const ok = await confirmDialog({
      title: 'Training beenden?',
      tone: 'warn',
      confirmLabel: 'Beenden und speichern',
      cancelLabel: 'Weiterfahren',
      body: [
        `„${a.title}“ läuft seit ${duration(app.now() - a.started_at, {hours: true})}. Die Aufzeichnung wird abgeschlossen und gespeichert.`,
        'Die Lüfterautomatik läuft davon unabhängig weiter.',
      ],
    });
    if (!ok) return;
    busy = true;
    state.stopping = true;
    try {
      const r = await api.post('/api/workouts/stop');
      state.active = null;
      state.analysis = null;
      sessionFeedback('Training gespeichert', 'ok');
      app.logEvent(`Aufzeichnung beendet: ${a.title}`, 'ok');
      await app.refreshWorkouts();
      app.refreshOverview(true);
      app.navigate(`#/training/${r.workout?.id ?? a.id}`);
    } catch (e) {
      sessionFeedback(e.message, 'crit');
    } finally {
      busy = false;
      state.stopping = false;
    }
  }
  async function lock() {
    try {
      await api.post('/api/logout');
    } catch {
      // Auch ohne Server-Antwort zur Anmeldung wechseln.
    }
    location.assign('/login');
  }
  return {startWorkout, lap, stopWorkout, lock};
}
