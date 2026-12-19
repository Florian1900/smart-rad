// @ts-check
// Nachgebautes Strava für Tests, Mock und Browser-Smoke-Test (4.4): OAuth (authorize, token, revoke) und Uploads.
// In-Process über `fetch`, oder als HTTP-Server (`listen`). IDs sind absichtlich größer als 2^53 (Strava kündigt
// 64-Bit-IDs an) und kommen wie bei Strava als JSON-Zahl.
import http from 'node:http';
import {gunzipSync} from 'node:zlib';
import {randomBytes} from 'node:crypto';

const BIG = 9_007_199_254_740_993n; // 2^53 + 1

/** JSON wie Strava: id und activity_id als Zahl, auch über 2^53. */
function stravaJson(/** @type {any} */ data) {
  return JSON.stringify(data).replace(/"(id|activity_id)":"(\d+)"/g, '"$1":$2');
}
function reply(/** @type {number} */ status, /** @type {any} */ data, headers = {}) {
  return new Response(data === null ? null : stravaJson(data), {
    status,
    headers: {'Content-Type': 'application/json', ...headers},
  });
}

export class FakeStrava {
  /**
   * @param {{clientId?: string, clientSecret?: string, clock?: () => number}} [options]
   */
  constructor({clientId = '12345', clientSecret = 'f'.repeat(40), clock = Date.now} = {}) {
    this.clientId = clientId;
    this.clientSecret = clientSecret;
    this.clock = clock;
    /** @type {Map<string, string>} code → gewährte Rechte */
    this.codes = new Map();
    /** @type {{access: string, refresh: string, expiresAt: number} | null} */
    this.grant = null;
    this.nextId = BIG;
    /** @type {Map<string, {external: string, polls: number, activity: string | null, error: string | null, form: Record<string, string>, tcx: string}>} */
    this.uploads = new Map();
    /** @type {Map<string, string>} external_id → Aktivität */
    this.activities = new Map();
    // Schalter für Tests
    this.deny = false;
    this.scope = 'read,activity:write';
    this.processPolls = 1;
    this.down = false;
    /** @type {number | null} nächste Upload-Antwort mit diesem Status */
    this.failNext = null;
    this.revoked = 0;
    this.refreshes = 0;
  }
  id() {
    const v = this.nextId;
    this.nextId += 7n;
    return String(v);
  }
  issue() {
    this.grant = {
      access: randomBytes(16).toString('hex'),
      refresh: randomBytes(16).toString('hex'),
      expiresAt: Math.floor(this.clock() / 1000) + 21600,
    };
    return this.grant;
  }

  /** In-Process wie globalThis.fetch. */
  fetch = async (/** @type {string | URL} */ url, /** @type {RequestInit} */ init = {}) => {
    if (this.down) throw new TypeError('fetch failed');
    const {signal: _s, redirect: _r, ...rest} = init;
    return this.handle(new Request(url, rest));
  };

  /** @param {Request} req */
  async handle(req) {
    const url = new URL(req.url);
    const path = url.pathname;
    if (req.method === 'GET' && path === '/oauth/authorize') return this.authorize(url);
    if (req.method === 'POST' && path === '/oauth/token')
      return this.token(new URLSearchParams(await req.text()));
    if (req.method === 'POST' && path === '/oauth/revoke')
      return this.revoke(req, new URLSearchParams(await req.text()));
    if (path.startsWith('/api/v3/')) {
      const auth = req.headers.get('authorization') ?? '';
      const g = this.grant;
      if (!g || auth !== `Bearer ${g.access}` || g.expiresAt * 1000 <= this.clock())
        return reply(401, {message: 'Authorization Error', errors: [{resource: 'Athlete', code: 'invalid'}]});
      if (req.method === 'POST' && path === '/api/v3/uploads') return this.upload(await req.formData());
      const m = path.match(/^\/api\/v3\/uploads\/(\d+)$/);
      if (req.method === 'GET' && m) return this.status(m[1]);
    }
    return reply(404, {message: 'Record Not Found'});
  }

  /** @param {URL} url */
  authorize(url) {
    const q = url.searchParams;
    const back = q.get('redirect_uri');
    if (q.get('client_id') !== this.clientId || !back || q.get('response_type') !== 'code')
      return new Response('Bad Request', {status: 400});
    const target = new URL(back);
    target.searchParams.set('state', q.get('state') ?? '');
    if (this.deny) target.searchParams.set('error', 'access_denied');
    else {
      const code = randomBytes(20).toString('hex');
      this.codes.set(code, this.scope);
      target.searchParams.set('code', code);
      target.searchParams.set('scope', this.scope);
    }
    return new Response(null, {status: 302, headers: {Location: target.href}});
  }

  /** @param {URLSearchParams} f */
  token(f) {
    if (f.get('client_id') !== this.clientId || f.get('client_secret') !== this.clientSecret)
      return reply(401, {
        message: 'Bad Request',
        errors: [{resource: 'Application', field: 'client_id', code: 'invalid'}],
      });
    if (f.get('grant_type') === 'authorization_code') {
      const scope = this.codes.get(f.get('code') ?? '');
      if (!scope)
        return reply(400, {
          message: 'Bad Request',
          errors: [{resource: 'AuthorizationCode', code: 'invalid'}],
        });
      this.codes.delete(f.get('code') ?? '');
      const g = this.issue();
      return reply(200, {
        token_type: 'Bearer',
        expires_at: g.expiresAt,
        expires_in: 21600,
        refresh_token: g.refresh,
        access_token: g.access,
        scope: scope.replaceAll(',', ' '),
        athlete: {id: String(BIG + 1000n), firstname: 'Test', lastname: 'Fahrer'},
      });
    }
    if (f.get('grant_type') === 'refresh_token') {
      const g = this.grant;
      if (!g || f.get('refresh_token') !== g.refresh)
        return reply(400, {message: 'Bad Request', errors: [{resource: 'RefreshToken', code: 'invalid'}]});
      this.refreshes++;
      const left = g.expiresAt - this.clock() / 1000;
      const next = left > 3600 ? g : this.issue();
      return reply(200, {
        token_type: 'Bearer',
        access_token: next.access,
        expires_at: next.expiresAt,
        expires_in: Math.round(next.expiresAt - this.clock() / 1000),
        refresh_token: next.refresh,
      });
    }
    return reply(400, {message: 'Bad Request'});
  }

  /**
   * @param {Request} req
   * @param {URLSearchParams} f
   */
  revoke(req, f) {
    const basic = `Basic ${Buffer.from(`${this.clientId}:${this.clientSecret}`).toString('base64')}`;
    if (req.headers.get('authorization') !== basic) return reply(401, {message: 'Unauthorized'});
    if (!f.get('token')) return reply(400, {message: 'token missing'});
    if (this.grant && [this.grant.access, this.grant.refresh].includes(f.get('token') ?? ''))
      this.grant = null;
    this.revoked++;
    return new Response(null, {status: 200});
  }

  /** @param {FormData} form */
  async upload(form) {
    if (this.failNext) {
      const status = this.failNext;
      this.failNext = null;
      return reply(status, {message: 'Rate Limit Exceeded'});
    }
    const file = form.get('file');
    if (!(file instanceof Blob) || String(form.get('data_type')).toLowerCase() !== 'tcx.gz')
      return reply(400, {
        id: this.id(),
        error: 'Improperly formatted data.',
        status: 'There was an error processing your activity.',
      });
    let tcx = '';
    try {
      tcx = gunzipSync(Buffer.from(await file.arrayBuffer())).toString('utf8');
    } catch {
      return reply(400, {
        id: this.id(),
        error: 'Improperly formatted data.',
        status: 'There was an error processing your activity.',
      });
    }
    if (!tcx.includes('<TrainingCenterDatabase'))
      return reply(400, {id: this.id(), error: 'Improperly formatted data.'});
    const id = this.id();
    const external = String(form.get('external_id') ?? '');
    /** @type {Record<string, string>} */
    const fields = {};
    for (const [k, v] of form.entries()) if (typeof v === 'string') fields[k] = v;
    this.uploads.set(id, {external, polls: 0, activity: null, error: null, form: fields, tcx});
    return reply(201, {
      id,
      id_str: id,
      external_id: `${external}.tcx.gz`,
      error: null,
      status: 'Your activity is still being processed.',
      activity_id: null,
    });
  }

  /** @param {string} id */
  status(id) {
    const u = this.uploads.get(id);
    if (!u) return reply(404, {message: 'Record Not Found'});
    if (u.polls++ < this.processPolls)
      return reply(200, {
        id,
        id_str: id,
        external_id: u.external,
        error: null,
        status: 'Your activity is still being processed.',
        activity_id: null,
      });
    const existing = this.activities.get(u.external);
    if (existing && !u.activity) {
      u.error = `${u.external}.tcx.gz duplicate of <a href='/activities/${existing}' target='_blank'>Indoor Cycling</a>`;
      return reply(200, {
        id,
        id_str: id,
        external_id: u.external,
        error: u.error,
        status: 'There was an error processing your activity.',
        activity_id: null,
      });
    }
    if (!u.activity) {
      u.activity = this.id();
      this.activities.set(u.external, u.activity);
    }
    return reply(200, {
      id,
      id_str: id,
      external_id: u.external,
      error: null,
      status: 'Your activity is ready.',
      activity_id: u.activity,
    });
  }

  /**
   * Als HTTP-Server (Mock, Browser-Test).
   * @param {number} port
   * @param {string} [host]
   */
  listen(port, host = '127.0.0.1') {
    const server = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = chunks.length ? Buffer.concat(chunks) : null;
      /** @type {Record<string, string>} */
      const headers = {};
      for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string') headers[k] = v;
      const r = await this.handle(
        new Request(`http://${host}:${port}${req.url}`, {
          method: req.method,
          headers,
          body: req.method === 'GET' ? null : body,
        }),
      );
      res.writeHead(r.status, Object.fromEntries(r.headers));
      res.end(Buffer.from(await r.arrayBuffer()));
    });
    return new Promise(resolve => server.listen(port, host, () => resolve(server)));
  }
}
