// @ts-check
// 4.3: Heizung – Shelly-Steckdose einrichten (suchen oder Adresse), Probe, Vorheiz-Einstellungen, Verlauf und
// das Sicherheitsnetz. Lädt GET /api/heater beim Öffnen und nach jeder Aktion; den Zustand (an/aus, Watt)
// zeigt der Live-Strom. Das Passwort der Steckdose lässt sich nur setzen, nie lesen.
import {h, text, show, swap} from '../../dom.js';
import {api, confirmDialog} from '../../ui.js';
import {num, clockTime, dayLabel, heaterView} from '../../core.js';
import {section, status, button, numberField, kv, note, run, lock} from './kit.js';

/**
 * @param {HTMLElement} host
 * @param {import('../../../app.js').Ctx} ctx
 */
export function mount(host, ctx) {
  /** @type {any} */
  let info = null;

  // --- Steckdose ---------------------------------------------------------------------------------
  const dev = section('Steckdose');
  const devOut = status();
  const liveLine = h('p.heat-line.num');
  const facts = h('div');
  const testBtn = button('Probe (10 s an)', {icon: 'bolt', k: 'heat-test'});
  const removeBtn = button('Entfernen', {icon: 'trash', cls: '.ghost', k: 'heat-remove'});
  const configured = h('div.heat-stack', null, liveLine, facts, h('div.btn-row', null, testBtn, removeBtn));

  const intro = note([
    'So geht’s: Neuen Shelly (z. B. Plug S Gen3) mit der Shelly-App ins WLAN bringen und benennen, z. B. „Heizung Hütte“. ',
    'Heizung einstecken, Schalter oder Thermostat am Heizgerät auf an. Die Steckdose in der Shelly-App ausschalten, ',
    'dann hier suchen oder die Adresse eingeben.',
  ]);
  const searchBtn = button('Im Netz suchen', {icon: 'search', k: 'heat-search'});
  const hostIn = /** @type {HTMLInputElement} */ (
    h('input.input', {
      type: 'text',
      data: {k: 'heat-host'},
      attrs: {id: 'heatHost', placeholder: '192.168.1.50', autocomplete: 'off', inputmode: 'url'},
    })
  );
  const probeBtn = button('Prüfen', {k: 'heat-probe'});
  const pwIn = /** @type {HTMLInputElement} */ (
    h('input.input', {
      type: 'password',
      data: {k: 'heat-pw'},
      attrs: {id: 'heatPw', autocomplete: 'new-password', placeholder: 'nur wenn im Shelly gesetzt'},
    })
  );
  const watts = numberField({
    label: 'Heizleistung',
    unit: 'W',
    min: 100,
    max: 2500,
    step: 1,
    k: 'heat-watts',
    optional: true,
    hint: 'Typenschild der Heizung; setzt die Leistungsgrenze im Shelly (× 1,2)',
  });
  const list = h('ul.heat-devs');
  const setup = h(
    'div.heat-stack',
    null,
    intro,
    h('div.btn-row', null, searchBtn),
    h(
      'div.form-grid',
      null,
      h('label.field', {attrs: {for: 'heatHost'}}, h('span', null, 'Adresse'), hostIn),
      h('label.field', {attrs: {for: 'heatPw'}}, h('span', null, 'Passwort der Steckdose (optional)'), pwIn),
      watts.node,
    ),
    h('div.btn-row', null, probeBtn),
    list,
  );
  dev.body.append(configured, setup, devOut.node);

  // --- Vorheizen ----------------------------------------------------------------------------------
  const prefsSec = section('Vorheizen');
  const f = {
    watts: numberField({
      label: 'Heizleistung',
      unit: 'W',
      min: 100,
      max: 2500,
      step: 1,
      k: 'hp-watts',
      optional: true,
    }),
    targetC: numberField({label: 'Ziel', unit: '°C', min: 8, max: 22, step: 0.5, k: 'hp-target'}),
    holdMinutes: numberField({
      label: 'Warm halten ohne Fahrt',
      unit: 'min',
      min: 10,
      max: 120,
      step: 5,
      k: 'hp-hold',
    }),
    maxRoomC: numberField({
      label: 'Raumgrenze (Sicherheit)',
      unit: '°C',
      min: 20,
      max: 28,
      step: 0.5,
      k: 'hp-max',
    }),
    priceEurKwh: numberField({label: 'Strompreis', unit: '€/kWh', min: 0, max: 2, step: 0.01, k: 'hp-price'}),
  };
  const pwNew = /** @type {HTMLInputElement} */ (
    h('input.input', {
      type: 'password',
      data: {k: 'hp-pw'},
      attrs: {id: 'hpPw', autocomplete: 'new-password', placeholder: 'unverändert'},
    })
  );
  const pwState = h('small');
  const pwClear = button('Passwort entfernen', {cls: '.ghost', k: 'hp-pw-clear'});
  const prefsOut = status();
  const save = button('Speichern', {icon: 'check', cls: '.primary', k: 'hp-save'});
  save.type = 'submit';
  const form = h(
    'form.form',
    {attrs: {novalidate: ''}},
    h(
      'div.form-grid',
      null,
      ...Object.values(f).map(x => x.node),
      h('label.field', {attrs: {for: 'hpPw'}}, h('span', null, 'Passwort der Steckdose'), pwNew, pwState),
    ),
    h('div.btn-row', null, save, pwClear),
    prefsOut.node,
  );
  prefsSec.body.append(form);

  // --- Verlauf und Sicherheitsnetz ----------------------------------------------------------------
  const hist = section('Bisher');
  const rateLine = h('p.faint');
  const histHost = h('div');
  hist.body.append(rateLine, histHost);
  const safety = section('Sicherheitsnetz');
  safety.body.append(
    h(
      'ul.heat-rules',
      null,
      [
        'Eingeschaltet wird nur mit Rückfall-Timer im Shelly (10 min, alle 2 min erneuert): fallen App, Server oder WLAN aus, schaltet die Steckdose selbst ab.',
        'Vor jedem Schalten prüft die App die Geräte-ID – eine andere Steckdose wird nie geschaltet.',
        'Sofort aus bei: keiner verlässlichen Raumtemperatur, Raumgrenze erreicht, mehr als 3 h Laufzeit, Fehlermeldung der Steckdose, Stecker über 70 °C, Heizung zieht keinen oder zu viel Strom.',
        'In der Fahrt aus, sobald der Lüfter läuft oder der Raum Ziel + 1 °C erreicht; nach der Fahrt bleibt die Heizung aus.',
      ].map(t => h('li', null, t)),
    ),
  );

  host.append(dev.node, prefsSec.node, hist.node, safety.node);

  // --- Laden und Anzeigen -------------------------------------------------------------------------
  async function load() {
    try {
      info = await api.get('/api/heater');
    } catch (e) {
      devOut.set(e instanceof Error ? e.message : String(e), 'crit');
      return;
    }
    render();
  }
  let filled = false;
  function render() {
    const c = info?.config ?? null;
    show(configured, c !== null);
    show(setup, c === null);
    show(prefsSec.node, c !== null);
    show(hist.node, (info?.sessions?.length ?? 0) > 0);
    if (c) {
      swap(
        facts,
        kv([
          ['Name', c.name ?? '—'],
          ['Modell', c.model ?? '—'],
          ['Geräte-ID', c.deviceId],
          ['Adresse', c.host],
          ['Passwort', c.hasPassword ? 'gesetzt' : 'keins – Anmeldung im Shelly empfohlen'],
        ]),
      );
      if (!filled) {
        for (const [k, field] of Object.entries(f)) field.set(c[k] ?? null);
        filled = true;
      }
      text(pwState, c.hasPassword ? 'Ein Passwort ist gespeichert.' : 'Kein Passwort gespeichert.');
      show(pwClear, c.hasPassword);
    }
    const r = info?.rate;
    text(
      rateLine,
      r
        ? r.learned
          ? `Aufheizrate ${num(r.kPerMin, 2)} °C/min (Median aus ${r.learned} ${r.learned === 1 ? 'Vorgang' : 'Vorgängen'})`
          : `Aufheizrate noch nicht gelernt – vorsichtig ${num(r.kPerMin, 2)} °C/min angenommen`
        : '',
    );
    swap(
      histHost,
      (info?.sessions ?? []).map((/** @type {any} */ s) =>
        h(
          'div.heat-dev',
          {data: {tone: s.tone ?? ''}},
          h(
            'div',
            null,
            h(
              'p',
              null,
              h('b', null, `${dayLabel(s.at)} ${clockTime(s.at)}`),
              ` · Ziel ${num(s.target, 1)} °C`,
            ),
            h(
              'p.heat-dev-sub',
              null,
              [
                Number.isFinite(s.startC)
                  ? `${num(s.startC, 1)} → ${Number.isFinite(s.endC) ? num(s.endC, 1) : '—'} °C`
                  : null,
                s.reachedMinutes !== null ? `warm nach ${s.reachedMinutes} min` : null,
                s.minutes !== null ? `${s.minutes} min an` : null,
                s.wh > 0 ? `${num(s.wh / 1000, 2)} kWh` : null,
                s.costEur > 0 ? `${num(s.costEur, 2)} €` : null,
              ]
                .filter(Boolean)
                .join(' · '),
            ),
            h('p.heat-dev-sub', null, s.outcome ?? ''),
          ),
        ),
      ),
    );
    renderLive();
  }
  function renderLive() {
    const v = heaterView(ctx.st.snap?.training?.heater);
    show(liveLine, v !== null);
    if (!v) return;
    text(
      liveLine,
      `${v.state} · ${v.line}${v.power && !v.active ? ` · ${v.power}` : ''}${v.when ? ` · ${v.when}` : ''}`,
    );
    lock(testBtn, v.active);
    lock(removeBtn, v.active);
  }

  /**
   * Gefundenes Gerät mit „Übernehmen“.
   * @param {any} d
   */
  function deviceItem(d) {
    // Mit Passwort im Shelly liest die Suche nur den Steckbrief: Passwort eintragen und „Prüfen“
    const needsPw = d.on === null && d.authEnabled;
    const take = needsPw
      ? button('Passwort eingeben', {icon: 'lock', k: 'heat-pw'})
      : button('Übernehmen', {icon: 'check', cls: '.primary', k: 'heat-take'});
    if (needsPw)
      take.addEventListener('click', () => {
        hostIn.value = d.host;
        pwIn.focus();
        devOut.set('Passwort der Steckdose eintragen, dann „Prüfen“.', '');
      });
    else {
      lock(take, d.on !== false);
      take.addEventListener('click', () => adopt(d, take));
    }
    return h(
      'li.heat-dev',
      {data: {use: String(Boolean(d.inUse))}},
      h(
        'div',
        null,
        h('p', null, h('b', null, d.name ?? d.id)),
        h(
          'p.heat-dev-sub',
          null,
          [
            d.model,
            d.id,
            d.host,
            d.on === true
              ? `an · ${d.watts ?? 0} W – in Benutzung, erst ausschalten`
              : d.on === false
                ? 'aus'
                : null,
            d.statusError,
          ]
            .filter(Boolean)
            .join(' · '),
        ),
      ),
      take,
    );
  }
  /** @param {any[]} devices */
  function showDevices(devices) {
    swap(
      list,
      devices.length
        ? devices.map(deviceItem)
        : [h('li.faint', null, 'Kein Shelly gefunden – Adresse eingeben.')],
    );
  }
  /**
   * @param {any} d
   * @param {HTMLElement} btn
   */
  async function adopt(d, btn) {
    const w = watts.value();
    if (Number.isNaN(w)) {
      watts.invalid('100 bis 2500 W');
      return;
    }
    watts.invalid(null);
    const ok = await confirmDialog({
      title: 'Als Heizung übernehmen?',
      body: [
        `${d.name ?? 'Shelly'} (${d.id}) unter ${d.host}.`,
        'SMART RAD schaltet diese Steckdose beim Vorheizen ein und aus – immer mit Rückfall-Timer im Shelly.',
      ],
      confirmLabel: 'Übernehmen',
    });
    if (!ok) return;
    await run([btn, searchBtn, probeBtn], devOut, async () => {
      const r = await api.post('/api/heater/setup', {
        host: d.host,
        deviceId: d.id,
        password: pwIn.value || null,
        watts: w,
      });
      pwIn.value = '';
      info = r.heater;
      filled = false;
      render();
      devOut.set(`Eingerichtet. ${r.applied?.text ?? ''}`, r.applied?.ok === false ? 'warn' : 'ok');
      ctx.session.log(`Heizung eingerichtet: ${d.name ?? d.id}`, 'ok');
    });
  }

  searchBtn.addEventListener('click', () =>
    run([searchBtn, probeBtn], devOut, async () => {
      devOut.set('Suche Shellys im Netz …', '');
      const r = await api.get('/api/heater/discover');
      showDevices(r.devices ?? []);
      devOut.set(`${(r.devices ?? []).length} gefunden`, '');
    }),
  );
  probeBtn.addEventListener('click', () =>
    run([searchBtn, probeBtn], devOut, async () => {
      const r = await api.post('/api/heater/probe', {
        host: hostIn.value.trim(),
        password: pwIn.value || null,
      });
      showDevices([r.device]);
      devOut.set('', '');
    }),
  );
  testBtn.addEventListener('click', async () => {
    const ok = await confirmDialog({
      title: 'Probe starten?',
      body: ['Die Heizung wird bis zu 12 s eingeschaltet, die Leistung gemessen und wieder ausgeschaltet.'],
      confirmLabel: 'Probe starten',
    });
    if (!ok) return;
    await run([testBtn, removeBtn], devOut, async () => {
      devOut.set('Heizung ist an – messe …', '');
      const r = await api.post('/api/heater/test', {});
      devOut.set(r.result.text, r.result.ok ? 'ok' : 'warn');
      if (r.result.ok && !f.watts.value()) f.watts.set(r.result.watts);
    });
  });
  removeBtn.addEventListener('click', async () => {
    const ok = await confirmDialog({
      title: 'Heizung entfernen?',
      tone: 'warn',
      body: ['SMART RAD schaltet die Steckdose danach nicht mehr. Der Verlauf bleibt.'],
      confirmLabel: 'Entfernen',
    });
    if (!ok) return;
    await run([testBtn, removeBtn], devOut, async () => {
      const r = await api.del('/api/heater');
      info = r.heater;
      render();
      devOut.set('Heizung entfernt.', 'ok');
    });
  });
  form.addEventListener('submit', async e => {
    e.preventDefault();
    /** @type {Record<string, unknown>} */
    const body = {};
    let bad = false;
    for (const [k, field] of Object.entries(f)) {
      const v = field.value();
      const invalid = Number.isNaN(v);
      field.invalid(invalid ? 'Bitte prüfen' : null);
      if (invalid) bad = true;
      else body[k] = v;
    }
    if (bad) {
      prefsOut.set('Bitte die markierten Felder prüfen.', 'crit');
      return;
    }
    if (pwNew.value) body.password = pwNew.value;
    await run([save, pwClear], prefsOut, async () => {
      const r = await api.post('/api/heater/settings', body);
      pwNew.value = '';
      info = r.heater;
      filled = false;
      render();
      prefsOut.set(
        `Gespeichert.${r.applied?.text ? ` ${r.applied.text}` : ''}`,
        r.applied?.ok === false ? 'warn' : 'ok',
      );
    });
  });
  pwClear.addEventListener('click', () =>
    run([save, pwClear], prefsOut, async () => {
      const r = await api.post('/api/heater/settings', {password: null});
      info = r.heater;
      render();
      prefsOut.set('Passwort entfernt.', 'ok');
    }),
  );

  show(configured, false);
  show(setup, false);
  show(prefsSec.node, false);
  show(hist.node, false);
  load();
  const off = ctx.store.on(['live', 'state'], renderLive);
  return {unmount: off};
}
