// @ts-check
// 4.0: Einstellungen → Regelung (#/settings/control): Modus, Regelkette mit Messbalken, Regelparameter
// (Schwellen je Eingang und Stufe, Anpassung, Zeiten) und Steuerprotokoll des Servers. Rechnung und Texte
// stehen in settings-control-model.js. Fire TV: Zahlen per −/+ statt Eingabefeld (die Pfeile bewegen weiter
// den Fokus), DOM nur bei Änderung, Fokus bleibt über data-k.
// Takt: Aufbau, Parameter und Protokoll bei „state“/„activity“; Kopf und Regelkette jede Sekunde („tick“),
// schreiben aber nur, was sich ändert – „state“ kommt nur bei bleibenden Änderungen, spätestens alle 15 s.
import {h, text, data, show, rebuild, swap} from '../../dom.js';
import {api, icon} from '../../ui.js';
import {section, status, button, kv, note} from './kit.js';
import {
  pageState,
  EMPTY_TEXT,
  controlGate,
  modeView,
  levelsOf,
  signalsOf,
  signalLabel,
  meterView,
  chainView,
  paramLayout,
  rangeText,
  inputValue,
  displayValue,
  applyEdit,
  pruneEdits,
  formStatus,
  planSave,
  saveMessage,
  carryEdits,
  carryMessage,
  savedValues,
  stepValue,
  atLimit,
  activityRows,
  ACTIVITY_EMPTY,
} from '../../settings-control-model.js';

/** @typedef {import('../../settings-control-model.js').ParamLayout} ParamLayout */
/** @typedef {import('../../settings-control-model.js').ParamField} ParamField */
/**
 * @typedef {object} FieldParts
 * @property {string} key
 * @property {import('../../../shared/settings.js').SettingSpec} spec
 * @property {HTMLInputElement} input
 * @property {HTMLElement} out Anzeige am Fernseher
 * @property {HTMLElement} dn
 * @property {HTMLElement} up
 * @property {HTMLElement} err
 * @property {HTMLElement} wrap
 */

/** Ungespeicherte Eingaben überleben das Verlassen der Seite (bis zum Neuladen). */
/** @type {{edits: Record<string, string>, layout: ParamLayout} | null} */
let draft = null;

const ADAPT_TITLE =
  'Puls zählt erst ab der eingestellten Fahrminute. Watt- und Puls-Schwellen verschieben sich je °C Abstand ' +
  'zur Bezugstemperatur: kälter höher, wärmer niedriger. 0 schaltet eine Anpassung ab.';
const SENT_TITLE =
  'Der Lüfter meldet seinen Zustand nicht zurück: Alle Stufen sind Sendeversuche oder Simulation.';

/**
 * CSS-Variable nur bei Änderung setzen (CSP: nur über setProperty).
 * @param {HTMLElement} node @param {string} name @param {string} value
 */
function setVar(node, name, value) {
  if (node.style.getPropertyValue(name) !== value) node.style.setProperty(name, value);
}
/**
 * Attribut nur bei Änderung setzen (null entfernt es).
 * @param {Element} node @param {string} name @param {string | null} value
 */
function attr(node, name, value) {
  if (value === null) {
    if (node.hasAttribute(name)) node.removeAttribute(name);
  } else if (node.getAttribute(name) !== value) node.setAttribute(name, value);
}

/**
 * @param {HTMLElement} host
 * @param {import('../../../app.js').Ctx} ctx
 */
export function mount(host, ctx) {
  const st = ctx.st;

  // ---------- Leerzustand (ohne Lüfter, ohne Steuerung, vor dem ersten Stand) ----------
  const emptyText = h('span');
  const empty = note(emptyText, 'info');
  const pageNode = h('div.ctl-page');
  pageNode.hidden = true;
  const root = h('div.ctl', null, empty, pageNode);
  let built = false;

  // ---------- Kopf: Modus, Sperre ----------
  const modeLabel = h('span', null, '—');
  const modePill = h('span.pill', {data: {tone: 'idle'}}, h('i.dot'), modeLabel);
  const lockText = h('span');
  const lockNote = note(lockText, 'warn');
  lockNote.hidden = true;
  const head = h(
    'div.ctl-head',
    null,
    h(
      'div.ctl-head-row',
      null,
      modePill,
      h('small.ctl-quiet', {attrs: {title: SENT_TITLE}}, 'Gesendet ist nicht bestätigt'),
    ),
    lockNote,
  );

  // ---------- Regelkette ----------
  const chainSec = section('Regelkette', {k: 'chain'});
  const smartLine = h('p.ctl-quiet');
  const meters = h('div.ctl-meters');
  /** @type {Map<string, {node: HTMLElement, value: HTMLElement, stage: HTMLElement, track: HTMLElement, mark: HTMLElement, key: string}>} */
  const meterParts = new Map();
  /** @type {Map<string, HTMLElement>} */
  const stepValues = new Map();
  const steps = h(
    'ol.ctl-chain',
    null,
    chainView(null, true).steps.map(s => {
      const value = h('strong.ctl-step-value', null, '—');
      stepValues.set(s.k, value);
      return h('li.ctl-step', {data: {step: s.k}}, h('span.ctl-step-label', null, s.label), value);
    }),
  );
  const sentLine = h('p.ctl-quiet');
  const failLine = h('p.ctl-quiet', {data: {tone: 'crit'}});
  const factValues = chainView(null, true).facts.map(() => h('span', null, '—'));
  chainSec.body.append(
    smartLine,
    meters,
    steps,
    sentLine,
    failLine,
    kv(chainView(null, true).facts.map(([k], i) => [k, factValues[i]])),
  );

  /** @param {string} sig */
  function meterNode(sig) {
    const value = h('b.ctl-meter-value.num', null, '—');
    const stage = h('span.ctl-meter-stage');
    const mark = h('i.ctl-mark');
    const track = h('div.ctl-track', {attrs: {'aria-hidden': 'true'}}, mark);
    const node = h(
      'div.ctl-meter',
      {data: {sig}, attrs: {role: 'group'}},
      h(
        'div.ctl-meter-head',
        null,
        h('span.ctl-meter-name', null, signalLabel(/** @type {any} */ (sig))),
        stage,
        value,
      ),
      track,
    );
    meterParts.set(sig, {node, value, stage, track, mark, key: ''});
    return node;
  }

  function renderHead() {
    const g = controlGate(st.snap, ctx.stale);
    const mv = modeView(st.snap?.control, Boolean(g.all));
    text(modeLabel, mv.text);
    data(modePill, 'tone', mv.tone);
    text(lockText, g.all ?? '');
    show(lockNote, Boolean(g.all));
  }

  function renderChain() {
    const c = st.snap?.control;
    const v = chainView(c, ctx.stale);
    for (const s of v.steps) text(stepValues.get(s.k) ?? null, s.value);
    text(sentLine, v.sent);
    show(sentLine, Boolean(v.sent));
    text(failLine, v.failed);
    show(failLine, Boolean(v.failed));
    text(smartLine, v.smart);
    show(smartLine, Boolean(v.smart));
    chainSec.meta(v.source);
    v.facts.forEach(([, val], i) => text(factValues[i], val));

    const levels = levelsOf(c),
      signals = signalsOf(c);
    rebuild(meters, signals.join(','), () => {
      meterParts.clear();
      return signals.length ? signals.map(meterNode) : h('p.ctl-quiet', null, 'Keine Eingänge');
    });
    const m = ctx.measurements();
    for (const sig of signals) {
      const p = meterParts.get(sig);
      if (!p) continue;
      const mv = meterView(sig, m, c, levels);
      text(p.value, mv.valueText);
      text(p.stage, mv.stage);
      data(p.node, 'ok', String(mv.ok));
      attr(p.node, 'aria-label', mv.aria);
      if (p.key !== mv.key) {
        p.key = mv.key;
        data(p.track, 'rows', String(Math.min(2, mv.ticks.length)));
        swap(
          p.track,
          mv.zones.map(z =>
            h('i.ctl-zone', {
              data: z.last ? {last: 'true'} : {},
              style: {'--x': z.x, '--w': z.w, '--o': z.o},
            }),
          ),
          mv.ticks.map(t =>
            h('span.ctl-tick', {data: {row: t.row, edge: t.edge || undefined}, style: {'--x': t.x}}, t.text),
          ),
          p.mark,
        );
      }
      show(p.mark, mv.mark !== null);
      if (mv.mark !== null) setVar(p.mark, '--x', String(mv.mark));
    }
  }

  // ---------- Regelparameter ----------
  const paramsSec = section('Regelparameter', {k: 'params'});
  const fieldsHost = h('div.ctl-fields');
  const summary = h('p.ctl-summary');
  const out = status();
  const discardBtn = button('Verwerfen', {cls: '.ghost', k: 'p-discard'});
  const saveBtn = button('Änderungen übernehmen', {icon: 'check', cls: '.primary', k: 'p-save'});
  saveBtn.type = 'submit';
  const form = h(
    'form.form.ctl-form',
    {attrs: {novalidate: ''}},
    fieldsHost,
    summary,
    h('div.btn-row.ctl-actions', null, discardBtn, saveBtn),
    out.node,
  );
  paramsSec.body.append(form);

  /** @type {Map<string, FieldParts>} */
  const fields = new Map();
  /** @type {ParamLayout | null} */
  let layout = null;
  /** @type {Record<string, string>} Eingaben, die vom gespeicherten Wert abweichen */
  let edits = {};
  /** @type {Record<string, any>} */
  let saved = {};
  /** @type {Record<string, {value: number, at: number}>} gerade gespeichert, Stand noch nicht da */
  let pending = {};
  let busy = false;

  /** @param {ParamField} f */
  function fieldNode(f) {
    const id = `ctl-${f.key}`;
    const spec = f.spec;
    const input = /** @type {HTMLInputElement} */ (
      h('input.input.num.ctl-in', {
        type: 'number',
        min: spec.min,
        max: spec.max,
        step: spec.step,
        data: {k: `p-${f.key}`, key: f.key},
        attrs: {
          id,
          inputmode: spec.step < 1 ? 'decimal' : 'numeric',
          'aria-label': f.aria,
          'aria-describedby': `${id}-r ${id}-e`,
        },
      })
    );
    const outEl = h('output.ctl-out.num', {attrs: {for: id}});
    /** @param {1 | -1} dir */
    const stepper = dir =>
      h(
        'button.btn.icon-btn.ctl-pm',
        {
          type: 'button',
          data: {k: `p-${f.key}-${dir > 0 ? 'up' : 'dn'}`, key: f.key, dir: String(dir)},
          attrs: {'aria-label': `${f.aria}: ${dir > 0 ? 'mehr' : 'weniger'}`},
        },
        icon(dir > 0 ? 'plus' : 'minus'),
      );
    const dn = stepper(-1),
      up = stepper(1);
    const err = h('small.field-err', {attrs: {id: `${id}-e`}});
    const wrap = h(
      'div.ctl-f',
      {data: {key: f.key}},
      h('label.ctl-f-label', {attrs: {for: id}}, f.label),
      h('div.ctl-f-ctl', null, dn, input, outEl, up),
      h('small.ctl-range', {attrs: {id: `${id}-r`}}, rangeText(spec)),
      err,
    );
    fields.set(f.key, {key: f.key, spec, input, out: outEl, dn, up, err, wrap});
    return wrap;
  }

  /** @param {ParamLayout} lay */
  function buildFields(lay) {
    fields.clear();
    const parts = [];
    if (lay.rows.length) {
      const thr = h(
        'div.ctl-thr',
        {style: {'--cols': lay.columns.length}},
        h(
          'div.ctl-phead',
          {attrs: {'aria-hidden': 'true'}},
          h('span', null, 'Eingang'),
          lay.columns.map(c => h('span', null, c)),
        ),
        lay.rows.map(r =>
          h(
            'div.ctl-sig',
            {attrs: {role: 'group', 'aria-labelledby': `ctl-sig-${r.key}`}},
            h('div.ctl-sig-name', {attrs: {id: `ctl-sig-${r.key}`}}, r.label, h('small', null, ` ${r.unit}`)),
            r.fields.map(fieldNode),
          ),
        ),
      );
      parts.push(thr);
    } else
      parts.push(
        h(
          'p.ctl-quiet',
          null,
          lay.levels.length < 2 ? 'Nur eine Stufe – keine Schwellen' : 'Keine Eingänge – keine Schwellen',
        ),
      );
    if (lay.adapt.length)
      parts.push(
        h('h3.ctl-sub', {attrs: {title: ADAPT_TITLE}}, 'Anpassung an Körper und Raum'),
        h('div.ctl-card', null, lay.adapt.map(fieldNode)),
      );
    parts.push(h('h3.ctl-sub', null, 'Zeiten'), h('div.ctl-card', null, lay.timing.map(fieldNode)));
    return parts;
  }

  /** @param {string} msg @param {'' | 'ok' | 'warn' | 'crit'} tone @param {string[]} [dropped] */
  function report(msg, tone, dropped = []) {
    out.set(msg, tone);
    if (dropped.length) ctx.session.log(`Regelparameter: ${msg}`, 'warn');
  }

  function renderParams() {
    if (!built) return;
    const c = st.snap?.control;
    const lay = paramLayout(c);
    const merged = savedValues(c?.settings, pending, Date.now());
    pending = merged.pending;
    saved = merged.values;
    if (!layout || lay.key !== layout.key) {
      // Neuaufbau (Stufen oder Eingänge geändert, erster Aufbau, Rückkehr mit Entwurf): noch gültige Eingaben
      // bleiben, verworfene werden gemeldet – nie still.
      const from = layout
        ? {edits, layout, why: 'Stufen oder Eingänge geändert'}
        : draft
          ? {...draft, why: 'Eingaben von vorhin'}
          : null;
      draft = null;
      if (from) {
        const r = carryEdits(from.edits, from.layout, lay, saved);
        edits = r.edits;
        const msg = carryMessage(r, from.why);
        if (msg)
          report(
            msg.text,
            msg.tone,
            r.dropped.map(d => d.key),
          );
      }
      layout = lay;
      rebuild(fieldsHost, lay.key, () => buildFields(lay));
      for (const [k, raw] of Object.entries(edits)) {
        const f = fields.get(k);
        if (f) f.input.value = raw;
      }
    }
    edits = pruneEdits(edits, saved);
    const g = controlGate(st.snap, ctx.stale);
    const fs = formStatus(edits, saved, layout, {busy, lock: g.all});
    const active = document.activeElement;
    for (const f of fields.values()) {
      const dirty = f.key in edits;
      // Nie überschreiben, solange das Feld Fokus hat oder geändert ist.
      if (!dirty && active !== f.input) {
        const v = inputValue(saved[f.key]);
        if (f.input.value !== v) f.input.value = v;
      }
      text(f.out, displayValue(f.input.value, f.spec));
      data(f.wrap, 'dirty', dirty ? 'true' : null);
      const msg = fs.errors[f.key] ?? (fs.chain?.keys.includes(f.key) ? fs.chain.error : null);
      text(f.err, msg ?? '');
      attr(f.input, 'aria-invalid', msg ? 'true' : null);
      data(f.wrap, 'invalid', msg ? 'true' : null);
      attr(f.dn, 'aria-disabled', atLimit(f.input.value, -1, f.spec) ? 'true' : null);
      attr(f.up, 'aria-disabled', atLimit(f.input.value, 1, f.spec) ? 'true' : null);
    }
    // aria-disabled statt disabled: der Knopf bleibt fokussierbar (Steuerkreuz verliert den Fokus nicht).
    attr(saveBtn, 'aria-disabled', fs.canSave ? null : 'true');
    attr(discardBtn, 'aria-disabled', fs.canDiscard ? null : 'true');
    const hint = fs.dirty.length && !fs.canSave && !busy ? fs.reason : '';
    text(summary, [fs.summary, hint].filter(Boolean).join(' · '));
    data(summary, 'tone', hint ? 'warn' : null);
    paramsSec.meta(g.all ? 'Gesperrt: keine Steuerdaten' : 'Gilt sofort, auch bei laufender Automatik');
  }

  /** @param {string} key @param {string} raw */
  function onEdit(key, raw) {
    if (!layout) return;
    edits = applyEdit(edits, key, raw, saved[key]);
    renderParams();
  }

  form.addEventListener('input', e => {
    const t = /** @type {HTMLElement} */ (e.target);
    if (t instanceof HTMLInputElement && t.dataset.key) onEdit(t.dataset.key, t.value);
  });
  form.addEventListener('click', e => {
    const b = /** @type {HTMLElement} */ (e.target).closest?.('.ctl-pm');
    if (!(b instanceof HTMLElement) || !b.dataset.key || b.getAttribute('aria-disabled') === 'true') return;
    const f = fields.get(b.dataset.key);
    if (!f) return;
    const raw = stepValue(f.input.value, b.dataset.dir === '1' ? 1 : -1, f.spec, saved[f.key]);
    f.input.value = raw;
    onEdit(f.key, raw);
  });
  // Feld verlassen: unveränderte Felder holen den gespeicherten Wert nach.
  form.addEventListener('focusout', () => setTimeout(renderParams, 0));
  discardBtn.addEventListener('click', () => {
    if (busy || !Object.keys(edits).length) return;
    edits = {};
    for (const f of fields.values()) f.input.value = inputValue(saved[f.key]);
    out.set('Änderungen verworfen', '');
    renderParams();
  });
  form.addEventListener('submit', e => {
    e.preventDefault();
    void save();
  });

  async function save() {
    if (!layout || busy) return;
    const g = controlGate(st.snap, ctx.stale);
    const fs = formStatus(edits, saved, layout, {busy, lock: g.all});
    if (!fs.canSave) {
      if (fs.dirty.length) out.set(fs.reason, 'warn');
      const first = fs.dirty.find(k => fs.errors[k]) ?? fs.chain?.keys[0];
      if (first) focusField(first);
      return;
    }
    const plan = planSave(edits, saved, layout);
    if ('error' in plan) {
      out.set(plan.error, 'crit');
      if (plan.keys[0]) focusField(plan.keys[0]);
      return;
    }
    busy = true;
    renderParams();
    /** @type {string[]} */
    const done = [];
    /** @type {string | null} */
    let failed = null;
    let error = '';
    // Einzeln nacheinander, in der Reihenfolge aus orderSettingWrites (jeder Zwischenschritt bleibt gültig).
    for (const key of plan.order) {
      out.set(`Speichere ${plan.names[key] ?? key} …`);
      try {
        await api.post('/api/settings', {key, value: plan.changes[key]});
      } catch (e) {
        failed = key;
        error = e instanceof Error ? e.message : String(e);
        break;
      }
      done.push(key);
      pending[key] = {value: plan.changes[key], at: Date.now()};
      // Während des Speicherns weiter getippt: die neuere Eingabe bleibt.
      if (edits[key] === plan.raws[key]) {
        const rest = {...edits};
        delete rest[key];
        edits = rest;
      }
    }
    busy = false;
    const msg = saveMessage(done, failed, error, plan);
    out.set(msg.text, msg.tone);
    if (done.length) ctx.session.log(`Regelparameter geändert: ${msg.list}`, 'ok');
    if (failed) ctx.session.log(`Regelparameter nicht gespeichert: ${error}`, 'crit');
    renderParams();
    ctx.session.refreshActivity();
  }

  /** @param {string} key */
  function focusField(key) {
    const f = fields.get(key);
    if (!f) return;
    // Am Fernseher ist das Eingabefeld ausgeblendet: dann auf „−“.
    (f.input.offsetParent ? f.input : f.dn).focus();
  }

  // ---------- Steuerprotokoll ----------
  const logSec = section('Steuerprotokoll', {meta: 'seit Serverstart', k: 'log'});
  const logList = h('ol.set-events.ctl-log');
  logSec.body.append(logList);

  function renderLog() {
    if (!built) return;
    const rows = activityRows(st.activity, {levels: layout?.levels ?? null, specs: layout?.specs ?? null});
    rebuild(logList, JSON.stringify(rows), () =>
      rows.length
        ? rows.map(r =>
            h(
              'li',
              {data: r.tone ? {tone: r.tone} : {}},
              h('time.num', null, r.time),
              h(
                'div.ctl-log-main',
                null,
                h('span', null, r.label),
                r.status ? h('small.ctl-log-status', null, r.status) : null,
              ),
            ),
          )
        : h('li.empty', null, ACTIVITY_EMPTY),
    );
  }

  pageNode.append(head, chainSec.node, paramsSec.node, logSec.node);

  // ---------- Aufbau und Takt ----------
  /** Seite bauen, sobald es Steuerdaten gibt; einmal gebaut, bleibt sie (Sperre statt Leerzustand). */
  function ensure() {
    if (built) return true;
    const s = pageState(st.snap);
    if (s !== 'page') {
      text(emptyText, EMPTY_TEXT[s]);
      return false;
    }
    built = true;
    empty.hidden = true;
    pageNode.hidden = false;
    return true;
  }
  function renderAll() {
    if (!ensure()) return;
    renderHead();
    renderChain();
    renderParams();
    renderLog();
  }
  let lastStale = ctx.stale;
  function onTick() {
    if (!built) {
      renderAll();
      return;
    }
    renderHead();
    renderChain();
    if (ctx.stale !== lastStale) {
      lastStale = ctx.stale;
      renderParams();
    }
  }

  host.append(root);
  renderAll();
  ctx.session.refreshActivity();
  const offs = [
    ctx.store.on(['state'], renderAll),
    ctx.store.on(['activity'], renderLog),
    ctx.store.on(['tick'], onTick),
  ];
  return {
    unmount() {
      for (const off of offs) off();
      // Ungespeicherte Eingaben merken: beim nächsten Öffnen wieder da (und gemeldet).
      draft = layout && Object.keys(edits).length ? {edits, layout} : null;
    },
  };
}
