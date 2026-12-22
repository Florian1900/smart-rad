// @ts-check
// 4.0: Bausteine, die Fahren und Vollbild teilen: Kühlleiste, Kühlung-Blatt, Geräte-Ampel und Messwert.
// Entscheidungen trifft der Server; hier wird angezeigt und über ctx.session.fan() gesendet.
import {coolbarView, hardwareOf} from '../core.js';
import {coolSheetView, deviceChips, radioBlocked, RADIO_OFF} from '../model.js';
import {icon, api} from '../ui.js';
import {h, text, data, show, rebuild} from '../dom.js';

/** @typedef {import('../../app.js').Ctx} Ctx */

const COOL_BUTTONS = /** @type {const} */ ([
  ['comfort_cold', 'Zu kalt', 'cold', ''],
  ['comfort_ok', 'Passt', 'check', ''],
  ['comfort_warm', 'Zu warm', 'warm', ''],
  ['cooling_now', 'Jetzt Kühlung', 'bolt', 'primary'],
  ['boost_start', 'Boost', 'bolt', 'warn'],
  ['boost_stop', 'Boost aus', 'close', ''],
  // Lüfterzustand unbekannt: kurz angeben, dann schaltet die Automatik wieder selbst.
  ['fan_state_on', 'Lüfter ist an', 'power', ''],
  ['fan_state_off', 'Lüfter ist aus', 'power', ''],
]);

/**
 * Großer Messwert: Beschriftung, Zahl mit Einheit, kleine Zeile darunter.
 * @param {string} label
 * @param {string} unit
 * @param {string} [cls] zusätzliche Klasse
 */
export function metric(label, unit, cls = '') {
  const value = h('span.metric-value.num', null, '—');
  const note = h('span.metric-note');
  const node = h(
    `div.metric${cls ? `.${cls}` : ''}`,
    null,
    h('span.metric-label', null, label),
    h('span.metric-line', null, value, unit ? h('small.unit', null, unit) : null),
    note,
  );
  return {
    node,
    /** @param {{text: string, ok: boolean, note?: string}} v */
    set(v) {
      text(value, v.text);
      text(note, v.note ?? '');
      data(node, 'missing', v.ok ? null : 'true');
    },
  };
}

/**
 * Kühlleiste: Stufe, Kühlbedarf, ein Satz „warum“, Empfehlung und die schnellen Knöpfe.
 * Tippen auf die Stufe öffnet das Kühlung-Blatt.
 * @param {Ctx} ctx
 * @param {{compact?: boolean}} [opts] compact: ohne Komfortknöpfe (Vollbild)
 */
export function coolbar(ctx, {compact = false} = {}) {
  const stage = h('span.cb-stage.num', null, '—');
  const note = h('small.cb-note');
  const fill = h('span');
  const bar = h('span.bar.cb-bar', {attrs: {'aria-hidden': 'true'}}, fill);
  const reason = h('span.cb-reason');
  const meta = h('span.cb-meta');
  const main = h(
    'button.cb-main',
    {
      type: 'button',
      data: {k: 'cool-open'},
      attrs: {'aria-label': 'Kühlung öffnen'},
      onclick: () => openCoolSheet(ctx),
    },
    h('span.cb-stagebox', null, stage, note),
    h('span.cb-text', null, bar, reason, meta),
    icon('chevron'),
  );
  const recoText = h('span.cb-reco-text');
  const recoBtn = /** @type {HTMLButtonElement} */ (
    h('button.btn.primary.lg', {type: 'button', data: {k: 'cool-reco'}})
  );
  const reco = h('div.cb-reco', {attrs: {role: 'status'}, hidden: true}, recoText, recoBtn);
  recoBtn.addEventListener('click', () => ctx.session.fan(recoBtn.dataset.action ?? ''));
  /** @type {Record<string, HTMLButtonElement>} */
  const buttons = {};
  const actions = h(
    'div.cb-actions',
    {attrs: {role: 'group', 'aria-label': 'Kühlung'}},
    COOL_BUTTONS.filter(([a]) => !compact || !a.startsWith('comfort_')).map(([a, label, ic, tone]) => {
      const b = /** @type {HTMLButtonElement} */ (
        h(
          `button.btn.lg${tone ? `.${tone}` : ''}`,
          {type: 'button', hidden: true, data: {k: a}, onclick: () => ctx.session.fan(a)},
          icon(ic),
          h('span', null, label),
        )
      );
      buttons[a] = b;
      return b;
    }),
  );
  const node = h('section.coolbar', {attrs: {'aria-label': 'Kühlung'}, hidden: true}, main, reco, actions);
  function render() {
    const snap = ctx.st.snap;
    const v = ctx.stale ? null : coolbarView(snap?.control, hardwareOf(snap).fan.present);
    show(node, Boolean(v));
    if (!v) return;
    data(node, 'tone', v.tone);
    text(stage, v.stage);
    text(note, v.note);
    show(bar, v.bar !== null);
    if (v.bar !== null) fill.style.setProperty('--w', `${v.bar}%`);
    text(reason, v.reason);
    text(meta, v.meta);
    show(reco, Boolean(v.recommendation));
    if (v.recommendation) {
      text(recoText, v.recommendation.text);
      text(recoBtn, v.recommendation.label);
      recoBtn.dataset.action = v.recommendation.action;
    }
    const busy = ctx.session.busy;
    // Boost und Power senden sofort: ohne Funkstation gesperrt, mit Hinweis.
    for (const [a, b] of Object.entries(buttons)) {
      show(b, v.show.includes(a));
      lockRadio(b, busy, radioBlocked(a, snap));
    }
    lockRadio(recoBtn, busy, radioBlocked(recoBtn.dataset.action, snap));
    if (v.boostLeft > 0)
      text(/** @type {Element} */ (buttons.boost_stop?.lastChild ?? null), `Boost aus (${v.boostLeft} s)`);
  }
  return {node, render};
}

/**
 * Knopf sperren: beschäftigt oder Funkstation getrennt (dann mit Hinweis im title).
 * @param {HTMLButtonElement} b
 * @param {boolean} busy
 * @param {boolean} radioOff
 */
export function lockRadio(b, busy, radioOff) {
  const off = busy || radioOff;
  if (b.disabled !== off) b.disabled = off;
  const title = radioOff ? RADIO_OFF : '';
  if (b.title !== title) b.title = title;
}

/**
 * Geräte-Ampel als eine Zeile.
 * @param {Ctx} ctx
 */
export function deviceRow(ctx) {
  const node = h('ul.devices', {attrs: {'aria-label': 'Geräte'}});
  function render() {
    const chips = deviceChips(ctx.st.snap, ctx.stale, ctx.measurements());
    rebuild(node, JSON.stringify(chips), () =>
      chips.map(c =>
        h(
          'li.device',
          {data: {tone: c.tone}, attrs: {title: `${c.label}: ${c.state}`}},
          h('i.dot', {attrs: {'aria-hidden': 'true'}}),
          h('span', null, c.label),
          h('span.sr-only', null, `: ${c.state}`),
        ),
      ),
    );
  }
  return {node, render};
}

/**
 * Kühlung-Blatt: manuelle Stufe, Power, Automatik an/aus, Algorithmus, Selbststart, Boost.
 * @param {Ctx} ctx
 */
export function openCoolSheet(ctx) {
  ctx.sheet.open('Kühlung', body => {
    const c = coolControls(ctx, {inSheet: true});
    body.append(c.status, c.sections);
    return c.off;
  });
}

/**
 * Bedienelemente der Kühlung – im Blatt und auf Einstellungen → Kühlung dieselben.
 * @param {Ctx} ctx
 * @param {{inSheet?: boolean}} [opts] inSheet: mit Verweis auf die Einstellungsseite und Kühlbedarf im Kopf
 *   (auf der Einstellungsseite steht der Kühlbedarf im Abschnitt „Smart Auto“)
 */
export function coolControls(ctx, {inSheet = false} = {}) {
  const status = h('div.cs-status');
  const sections = h('div.cs-sections');
  /** @param {string} k @param {string} label @param {string} action @param {string} [cls] @param {any} [extra] */
  const btn = (k, label, action, cls = '', extra = null) =>
    h(
      `button.btn${cls}`,
      {type: 'button', data: {k}, onclick: () => ctx.session.fan(action), ...extra},
      label,
    );
  /**
   * Schalter für eine Einstellung unter /api/control/smart.
   * @param {string} k @param {string} field @param {boolean} checked
   * @param {{title: string, sub: string, on: string, off: string}} text
   */
  function smartSwitch(k, field, checked, text) {
    const sw = /** @type {HTMLInputElement} */ (h('input.switch', {type: 'checkbox', checked, data: {k}}));
    sw.addEventListener('change', async () => {
      sw.disabled = true;
      try {
        await api.post('/api/control/smart', {[field]: sw.checked});
        const said = sw.checked ? text.on : text.off;
        ctx.toast(said, 'ok');
        ctx.session.log(said);
      } catch (e) {
        sw.checked = !sw.checked;
        ctx.toast(/** @type {Error} */ (e).message, 'crit');
      }
      sw.disabled = false;
    });
    return h(
      'label.row.setting',
      null,
      h('span.row-main', null, h('span.row-title', null, text.title), h('span.row-sub', null, text.sub)),
      sw,
    );
  }
  function render() {
    const v = ctx.stale ? null : coolSheetView(ctx.st.snap);
    if (!v) {
      rebuild(status, 'none', () =>
        h('p.note', {data: {tone: 'warn'}}, 'Keine aktuellen Live-Daten – Steuerung gesperrt.'),
      );
      rebuild(sections, 'none', () => []);
      return;
    }
    const busy = ctx.session.busy;
    rebuild(status, JSON.stringify([v.status, v.demand, v.bar, v.reason, v.online]), () => [
      h(
        'p.cs-mode',
        null,
        h('strong', null, v.status),
        inSheet && v.demand && v.demand !== '—' ? h('span.num', null, ` · Kühlbedarf ${v.demand}`) : null,
      ),
      inSheet && v.bar !== null && v.demand !== '—'
        ? h('span.bar', {attrs: {'aria-hidden': 'true'}}, h('span', {style: {'--w': `${v.bar}%`}}))
        : null,
      inSheet && v.reason ? h('p.muted', null, v.reason) : null,
      v.online
        ? null
        : h(
            'p.note',
            {data: {tone: 'warn'}},
            'Funkstation nicht erreichbar – Stufen und Power gehen gerade nicht.',
          ),
    ]);
    const key = JSON.stringify({...v, demand: null, bar: null, reason: null, status: null, busy});
    rebuild(sections, key, () => {
      const off = busy || !v.online;
      const out = [];
      // Stufen von Hand
      out.push(
        h(
          'section.cs-sec',
          null,
          h('h3', null, 'Stufe von Hand'),
          h(
            'div.stage-grid',
            null,
            // „Aus“ schaltet sicher aus (Stufe I, dann Power); ohne levelStarts bleibt nur das Umschalten.
            v.levelStarts
              ? h(
                  'button.btn.lg.stage',
                  {
                    type: 'button',
                    disabled: off,
                    data: {k: 'fan-off', sent: v.power?.state === 'aus' ? 'true' : null},
                    attrs: {'aria-label': 'Lüfter ausschalten'},
                    onclick: () => ctx.session.fan('fan_off'),
                  },
                  h('span.num', null, 'Aus'),
                )
              : null,
            v.levels.map(l =>
              h(
                'button.btn.lg.stage',
                {
                  type: 'button',
                  disabled: off,
                  data: {k: l.action, sent: l.sent ? 'true' : null},
                  attrs: {'aria-label': `${l.label} senden${l.sent ? ' (zuletzt gesendet)' : ''}`},
                  onclick: () => ctx.session.fan(l.action),
                },
                h('span.num', null, l.short),
              ),
            ),
            v.power && !v.levelStarts
              ? h(
                  'button.btn.lg.stage',
                  {
                    type: 'button',
                    disabled: off,
                    data: {k: 'power'},
                    attrs: {'aria-label': 'Power-Taste senden'},
                    onclick: () => ctx.session.fan('toggle_power'),
                  },
                  icon('power'),
                )
              : null,
          ),
          h(
            'p.small.faint',
            null,
            v.running
              ? v.handStops
                ? 'Eine Stufe von Hand stoppt die Automatik.'
                : 'Gilt 10 min, dann regelt Smart Auto weiter und merkt sich deine Wahl.'
              : `Zuletzt gesendet: ${v.lastCommand ?? '—'}`,
          ),
        ),
      );
      // Lüfter an/aus: was SMART RAD annimmt, Korrektur und ob Smart Auto selbst schaltet
      if (v.power) {
        const sec = [
          h(
            'p.cs-fan',
            null,
            icon('power'),
            h('span', null, 'Lüfter: '),
            h('strong', null, v.power.busy ? 'wird geschaltet …' : v.power.text),
          ),
          h(
            'div.btn-row',
            null,
            btn('state-on', 'Lüfter ist an', 'fan_state_on', v.power.state === 'an' ? '.ghost' : '', {
              disabled: busy || v.power.busy,
              title: 'Nur eine Angabe – es wird nichts gesendet',
            }),
            btn('state-off', 'Lüfter ist aus', 'fan_state_off', v.power.state === 'aus' ? '.ghost' : '', {
              disabled: busy || v.power.busy,
              title: 'Nur eine Angabe – es wird nichts gesendet',
            }),
          ),
        ];
        if (v.levelStarts !== null)
          sec.push(
            smartSwitch('levelstarts', 'levelStarts', v.levelStarts, {
              title: 'Stufentaste schaltet den Lüfter ein',
              sub: 'Probe: Lüfter aus, dann Stufe I drücken. Läuft er los, gehört der Schalter auf an.',
              on: 'Stufentasten schalten den Lüfter ein',
              off: 'Einschalten nur über Power',
            }),
          );
        if (v.autoPower !== null)
          sec.push(
            smartSwitch('autopower', 'autoPower', v.autoPower, {
              title: 'Lüfter selbst ein- und ausschalten',
              sub: v.levelStarts ? 'schaltet höchstens 4× pro Stunde aus' : 'höchstens 4× pro Stunde',
              on: 'Smart Auto schaltet den Lüfter selbst',
              off: 'Ein/Aus nur noch als Empfehlung',
            }),
          );
        out.push(h('section.cs-sec', null, h('h3', null, 'Ein und aus'), ...sec));
      }
      if (v.recommendation)
        out.push(
          h(
            'div.note',
            {data: {tone: 'info'}},
            h('span', null, v.recommendation.text),
            btn('reco', v.recommendation.label, v.recommendation.action, '.primary', {
              disabled: busy || !v.online,
              title: v.online ? undefined : RADIO_OFF,
            }),
          ),
        );
      // Automatik
      const auto = [];
      if (v.running)
        auto.push(
          btn(
            'auto-stop',
            v.mode === 'Simulation' ? 'Simulation stoppen' : 'Automatik stoppen',
            'auto_stop',
            '.lg.danger',
            {disabled: busy},
          ),
        );
      else {
        if (v.starts.length)
          auto.push(
            h(
              'div.btn-row',
              null,
              v.starts.map(s =>
                btn(s.action, s.label, s.action, s.primary ? '.lg.primary' : '.lg', {disabled: busy}),
              ),
            ),
          );
        if (v.startBlocked)
          auto.push(h('p.small.faint', null, `Start gerade nicht möglich: ${v.startBlocked}`));
        auto.push(
          btn('sim', 'Nur simulieren (sendet nichts)', 'simulation_start', '.ghost', {disabled: busy}),
        );
      }
      if (v.suppressed && !v.running)
        auto.push(h('p.small.faint', null, 'Selbststart pausiert bis Fahrtende'));
      if (v.autoArm !== null) {
        const sw = /** @type {HTMLInputElement} */ (
          h('input.switch', {type: 'checkbox', checked: v.autoArm, data: {k: 'autoarm'}})
        );
        sw.addEventListener('change', async () => {
          sw.disabled = true;
          if (!(await ctx.session.setAutoArm(sw.checked))) sw.checked = !sw.checked;
          sw.disabled = false;
        });
        auto.push(
          h(
            'label.row.setting',
            null,
            h(
              'span.row-main',
              null,
              h('span.row-title', null, 'Selbststart'),
              h('span.row-sub', null, 'beim Losfahren, Stopp nach 5 min Stillstand'),
            ),
            sw,
          ),
        );
      }
      out.push(h('section.cs-sec', null, h('h3', null, 'Automatik'), ...auto));
      // Algorithmus
      if (v.algorithm) {
        out.push(
          h(
            'section.cs-sec',
            null,
            h('h3', null, 'Regelung'),
            h(
              'div.seg',
              {attrs: {role: 'group', 'aria-label': 'Regelung'}},
              h(
                'button',
                {
                  type: 'button',
                  data: {k: 'alg-smart'},
                  disabled: busy || (!v.algorithm.canChoose && !v.algorithm.smart),
                  attrs: {'aria-pressed': String(v.algorithm.smart)},
                  onclick: () => !v.algorithm?.smart && ctx.session.fan('algorithm_smart'),
                },
                'Smart Auto',
              ),
              h(
                'button',
                {
                  type: 'button',
                  data: {k: 'alg-classic'},
                  disabled: busy || (!v.algorithm.canChoose && v.algorithm.smart),
                  attrs: {'aria-pressed': String(!v.algorithm.smart)},
                  onclick: () => v.algorithm?.smart && ctx.session.fan('algorithm_classic'),
                },
                'Klassisch',
              ),
            ),
            v.hint ? h('p.small.faint', null, v.hint) : null,
          ),
        );
      }
      if (inSheet)
        out.push(
          h(
            'a.row',
            {href: '#/settings/cooling', data: {k: 'more'}, onclick: () => ctx.sheet.close()},
            h(
              'span.row-main',
              null,
              h('span.row-title', null, 'Mehr zur Kühlung'),
              h('span.row-sub', null, 'Profil, Regler, Vorschläge'),
            ),
            icon('chevron'),
          ),
        );
      return out;
    });
  }
  render();
  const off = ctx.store.on(['live', 'state', 'busy'], render);
  return {status, sections, off};
}
