// @ts-check
// 4.4: Verbindungen – Strava einrichten (eigene API-App: Client-ID und Secret), verbinden (OAuth), trennen.
// Das Secret und die Tokens bleiben auf dem Server; die Seite sieht nur „gesetzt“ und den Namen des Kontos.
import {h, text, show, swap} from '../../dom.js';
import {api, confirmDialog} from '../../ui.js';
import {stravaSetupView} from '../../core.js';
import {section, status, button, kv, note, run} from './kit.js';

/**
 * @param {HTMLElement} host
 * @param {import('../../../app.js').Ctx} _ctx
 */
export function mount(host, _ctx) {
  /** @type {any} */
  let info = null;
  const sec = section('Strava', {k: 'strava'});
  const out = status();

  // --- Einrichten: eigene API-App ---------------------------------------------------------------
  const domain = location.hostname;
  const steps = h(
    'ol.strava-steps',
    null,
    h(
      'li',
      null,
      'Auf strava.com/settings/api eine App anlegen: Name „SMART RAD“, Kategorie „Training“, Website beliebig.',
    ),
    h(
      'li',
      null,
      'Als „Authorization Callback Domain“ eintragen: ',
      h('b.num', {data: {k: 'strava-domain'}}, domain),
      ' (ohne Port).',
    ),
    h('li', null, 'Client-ID und Client-Secret von dort hier eintragen und speichern.'),
  );
  const idIn = /** @type {HTMLInputElement} */ (
    h('input.input', {
      type: 'text',
      data: {k: 'strava-id'},
      attrs: {
        id: 'stravaId',
        inputmode: 'numeric',
        autocomplete: 'off',
        placeholder: '12345',
        maxlength: '12',
      },
    })
  );
  const secretIn = /** @type {HTMLInputElement} */ (
    h('input.input', {
      type: 'password',
      data: {k: 'strava-secret'},
      attrs: {id: 'stravaSecret', autocomplete: 'new-password', maxlength: '128'},
    })
  );
  const secretHint = h('small.strava-hint');
  const saveBtn = button('Speichern', {icon: 'check', cls: '.primary', k: 'strava-save'});
  const form = h(
    'div.strava-stack',
    null,
    steps,
    h('label.field', {attrs: {for: 'stravaId'}}, h('span', null, 'Client-ID'), idIn),
    h('label.field', {attrs: {for: 'stravaSecret'}}, h('span', null, 'Client-Secret'), secretIn, secretHint),
    h('div.btn-row', null, saveBtn),
  );

  // --- Verbinden ------------------------------------------------------------------------------------
  const facts = h('div');
  const connectBtn = button('Mit Strava verbinden', {icon: 'exit', cls: '.primary', k: 'strava-connect'});
  const pasteBtn = button('Rücksprung klappt nicht?', {cls: '.ghost', k: 'strava-paste'});
  const urlIn = /** @type {HTMLInputElement} */ (
    h('input.input', {
      type: 'url',
      data: {k: 'strava-url'},
      attrs: {
        id: 'stravaUrl',
        autocomplete: 'off',
        placeholder: 'http://localhost/smart-rad-strava?state=…&code=…',
      },
    })
  );
  const codeBtn = button('Übernehmen', {icon: 'check', k: 'strava-code'});
  // Echter Link statt window.open nach await: wird von Safari & Co. nicht als Popup blockiert
  const openLink = /** @type {HTMLAnchorElement} */ (
    h(
      'a.btn.primary',
      {href: '#', data: {k: 'strava-paste-open'}, attrs: {target: '_blank', rel: 'noopener noreferrer'}},
      h('span', null, 'Strava öffnen'),
    )
  );
  const paste = h(
    'div.strava-stack',
    null,
    note([
      '„Strava öffnen“ und autorisieren. Danach landet der Browser auf einer Seite, die nicht lädt (localhost) – das ist ',
      'richtig, Strava erlaubt localhost immer (an der Callback-Domain nichts ändern). Die ganze Adresse aus der ',
      'Adressleiste kopieren und hier einfügen.',
    ]),
    h('div.btn-row', null, openLink),
    h('label.field', {attrs: {for: 'stravaUrl'}}, h('span', null, 'Adresse nach dem Autorisieren'), urlIn),
    h('div.btn-row', null, codeBtn),
  );
  show(paste, false);
  const editBtn = button('App-Daten ändern', {icon: 'edit', cls: '.ghost', k: 'strava-edit'});
  const disconnectBtn = button('Trennen', {icon: 'close', cls: '.ghost', k: 'strava-disconnect'});
  const removeBtn = button('App-Daten entfernen', {icon: 'trash', cls: '.ghost', k: 'strava-remove'});
  const connected = h(
    'p.strava-note',
    null,
    'Hochladen: Verlauf → Fahrt → „Zu Strava“. Wer die Fahrt sieht, bestimmen deine Einstellungen bei Strava.',
  );
  const actions = h('div.btn-row', null, connectBtn, pasteBtn, disconnectBtn, editBtn, removeBtn);
  sec.body.append(out.node, facts, connected, actions, paste, form);
  host.append(sec.node);

  let editing = false;
  function render() {
    const v = stravaSetupView(info, domain);
    sec.meta(v.meta);
    const showForm = !v.configured || editing;
    show(form, showForm);
    show(facts, v.configured);
    show(connected, v.connected);
    show(connectBtn, v.configured && !v.connected && !editing);
    show(pasteBtn, v.configured && !v.connected && !editing);
    show(disconnectBtn, v.connected);
    show(editBtn, v.configured && !editing);
    show(removeBtn, v.configured);
    if (!v.configured || v.connected) show(paste, false);
    swap(facts, kv(v.facts));
    if (showForm) {
      if (!idIn.value && info?.clientId) idIn.value = info.clientId;
      secretIn.placeholder = info?.hasSecret ? 'unverändert' : '';
      text(secretHint, info?.hasSecret ? 'Ein Secret ist gespeichert; leer lassen, um es zu behalten.' : '');
    }
    if (info?.lastConnect && !shownConnect) {
      shownConnect = true;
      out.set(info.lastConnect.text, info.lastConnect.ok ? 'ok' : 'crit');
    }
  }
  let shownConnect = false;

  async function load() {
    try {
      info = await api.get('/api/strava');
    } catch (e) {
      out.set(e instanceof Error ? e.message : String(e), 'crit');
      return;
    }
    render();
  }

  saveBtn.addEventListener('click', () =>
    run([saveBtn], out, async () => {
      info = await api.post('/api/strava/app', {
        clientId: idIn.value.trim(),
        clientSecret: secretIn.value.trim() || null,
      });
      secretIn.value = '';
      editing = false;
      out.set('Gespeichert – jetzt „Mit Strava verbinden“', 'ok');
      render();
    }),
  );
  editBtn.addEventListener('click', () => {
    editing = true;
    render();
    idIn.focus();
  });
  connectBtn.addEventListener('click', () =>
    run([connectBtn, pasteBtn], out, async () => {
      const r = await api.post('/api/strava/connect', {});
      location.assign(r.url);
    }),
  );
  pasteBtn.addEventListener('click', () =>
    run([connectBtn, pasteBtn], out, async () => {
      const r = await api.post('/api/strava/connect', {paste: true});
      openLink.href = r.url;
      show(paste, true);
      openLink.focus();
    }),
  );
  codeBtn.addEventListener('click', () =>
    run([codeBtn], out, async () => {
      await api.post('/api/strava/code', {url: urlIn.value.trim()});
      urlIn.value = '';
      show(paste, false);
      out.set('Mit Strava verbunden', 'ok');
      shownConnect = true;
      await load();
    }),
  );
  disconnectBtn.addEventListener('click', async () => {
    const ok = await confirmDialog({
      title: 'Von Strava trennen?',
      body: ['SMART RAD widerruft den Zugang bei Strava. Bereits hochgeladene Fahrten bleiben auf Strava.'],
      confirmLabel: 'Trennen',
      tone: 'warn',
    });
    if (!ok) return;
    await run([disconnectBtn], out, async () => {
      info = await api.post('/api/strava/disconnect', {});
      out.set(info.warning ?? 'Getrennt', info.warning ? 'warn' : 'ok');
      render();
    });
  });
  removeBtn.addEventListener('click', async () => {
    const ok = await confirmDialog({
      title: 'Strava-App-Daten entfernen?',
      body: ['Client-ID, Secret und Verbindung werden gelöscht. Der Upload-Stand der Fahrten bleibt.'],
      confirmLabel: 'Entfernen',
      tone: 'danger',
    });
    if (!ok) return;
    await run([removeBtn], out, async () => {
      info = await api.del('/api/strava');
      idIn.value = '';
      editing = false;
      out.set(info.warning ?? 'Entfernt', info.warning ? 'warn' : 'ok');
      render();
    });
  });

  load();
  return {unmount: () => {}};
}
