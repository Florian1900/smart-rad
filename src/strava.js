// @ts-check
// 4.4: Fahrten per Knopf zu Strava hochladen (TCX, gzip). OAuth 2 mit Autorisierungscode, ganz auf dem Server.
// Client-ID, Client-Secret und Tokens stehen in der Trainingsdatenbank (Tabelle integrations) und verlassen den
// Server nie: keine Antwort, kein Log und kein Einstellungs-Export enthält Secret oder Token.
//
// Rücksprung von Strava: Das Sitzungs-Cookie ist SameSite=Strict und fehlt deshalb beim Sprung von strava.com
// zurück. Gebunden ist die Anmeldung stattdessen an den einmaligen, zufälligen `state` (10 min gültig), den nur eine
// angemeldete Sitzung über POST /api/strava/connect bekommt.
import {gzipSync} from 'node:zlib';
import {randomBytes} from 'node:crypto';
import {workoutTcx} from './export.js';

export const STRAVA = Object.freeze({
  base: 'https://www.strava.com',
  scope: 'activity:write',
  /** Ausweichweg ohne Rücksprung: Strava erlaubt localhost immer; die Adresse wird aus der Leiste kopiert. */
  pasteRedirect: 'http://localhost/smart-rad-strava',
  stateMs: 10 * 60_000,
  maxStates: 20,
  /** Strava gibt einen neuen Zugang erst, wenn der alte in weniger als 1 h abläuft. */
  refreshBeforeS: 3600,
  pollMs: 2000,
  pollMaxMs: 60_000,
  timeoutMs: 30_000,
  nameMax: 120,
  // Anfragen an SMART RAD sind auf 4 KB begrenzt (jsonBody); 1000 Zeichen passen auch mit Umlauten sicher.
  descriptionMax: 1000,
  /** „Verarbeitet noch“ länger als das: Zurücksetzen anbieten. */
  staleMs: 10 * 60_000,
});

/** Strava-Sportarten für eine Fahrt auf dem Rollentrainer. */
export const SPORT_TYPES = /** @type {const} */ (['Ride', 'VirtualRide']);

/** Fehler mit Art: config | state | denied | scope | auth | rate | network | strava | invalid | busy */
export class StravaError extends Error {
  /**
   * @param {string} message
   * @param {string} code
   * @param {number} [status] passender HTTP-Status für die eigene API
   */
  constructor(message, code, status = 502) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

/**
 * JSON von Strava lesen. IDs bleiben Text: Strava kündigt 64-Bit-IDs an, die als JavaScript-Zahl Stellen verlieren.
 * @param {string} text
 */
export function parseStrava(text) {
  return JSON.parse(text, (key, value, context) =>
    (key === 'id' || key === 'activity_id') && typeof value === 'number'
      ? /** @type {any} */ (context?.source ?? String(value))
      : value,
  );
}

/**
 * Fehlertext von Strava für die Anzeige: ohne HTML, kurz.
 * @param {unknown} text
 */
export function cleanStravaError(text) {
  return String(text ?? '')
    .replace(/<[^>]*>/g, '')
    .replace(/&(amp|lt|gt|quot|#39|apos);/g, (_, e) => ({amp: '&', lt: '<', gt: '>', quot: '"'})[e] ?? "'")
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300);
}

/**
 * „… duplicate of activity 123“ oder „… duplicate of <a href='/activities/123'>…</a>“ → '123', sonst null.
 * @param {unknown} error
 */
export function duplicateOf(error) {
  const s = String(error ?? '');
  if (!/duplicate of/i.test(s)) return null;
  return s.match(/\/activities\/(\d+)/)?.[1] ?? s.match(/duplicate of (?:activity )?(\d+)/i)?.[1] ?? null;
}

/** @param {string | null | undefined} id */
export const activityUrl = id => (id ? `${STRAVA.base}/activities/${id}` : null);

/** @param {unknown} v */
export const validClientId = v =>
  (typeof v === 'string' || typeof v === 'number') && /^\d{1,12}$/.test(String(v));
/** @param {unknown} v */
export const validSecret = v => typeof v === 'string' && /^[A-Za-z0-9]{20,128}$/.test(v);

/**
 * Adresse der geöffneten Seite (Origin-Header) → Rücksprung-Adresse. Nur http(s), nur Host und Port.
 * @param {unknown} origin
 */
export function callbackFor(origin) {
  if (typeof origin !== 'string' || !/^https?:\/\/[^/?#@\s]+$/.test(origin)) return null;
  return `${origin}/api/strava/callback`;
}

/**
 * @typedef {{clientId?: string, clientSecret?: string, accessToken?: string, refreshToken?: string,
 *   expiresAt?: number, scope?: string, athlete?: {id: string | null, name: string} | null,
 *   connectedAt?: number}} StravaConfig
 * @typedef {{workout_id: number, status: 'processing' | 'done' | 'failed', upload_id: string | null,
 *   activity_id: string | null, error: string | null, at: number}} UploadRow
 */

export class Strava {
  /**
   * @param {{db: import('node:sqlite').DatabaseSync, workouts?: any, clock?: () => number,
   *   fetch?: typeof globalThis.fetch, sleep?: (ms: number) => Promise<void>, base?: string}} options
   */
  constructor({db, workouts = null, clock = Date.now, fetch = globalThis.fetch, sleep, base = STRAVA.base}) {
    this.db = db;
    this.workouts = workouts;
    this.clock = clock;
    this.fetch = fetch;
    this.sleep = sleep ?? (ms => new Promise(r => setTimeout(r, ms)));
    this.base = base.replace(/\/$/, '');
    /** @type {Map<string, {at: number, redirectUri: string}>} */
    this.states = new Map();
    /** @type {Promise<string> | null} */
    this.refreshing = null;
    /** @type {Map<number, Promise<any>>} */
    this.inflight = new Map();
    /** @type {{ok: boolean, text: string, at: number} | null} */
    this.lastConnect = null;
    /** Zählt Trennen/Entfernen/andere App: eine Antwort von Strava, die danach ankommt, wird nicht mehr gespeichert. */
    this.generation = 0;
  }

  // ---------- Speicher ----------
  /** @returns {StravaConfig} */
  load() {
    const row = /** @type {{data: string} | undefined} */ (
      this.db.prepare("SELECT data FROM integrations WHERE service='strava'").get()
    );
    try {
      return row ? JSON.parse(row.data) : {};
    } catch {
      return {};
    }
  }
  /** @param {StravaConfig} cfg */
  save(cfg) {
    this.db
      .prepare(
        "INSERT INTO integrations(service, data, updated_at) VALUES('strava', ?, ?) " +
          'ON CONFLICT(service) DO UPDATE SET data=excluded.data, updated_at=excluded.updated_at',
      )
      .run(JSON.stringify(cfg), this.clock());
  }
  /** @param {StravaConfig} cfg */
  static connected(cfg) {
    return Boolean(cfg.refreshToken && cfg.accessToken);
  }
  /** @param {StravaConfig} cfg */
  static withoutTokens(cfg) {
    const {
      accessToken: _a,
      refreshToken: _r,
      expiresAt: _e,
      scope: _s,
      athlete: _t,
      connectedAt: _c,
      ...rest
    } = cfg;
    return rest;
  }

  /** Für die Oberfläche – ohne Secret und Tokens. */
  info() {
    const cfg = this.load();
    const connected = Strava.connected(cfg);
    return {
      configured: Boolean(cfg.clientId && cfg.clientSecret),
      clientId: cfg.clientId ?? null,
      hasSecret: Boolean(cfg.clientSecret),
      connected,
      athlete: connected ? (cfg.athlete?.name ?? null) : null,
      canUpload: connected && String(cfg.scope ?? '').includes(STRAVA.scope),
      connectedAt: connected ? (cfg.connectedAt ?? null) : null,
      // Ergebnis des letzten Verbindens nur kurz zeigen (Rücksprung → Einstellungen), nicht bei jedem Öffnen
      lastConnect:
        this.lastConnect && this.clock() - this.lastConnect.at < STRAVA.stateMs ? this.lastConnect : null,
    };
  }

  /**
   * Client-ID und Secret der eigenen Strava-API-App. Das Secret ist nur schreibbar; ohne neues Secret bleibt das alte.
   * Eine andere Client-ID geht nur ohne Verbindung (die Tokens gehören zur App und werden beim Trennen widerrufen).
   * @param {{clientId?: unknown, clientSecret?: unknown}} input
   */
  setApp({clientId, clientSecret} = {}) {
    if (!validClientId(clientId))
      return {ok: false, code: 400, error: 'Client-ID: nur Ziffern (aus strava.com/settings/api)'};
    const secretGiven = clientSecret !== undefined && clientSecret !== null && clientSecret !== '';
    if (secretGiven && !validSecret(clientSecret))
      return {ok: false, code: 400, error: 'Client-Secret: 20–128 Buchstaben und Ziffern'};
    const cfg = this.load();
    const id = String(clientId);
    const sameApp = cfg.clientId === id;
    if (!sameApp && Strava.connected(cfg))
      return {ok: false, code: 409, error: 'Andere Client-ID: erst „Trennen“, dann die neue App eintragen'};
    const secret = secretGiven
      ? /** @type {string} */ (clientSecret)
      : sameApp
        ? cfg.clientSecret
        : undefined;
    if (!secret) return {ok: false, code: 400, error: 'Client-Secret fehlt'};
    if (!sameApp) this.generation++;
    this.save({...(sameApp ? cfg : Strava.withoutTokens(cfg)), clientId: id, clientSecret: secret});
    return {ok: true, ...this.info()};
  }

  // ---------- Verbinden ----------
  /**
   * Adresse für „Mit Strava verbinden“.
   * @param {{origin?: unknown, paste?: boolean}} options origin = Origin-Header der angemeldeten Seite
   */
  authorize({origin, paste = false} = {}) {
    const cfg = this.load();
    if (!cfg.clientId || !cfg.clientSecret)
      return {ok: false, code: 409, error: 'Erst Client-ID und Client-Secret eintragen'};
    const redirectUri = paste ? STRAVA.pasteRedirect : callbackFor(origin);
    if (!redirectUri) return {ok: false, code: 400, error: 'Adresse der Seite unbekannt'};
    const now = this.clock();
    for (const [k, v] of this.states) if (now - v.at > STRAVA.stateMs) this.states.delete(k);
    while (this.states.size >= STRAVA.maxStates)
      this.states.delete(/** @type {string} */ (this.states.keys().next().value));
    const state = randomBytes(24).toString('base64url');
    this.states.set(state, {at: now, redirectUri});
    const q = new URLSearchParams({
      client_id: cfg.clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      approval_prompt: 'auto',
      scope: STRAVA.scope,
      state,
    });
    return {ok: true, url: `${this.base}/oauth/authorize?${q}`, redirectUri};
  }

  /**
   * Rücksprung von Strava (oder eingefügte Adresse): state prüfen (einmalig), Code gegen Tokens tauschen.
   * @param {{state?: unknown, code?: unknown, scope?: unknown, error?: unknown}} query
   * @returns {Promise<{ok: boolean, code?: number, error?: string, athlete?: string | null}>}
   */
  async exchange({state, code, scope, error}) {
    const done = (/** @type {boolean} */ ok, /** @type {string} */ text, status = 200) => {
      this.lastConnect = {ok, text, at: this.clock()};
      return ok ? {ok, athlete: this.info().athlete} : {ok, code: status, error: text};
    };
    const entry = typeof state === 'string' ? this.states.get(state) : undefined;
    // Unbekannter state: nichts merken – der Rücksprung ist öffentlich, Fremde sollen die Anzeige nicht ändern
    if (!entry)
      return {ok: false, code: 400, error: 'Verbindung abgelaufen oder schon benutzt – bitte neu verbinden'};
    this.states.delete(/** @type {string} */ (state));
    if (this.clock() - entry.at > STRAVA.stateMs)
      return done(false, 'Verbindung abgelaufen oder schon benutzt – bitte neu verbinden', 400);
    if (error)
      return done(
        false,
        error === 'access_denied' ? 'Bei Strava abgelehnt' : 'Strava meldet einen Fehler',
        400,
      );
    if (typeof code !== 'string' || !/^[A-Za-z0-9]{8,200}$/.test(code))
      return done(false, 'Antwort von Strava ohne gültigen Code', 400);
    if (typeof scope === 'string' && !scope.split(/[ ,]+/).includes(STRAVA.scope))
      return done(
        false,
        'Freigabe „Aktivitäten hochladen“ fehlt – beim Verbinden bitte angehakt lassen',
        400,
      );
    const cfg = this.load();
    if (!cfg.clientId || !cfg.clientSecret)
      return done(false, 'Erst Client-ID und Client-Secret eintragen', 409);
    const gen = this.generation;
    let body;
    try {
      body = await this.tokenRequest(cfg, {grant_type: 'authorization_code', code});
    } catch (e) {
      const err = /** @type {StravaError} */ (e);
      return done(
        false,
        err.code === 'auth' ? 'Strava lehnt Client-ID/Secret oder Code ab' : err.message,
        502,
      );
    }
    if (this.generation !== gen) {
      // Inzwischen getrennt oder andere App: den eben ausgegebenen Zugang gleich wieder zurückgeben
      void this.revoke(cfg, body.refresh_token);
      return done(false, 'Inzwischen getrennt oder App-Daten geändert – bitte neu verbinden', 409);
    }
    const granted = typeof body.scope === 'string' ? body.scope : typeof scope === 'string' ? scope : '';
    if (granted && !granted.split(/[ ,]+/).includes(STRAVA.scope))
      return done(
        false,
        'Freigabe „Aktivitäten hochladen“ fehlt – beim Verbinden bitte angehakt lassen',
        400,
      );
    const a = body.athlete ?? null;
    const name = a
      ? [a.firstname, a.lastname ? `${String(a.lastname).slice(0, 1)}.` : ''].filter(Boolean).join(' ')
      : '';
    this.save({
      ...this.load(),
      accessToken: body.access_token,
      refreshToken: body.refresh_token,
      expiresAt: body.expires_at,
      scope: granted || STRAVA.scope,
      athlete: a ? {id: a.id == null ? null : String(a.id), name: name || 'Strava'} : null,
      connectedAt: this.clock(),
    });
    return done(true, 'Mit Strava verbunden');
  }

  /**
   * Eingefügte Adresse aus der Browserleiste (Ausweichweg ohne Rücksprung).
   * @param {unknown} text
   */
  async exchangeUrl(text) {
    let url;
    try {
      url = new URL(String(text ?? '').trim());
    } catch {
      return {ok: false, code: 400, error: 'Bitte die ganze Adresse aus der Browserleiste einfügen'};
    }
    const q = url.searchParams;
    return this.exchange({
      state: q.get('state') ?? undefined,
      code: q.get('code') ?? undefined,
      scope: q.get('scope') ?? undefined,
      error: q.get('error') ?? undefined,
    });
  }

  /**
   * POST /oauth/token. Fehler: StravaError auth | rate | network | strava.
   * @param {StravaConfig} cfg
   * @param {Record<string, string>} params
   */
  async tokenRequest(cfg, params) {
    const res = await this.call(`${this.base}/oauth/token`, {
      method: 'POST',
      headers: {'Content-Type': 'application/x-www-form-urlencoded'},
      body: new URLSearchParams({
        client_id: String(cfg.clientId),
        client_secret: String(cfg.clientSecret),
        ...params,
      }),
    });
    if (res.status === 400 || res.status === 401) throw new StravaError('Strava lehnt den Zugang ab', 'auth');
    const body = await this.body(res);
    if (!body?.access_token || !body?.refresh_token || !Number.isFinite(body?.expires_at))
      throw new StravaError('Unerwartete Antwort von Strava', 'strava');
    return body;
  }

  /**
   * Gültiger Zugang; läuft er in weniger als 1 h ab, wird er erneuert. Den neuen Refresh-Token speichert SMART RAD,
   * BEVOR es ihn benutzt (der alte gilt danach nicht mehr). Nur eine Erneuerung zugleich.
   * @returns {Promise<string>}
   */
  async token() {
    const cfg = this.load();
    if (!Strava.connected(cfg)) throw new StravaError('Nicht mit Strava verbunden', 'config', 409);
    if ((cfg.expiresAt ?? 0) - this.clock() / 1000 > STRAVA.refreshBeforeS)
      return /** @type {string} */ (cfg.accessToken);
    this.refreshing ??= (async () => {
      const gen = this.generation;
      try {
        const body = await this.tokenRequest(cfg, {
          grant_type: 'refresh_token',
          refresh_token: String(cfg.refreshToken),
        });
        if (this.generation !== gen) {
          // Während der Erneuerung getrennt: den neuen Zugang nicht speichern, sondern widerrufen
          void this.revoke(cfg, body.refresh_token);
          throw new StravaError('Nicht mit Strava verbunden', 'config', 409);
        }
        this.save({
          ...this.load(),
          accessToken: body.access_token,
          refreshToken: body.refresh_token,
          expiresAt: body.expires_at,
        });
        return /** @type {string} */ (body.access_token);
      } catch (e) {
        if (/** @type {StravaError} */ (e).code === 'auth' && this.generation === gen) {
          this.save(Strava.withoutTokens(this.load()));
          throw new StravaError(
            'Strava-Zugang ungültig – bitte in den Einstellungen neu verbinden',
            'auth',
            409,
          );
        }
        throw e;
      } finally {
        this.refreshing = null;
      }
    })();
    return this.refreshing;
  }

  /** Trennen: Zugang bei Strava widerrufen (POST /oauth/revoke) und Tokens löschen – auch wenn Strava nicht antwortet. */
  async disconnect() {
    // Eine laufende Erneuerung erst abwarten: Strava hat dann schon den neuen Refresh-Token – den widerrufen
    await this.refreshing?.catch(() => {});
    this.generation++;
    const cfg = this.load();
    // Zuerst lokal trennen: ein Upload, der jetzt startet, bekommt keinen Zugang mehr
    this.save(Strava.withoutTokens(cfg));
    this.lastConnect = null;
    const warning = cfg.refreshToken ? await this.revoke(cfg, cfg.refreshToken) : null;
    return {ok: true, warning, ...this.info()};
  }

  /**
   * POST /oauth/revoke (Basic-Auth mit Client-ID und Secret). Wirft nie.
   * @param {StravaConfig} cfg
   * @param {unknown} token Refresh-Token
   * @returns {Promise<string | null>} Warnung oder null
   */
  async revoke(cfg, token) {
    if (!cfg.clientId || !cfg.clientSecret || typeof token !== 'string' || !token) return null;
    try {
      const res = await this.call(`${this.base}/oauth/revoke`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Authorization: `Basic ${Buffer.from(`${cfg.clientId}:${cfg.clientSecret}`).toString('base64')}`,
        },
        body: new URLSearchParams({token, token_type_hint: 'refresh_token'}),
      });
      return res.ok
        ? null
        : `Strava hat den Widerruf nicht bestätigt (${res.status}) – unter strava.com/settings/apps entfernen`;
    } catch {
      return 'Strava nicht erreichbar – Zugang unter strava.com/settings/apps entfernen';
    }
  }

  /** App-Daten ganz entfernen (vorher trennen). */
  async remove() {
    const r = await this.disconnect();
    this.db.prepare("DELETE FROM integrations WHERE service='strava'").run();
    return {ok: true, warning: r.warning, ...this.info()};
  }

  // ---------- Hochladen ----------
  /** @param {number} workoutId */
  uploadRow(workoutId) {
    return /** @type {UploadRow | undefined} */ (
      this.db.prepare("SELECT * FROM uploads WHERE workout_id=? AND service='strava'").get(workoutId)
    );
  }
  /**
   * @param {number} workoutId
   * @param {Partial<UploadRow>} patch
   */
  record(workoutId, patch) {
    // Fahrt inzwischen gelöscht (z. B. während des Hochladens): nichts mehr festhalten
    if (!this.db.prepare('SELECT 1 FROM workouts WHERE id=?').get(workoutId)) return null;
    const row = {
      ...(this.uploadRow(workoutId) ?? {upload_id: null, activity_id: null, error: null}),
      ...patch,
    };
    this.db
      .prepare(
        "INSERT INTO uploads(workout_id, service, status, upload_id, activity_id, error, at) VALUES(?, 'strava', ?, ?, ?, ?, ?) " +
          'ON CONFLICT(workout_id, service) DO UPDATE SET status=excluded.status, upload_id=excluded.upload_id, ' +
          'activity_id=excluded.activity_id, error=excluded.error, at=excluded.at',
      )
      .run(
        workoutId,
        row.status ?? 'failed',
        row.upload_id ?? null,
        row.activity_id ?? null,
        row.error ?? null,
        this.clock(),
      );
    return this.uploadView(workoutId);
  }
  /** @param {number} workoutId */
  uploadView(workoutId) {
    const r = this.uploadRow(workoutId);
    if (!r) return null;
    return {
      status: r.status,
      activityId: r.activity_id,
      url: activityUrl(r.activity_id),
      error: r.error,
      at: r.at,
    };
  }

  /**
   * Eine beendete Fahrt hochladen. Läuft für dieselbe Fahrt schon ein Upload, gilt dessen Ergebnis (Doppelklick).
   * @param {number} workoutId
   * @param {{name?: unknown, description?: unknown, sportType?: unknown}} [input]
   */
  upload(workoutId, input = {}) {
    const running = this.inflight.get(workoutId);
    if (running) return running;
    const p = this.doUpload(workoutId, input).finally(() => this.inflight.delete(workoutId));
    this.inflight.set(workoutId, p);
    return p;
  }

  /**
   * @param {number} workoutId
   * @param {{name?: unknown, description?: unknown, sportType?: unknown}} input
   */
  async doUpload(workoutId, {name, description, sportType = 'Ride'}) {
    const w = this.workouts;
    const workout = w?.get(workoutId);
    if (!workout) return {ok: false, code: 404, error: 'Training nicht gefunden'};
    if (workout.ended_at == null || w.activeId === workoutId)
      return {ok: false, code: 409, error: 'Die Fahrt läuft noch – erst nach dem Beenden hochladen'};
    if (typeof name !== 'string' || !name.trim() || name.length > STRAVA.nameMax)
      return {ok: false, code: 400, error: `Name: 1–${STRAVA.nameMax} Zeichen`};
    if (
      description != null &&
      (typeof description !== 'string' || description.length > STRAVA.descriptionMax)
    )
      return {ok: false, code: 400, error: `Beschreibung: höchstens ${STRAVA.descriptionMax} Zeichen`};
    if (!SPORT_TYPES.includes(/** @type {any} */ (sportType)))
      return {ok: false, code: 400, error: 'Unbekannte Art'};
    const before = this.uploadRow(workoutId);
    if (before?.status === 'done') return {ok: true, already: true, upload: this.uploadView(workoutId)};
    if (before?.status === 'processing' && before.upload_id) return this.check(workoutId);
    const points = w.points(workoutId) ?? [];
    if (points.length < 2) return {ok: false, code: 409, error: 'Zu wenig Messwerte für Strava'};
    let token;
    try {
      token = await this.token();
    } catch (e) {
      return this.fail(workoutId, /** @type {StravaError} */ (e), false);
    }
    const analysis = w.analysis(workoutId, points, workout);
    const maxGapSeconds = workout.sample_interval_ms === 1000 ? 3 : 12;
    const tcx = [...workoutTcx(workout, points, analysis, {maxGapSeconds})].join('');
    const form = new FormData();
    form.set('file', new Blob([gzipSync(tcx)], {type: 'application/gzip'}), `smart-rad-${workoutId}.tcx.gz`);
    form.set('data_type', 'tcx.gz');
    form.set('name', name.trim());
    if (description) form.set('description', String(description));
    form.set('trainer', '1');
    form.set('sport_type', String(sportType));
    form.set('external_id', `smart-rad-${workout.started_at}`);
    let body;
    try {
      const res = await this.call(`${this.base}/api/v3/uploads`, {
        method: 'POST',
        headers: {Authorization: `Bearer ${token}`},
        body: form,
      });
      if (res.status === 400) body = await this.body(res, true);
      else {
        this.apiStatus(res);
        body = await this.body(res);
      }
    } catch (e) {
      return this.fail(workoutId, /** @type {StravaError} */ (e), false);
    }
    const uploadId = body?.id_str ?? (body?.id == null ? null : String(body.id));
    if (!body?.error && !uploadId) {
      // Fehler im Strava-Format {message, errors: [{field, code}]} – kein Upload-Objekt
      const detail = Array.isArray(body?.errors)
        ? body.errors
            .map((/** @type {any} */ x) => [x?.field, x?.code].filter(v => typeof v === 'string').join(' '))
            .filter(Boolean)
        : [];
      const text = cleanStravaError(
        `Strava lehnt den Upload ab${detail.length ? ` (${detail.join(', ')})` : typeof body?.message === 'string' ? `: ${body.message}` : ''}`,
      );
      this.record(workoutId, {status: 'failed', upload_id: null, activity_id: null, error: text});
      return {ok: false, code: 422, error: text, upload: this.uploadView(workoutId)};
    }
    if (body?.error || !uploadId) return this.settle(workoutId, {...body, upload_id: uploadId});
    this.record(workoutId, {status: 'processing', upload_id: uploadId, activity_id: null, error: null});
    return this.poll(workoutId, uploadId);
  }

  /**
   * Status bei Strava abfragen, bis die Aktivität fertig ist (höchstens pollMaxMs).
   * @param {number} workoutId
   * @param {string} uploadId
   */
  async poll(workoutId, uploadId) {
    const t0 = this.clock();
    while (this.clock() - t0 < STRAVA.pollMaxMs) {
      await this.sleep(STRAVA.pollMs);
      const r = await this.check(workoutId, uploadId);
      if (!r.ok || r.upload?.status !== 'processing') return r;
    }
    return {ok: true, upload: this.uploadView(workoutId), pending: true};
  }

  /**
   * Einmal nachfragen (auch „Status prüfen“ in der Oberfläche).
   * @param {number} workoutId
   * @param {string} [uploadId]
   */
  async check(workoutId, uploadId) {
    const id = uploadId ?? this.uploadRow(workoutId)?.upload_id;
    if (!id) return {ok: true, upload: this.uploadView(workoutId)};
    try {
      const token = await this.token();
      const res = await this.call(`${this.base}/api/v3/uploads/${encodeURIComponent(id)}`, {
        headers: {Authorization: `Bearer ${token}`},
      });
      this.apiStatus(res);
      return this.settle(workoutId, {...(await this.body(res)), upload_id: id});
    } catch (e) {
      const err = /** @type {StravaError} */ (e);
      // Strava kennt den Upload nicht (mehr), z. B. anderes Konto: neu hochladen erlauben statt ewig „verarbeitet“
      if (err instanceof StravaError && err.status === 404) {
        const text = 'Upload bei Strava nicht gefunden – bitte nochmal hochladen';
        this.record(workoutId, {status: 'failed', upload_id: null, activity_id: null, error: text});
        return {ok: false, code: 404, error: text, upload: this.uploadView(workoutId)};
      }
      return this.fail(workoutId, err, true);
    }
  }

  /**
   * Upload-Antwort von Strava auswerten. Ein Duplikat gilt als erledigt (mit Link zur vorhandenen Aktivität).
   * @param {number} workoutId
   * @param {any} body
   */
  settle(workoutId, body) {
    if (body?.activity_id) {
      const upload = this.record(workoutId, {
        status: 'done',
        upload_id: body.upload_id,
        activity_id: String(body.activity_id),
        error: null,
      });
      return {ok: true, upload};
    }
    if (body?.error) {
      const dup = duplicateOf(body.error);
      if (dup)
        return {
          ok: true,
          duplicate: true,
          upload: this.record(workoutId, {
            status: 'done',
            upload_id: body.upload_id,
            activity_id: dup,
            error: null,
          }),
        };
      const text = cleanStravaError(body.error) || 'Strava konnte die Datei nicht verarbeiten';
      this.record(workoutId, {
        status: 'failed',
        upload_id: body.upload_id ?? null,
        activity_id: null,
        error: text,
      });
      return {ok: false, code: 422, error: text, upload: this.uploadView(workoutId)};
    }
    if (/deleted/i.test(String(body?.status ?? ''))) {
      const text = 'Die Aktivität wurde auf Strava gelöscht';
      this.record(workoutId, {
        status: 'failed',
        upload_id: body.upload_id ?? null,
        activity_id: null,
        error: text,
      });
      return {ok: false, code: 410, error: text, upload: this.uploadView(workoutId)};
    }
    if (!body?.upload_id) {
      const text = 'Unerwartete Antwort von Strava – bitte nochmal hochladen';
      this.record(workoutId, {status: 'failed', upload_id: null, activity_id: null, error: text});
      return {ok: false, code: 502, error: text, upload: this.uploadView(workoutId)};
    }
    return {ok: true, upload: this.record(workoutId, {status: 'processing', upload_id: body.upload_id})};
  }

  /**
   * Verknüpfung lösen (z. B. Aktivität auf Strava gelöscht) oder hängendes „verarbeitet noch“ zurücksetzen.
   * Die Aktivität auf Strava bleibt; danach lässt sich die Fahrt neu hochladen.
   * @param {number} workoutId
   */
  reset(workoutId) {
    if (this.inflight.has(workoutId)) return {ok: false, code: 409, error: 'Lädt gerade hoch – kurz warten'};
    this.db.prepare("DELETE FROM uploads WHERE workout_id=? AND service='strava'").run(workoutId);
    return {ok: true, upload: null};
  }

  /**
   * @param {number} workoutId
   * @param {StravaError} e
   * @param {boolean} keepProcessing bei „Status prüfen“: Netzfehler ändern den gespeicherten Stand nicht
   */
  fail(workoutId, e, keepProcessing) {
    const text = e instanceof StravaError ? e.message : 'Strava-Upload fehlgeschlagen';
    const status = e instanceof StravaError ? e.status : 502;
    // Nicht (mehr) verbunden ist Sache der Einstellungen, nicht dieser Fahrt: kein „fehlgeschlagen“ an der Fahrt
    const account = e instanceof StravaError && (e.code === 'config' || e.code === 'auth');
    if (!keepProcessing && !account)
      this.record(workoutId, {status: 'failed', upload_id: null, activity_id: null, error: text});
    return {ok: false, code: status, error: text, upload: this.uploadView(workoutId)};
  }

  // ---------- HTTP ----------
  /**
   * fetch mit Zeitlimit; Netzfehler → StravaError network. Folgt keinen Weiterleitungen.
   * @param {string} url
   * @param {RequestInit} init
   */
  async call(url, init) {
    try {
      return await this.fetch(url, {
        ...init,
        redirect: 'manual',
        signal: AbortSignal.timeout(STRAVA.timeoutMs),
      });
    } catch {
      throw new StravaError('Strava nicht erreichbar – Internet da?', 'network');
    }
  }
  /** @param {Response} res */
  apiStatus(res) {
    if (res.status === 401) {
      this.save(Strava.withoutTokens(this.load()));
      throw new StravaError('Strava-Zugang ungültig – bitte in den Einstellungen neu verbinden', 'auth', 409);
    }
    if (res.status === 403)
      throw new StravaError(
        'Strava erlaubt das Hochladen nicht – neu verbinden und „Aktivitäten hochladen“ erlauben',
        'scope',
        403,
      );
    if (res.status === 404) throw new StravaError('Upload bei Strava nicht gefunden', 'strava', 404);
    if (res.status === 429)
      throw new StravaError('Strava-Limit erreicht – in 15 min nochmal versuchen', 'rate', 429);
    if (!res.ok)
      throw new StravaError(`Strava antwortet mit Fehler ${res.status} – später nochmal`, 'strava');
  }
  /**
   * @param {Response} res
   * @param {boolean} [lenient] auch Nicht-JSON zulassen (400 mit Text)
   */
  async body(res, lenient = false) {
    const text = await res.text();
    try {
      return parseStrava(text);
    } catch {
      if (lenient) return {error: text || `Fehler ${res.status}`};
      throw new StravaError('Unerwartete Antwort von Strava', 'strava');
    }
  }
}
