// @ts-check
// 4.0: Einstellungen → Kühlung. Oben dieselben Bedienelemente wie im Kühlung-Blatt (Stufe, Ein/Aus, Automatik,
// Regelung), darunter Smart Auto im Detail: Kühlbedarf und Fakten, Komfort und Boost, was aus „zu kalt/zu warm“
// gelernt ist (4.5), Profil, persönlicher Regler, Vorschläge, Rückgängig und der Verlauf der Einstellungen. Regelparameter und Steuerprotokoll: Seite „Regelung“.
// Rückmeldungen: Erfolg als Meldung (Toast), Fehler zusätzlich direkt am Block – eine Statuszeile ganz unten
// wäre auf dem Handy außer Sicht.
import {h, text, data, show, rebuild} from '../../dom.js';
import {api, confirmDialog, icon} from '../../ui.js';
import {smartPanelView, hardwareOf} from '../../core.js';
import {radioBlocked} from '../../model.js';
import {coolControls, lockRadio} from '../parts.js';
import {
  biasLabel,
  clampBias,
  smartHistoryRows,
  comfortAction,
  learnedRows,
  blockFeedback,
  BIAS_LIMIT,
} from '../../settings-model.js';
import {section, status, button, run, segmented, kv, note} from './kit.js';

const COMFORT = /** @type {const} */ ([
  ['comfort_cold', 'Zu kalt', 'cold'],
  ['comfort_ok', 'Passt', 'check'],
  ['comfort_warm', 'Zu warm', 'warm'],
]);

/**
 * @param {HTMLElement} host
 * @param {import('../../../app.js').Ctx} ctx
 */
export function mount(host, ctx) {
  if (ctx.st.snap?.control) return build(host, ctx);
  // Noch keine Steuerdaten: Hinweis, und sobald sie da sind, die Seite aufbauen.
  host.append(
    note(
      ctx.st.snap
        ? 'Keine Lüftersteuerung eingerichtet. Lüfter und Funkstation werden in config.json eingetragen (siehe docs/BETRIEB.md).'
        : 'Noch keine Live-Daten – einen Moment.',
      'info',
    ),
  );
  /** @type {{unmount: () => void} | null} */
  let inner = null;
  const off = ctx.store.on(['state'], () => {
    if (inner || !ctx.st.snap?.control) return;
    off();
    host.replaceChildren();
    inner = build(host, ctx);
  });
  return {
    unmount() {
      off();
      inner?.unmount();
    },
  };
}

/**
 * @param {HTMLElement} host
 * @param {import('../../../app.js').Ctx} ctx
 */
function build(host, ctx) {
  const st = ctx.st;
  /** Rückmeldung für einen Block (siehe blockFeedback): die Zeile am Block ist nur bei Fehlern sichtbar. */
  function feedback() {
    const line = status();
    line.node.hidden = true;
    return {
      node: line.node,
      /** @param {string} msg @param {'' | 'ok' | 'warn' | 'crit'} [tone] */
      set(msg, tone = '') {
        const f = blockFeedback(msg, tone);
        line.set(f.line, f.lineTone);
        show(line.node, Boolean(f.line));
        ctx.toast(f.toast, f.toastTone);
      },
    };
  }

  // ---------- Jetzt: wie im Kühlung-Blatt ----------
  const now = section('Jetzt');
  const controls = coolControls(ctx);
  now.body.append(controls.status, controls.sections);

  // ---------- Smart Auto ----------
  const smartSec = section('Smart Auto');
  const badge = h('span.pill');
  const demand = h('span.metric-value.num', null, '—');
  const fill = h('span');
  const demandBar = h('span.bar', {attrs: {'aria-hidden': 'true'}}, fill);
  const reason = h('p.set-text');
  const reco = h('div.note', {data: {tone: 'info'}, hidden: true});
  const facts = h('div');
  const comfortRow = h('div.btn-row.cool-comfort');
  /** @type {Record<string, HTMLButtonElement>} */
  const comfortBtns = {};
  for (const [a, label, ic] of COMFORT) {
    comfortBtns[a] = button(label, {icon: ic, cls: '.lg', k: a, onclick: () => ctx.session.fan(a)});
    comfortRow.append(comfortBtns[a]);
  }
  const boostBtn = button('Boost 2 min', {
    icon: 'bolt',
    cls: '.lg.warn',
    k: 'boost',
    onclick: () => ctx.session.fan('boost_start'),
  });
  const boostStop = button('Boost abbrechen', {
    icon: 'close',
    cls: '.lg',
    k: 'boost-stop',
    onclick: () => ctx.session.fan('boost_stop'),
  });
  comfortRow.append(boostBtn, boostStop);
  smartSec.body.append(
    h(
      'div.cool-head',
      null,
      h('div.metric', null, h('span.metric-label', null, 'Kühlbedarf'), demand),
      badge,
    ),
    demandBar,
    reason,
    reco,
    facts,
    comfortRow,
  );

  // ---------- Gelernt (4.5) ----------
  const learnSec = section('Gelernt');
  const learnOut = feedback();
  const learnSwitch = /** @type {HTMLInputElement} */ (
    h('input.switch', {type: 'checkbox', data: {k: 'learn'}})
  );
  const forgetLast = button('Letzte vergessen', {k: 'forget-last'});
  const forgetAll = button('Alles vergessen', {k: 'forget-all'});
  const learnFacts = h('div');
  learnSwitch.addEventListener('change', () =>
    run([learnSwitch, forgetLast, forgetAll], learnOut, async () => {
      const on = learnSwitch.checked;
      try {
        await api.post('/api/control/smart', {learn: on});
      } catch (e) {
        learnSwitch.checked = !on;
        throw e;
      }
      learnOut.set(on ? 'Lernen an' : 'Lernen aus – Gelerntes ruht', 'ok');
      await ctx.session.refreshSmart();
    }),
  );
  /** @param {'last' | 'all'} what */
  const forget = what =>
    run([learnSwitch, forgetLast, forgetAll], learnOut, async () => {
      const r = await api.post('/api/smart/forget', {what});
      learnOut.set(r.message, 'ok');
      ctx.session.log(`Smart Auto: ${r.message}`, 'ok');
      await ctx.session.refreshSmart();
    });
  forgetLast.addEventListener('click', () => forget('last'));
  forgetAll.addEventListener('click', async () => {
    const ok = await confirmDialog({
      title: 'Alles Gelernte vergessen?',
      confirmLabel: 'Vergessen',
      body: ['Smart Auto beginnt wieder ohne deine Rückmeldungen. Das lässt sich nicht rückgängig machen.'],
    });
    if (ok) await forget('all');
  });
  learnSec.body.append(
    h(
      'label.row.setting',
      null,
      h(
        'span.row-main',
        null,
        h('span.row-title', null, 'Aus „Zu kalt“ und „Zu warm“ lernen'),
        h('span.row-sub', null, 'gilt für ähnliche Temperatur und Belastung'),
      ),
      learnSwitch,
    ),
    learnFacts,
    h('div.btn-row', null, forgetLast, forgetAll),
    learnOut.node,
  );

  // ---------- Profil ----------
  const profSec = section('Profil');
  const profHost = h('div');
  const profText = h('p.set-text');
  const profOut = feedback();
  profSec.body.append(profHost, profOut.node, profText);
  /** @type {ReturnType<typeof segmented> | null} */
  let profSeg = null;
  let profKey = '';

  // ---------- Persönlicher Regler ----------
  const biasSec = section('Persönlicher Regler', {meta: 'minus = weniger Wind'});
  let bias = 0;
  let biasDirty = false;
  const biasValue = h('output.cool-bias.num', null, '0');
  const minus = button('', {
    icon: 'minus',
    cls: '.lg.icon-btn',
    k: 'bias-minus',
    onclick: () => setBias(bias - 1),
  });
  const plus = button('', {
    icon: 'plus',
    cls: '.lg.icon-btn',
    k: 'bias-plus',
    onclick: () => setBias(bias + 1),
  });
  minus.setAttribute('aria-label', 'Weniger Wind');
  plus.setAttribute('aria-label', 'Mehr Wind');
  const biasSave = button('Speichern', {cls: '.primary', k: 'bias-save'});
  biasSave.disabled = true;
  const biasOut = feedback();
  biasSave.addEventListener('click', () =>
    run([biasSave, minus, plus], biasOut, async () => {
      await api.post('/api/control/smart', {personalBias: bias});
      biasDirty = false;
      biasOut.set(`Persönlicher Regler gespeichert: ${biasLabel(bias)}`, 'ok');
      ctx.session.log(`Persönlicher Regler: ${biasLabel(bias)}`, 'ok');
      await ctx.session.refreshSmart();
    }),
  );
  biasSec.body.append(h('div.cool-bias-row', null, minus, biasValue, plus, biasSave), biasOut.node);
  /** @param {number} v */
  function setBias(v) {
    bias = clampBias(v);
    biasDirty = true;
    text(biasValue, biasLabel(bias));
    biasSave.disabled = false;
    minus.disabled = bias <= -BIAS_LIMIT;
    plus.disabled = bias >= BIAS_LIMIT;
  }

  // ---------- Vorschläge und Verlauf ----------
  const sugSec = section('Vorschläge');
  const sugList = h('div.list');
  const sugOut = feedback();
  sugSec.body.append(sugList, sugOut.node);
  /** Vorschlagszeilen (gesperrt, solange übernommen oder rückgängig gemacht wird). */
  const sugButtons = () => /** @type {HTMLElement[]} */ ([...sugList.querySelectorAll('button')]);
  const undoBtn = button('Letzte Änderung rückgängig', {icon: 'back', k: 'undo'});
  const undoOut = feedback();
  undoBtn.addEventListener('click', () =>
    run([undoBtn, ...sugButtons()], undoOut, async () => {
      const r = await api.post('/api/smart/undo', {});
      undoOut.set(r.message ?? 'Rückgängig gemacht', 'ok');
      ctx.session.log(`Smart Auto: ${r.message ?? 'rückgängig'}`, 'ok');
      await ctx.session.refreshSmart();
    }),
  );
  const histList = h('ol.set-events');
  const hist = h(
    'details.more',
    null,
    h('summary', {data: {k: 'hist'}}, icon('chevron'), 'Verlauf der Einstellungen'),
    histList,
  );
  const histSec = section('Änderungen');
  histSec.body.append(h('div.btn-row', null, undoBtn), undoOut.node, hist);

  function renderSmart() {
    const c = ctx.stale ? null : st.snap?.control;
    const v = c ? smartPanelView(c) : null;
    show(smartSec.node, Boolean(v));
    if (!v || !c) return;
    text(badge, v.badge.text);
    data(badge, 'tone', v.badge.tone);
    text(demand, v.demand);
    show(demandBar, v.demand !== '—');
    fill.style.setProperty('--w', `${v.bar}%`);
    text(reason, v.reason);
    show(reco, Boolean(v.recommendation));
    rebuild(reco, JSON.stringify(v.recommendation), () =>
      v.recommendation
        ? [
            h('span', null, v.recommendation.text),
            button(v.recommendation.label, {
              cls: '.primary',
              k: 'reco',
              onclick: () => v.recommendation && ctx.session.fan(v.recommendation.action),
            }),
          ]
        : [],
    );
    rebuild(facts, JSON.stringify(v.facts), () => kv(v.facts));
    const running = c.mode !== 'Manuell';
    const busy = ctx.session.busy;
    for (const b of Object.values(comfortBtns)) b.disabled = busy || !running;
    show(boostBtn, !(v.boostLeft > 0));
    show(boostStop, v.boostLeft > 0);
    // Boost und Power senden sofort: ohne Funkstation gesperrt (Hinweis im title).
    lockRadio(boostBtn, busy || !running, radioBlocked('boost_start', st.snap));
    const recoBtn = /** @type {HTMLButtonElement | null} */ (reco.querySelector('button'));
    if (recoBtn && v.recommendation) lockRadio(recoBtn, busy, radioBlocked(v.recommendation.action, st.snap));
    boostStop.disabled = busy;
    if (v.boostLeft > 0)
      text(/** @type {Element} */ (boostStop.lastChild), `Boost abbrechen (${v.boostLeft} s)`);
    // Komfort zeigt, was gerade gilt
    const comfort = comfortAction(c.smart?.comfort?.label);
    for (const [a, b] of Object.entries(comfortBtns)) b.setAttribute('aria-pressed', String(comfort === a));
  }

  function renderInfo() {
    const info = st.smartInfo;
    show(profSec.node, Boolean(info));
    show(sugSec.node, Boolean(info));
    show(histSec.node, Boolean(info));
    const learned = info?.learned ?? null;
    show(learnSec.node, Boolean(learned));
    if (!info) return;
    if (learned) {
      learnSwitch.checked = learned.learn;
      forgetLast.disabled = forgetAll.disabled = !learned.count;
      const rows = learnedRows(learned);
      rebuild(learnFacts, JSON.stringify(rows), () =>
        rows.length
          ? kv(rows)
          : h('p.empty', null, 'Noch nichts – tippe beim Fahren „Zu kalt“ oder „Zu warm“.'),
      );
    }
    // Profil
    const key = JSON.stringify(info.profiles?.map((/** @type {any} */ p) => p.id));
    if (key !== profKey) {
      profKey = key;
      profSeg = segmented(
        'Profil',
        (info.profiles ?? []).map((/** @type {any} */ p) => ({value: p.id, label: p.label})),
        {
          value: info.profile,
          k: 'profile',
          onChange: async id => {
            profSeg?.disable(true);
            try {
              const r = await api.post('/api/smart/profile', {profile: id});
              const label = info.profiles.find((/** @type {any} */ p) => p.id === id)?.label ?? id;
              profOut.set(r.message ?? `Profil ${label} gewählt`, 'ok');
              ctx.session.log(`Smart-Auto-Profil: ${label}`, 'ok');
              await ctx.session.refreshSmart();
            } catch (e) {
              profOut.set(/** @type {Error} */ (e).message, 'crit');
            }
            profSeg?.disable(false);
          },
        },
      );
      profHost.replaceChildren(profSeg.node);
    }
    profSeg?.set(info.profile);
    text(profText, info.profiles?.find((/** @type {any} */ p) => p.id === info.profile)?.text ?? '');
    // Regler: nicht überschreiben, solange daran gedreht wird
    if (!biasDirty && Number.isFinite(info.personalBias)) {
      bias = clampBias(info.personalBias);
      text(biasValue, biasLabel(bias));
      biasSave.disabled = true;
      minus.disabled = bias <= -BIAS_LIMIT;
      plus.disabled = bias >= BIAS_LIMIT;
    }
    // Vorschläge
    const sugs = info.suggestions ?? [];
    rebuild(sugList, JSON.stringify(sugs.map((/** @type {any} */ s) => s.id)), () =>
      sugs.length
        ? sugs.map((/** @type {any} */ s) =>
            h(
              'button.row.set-link',
              {type: 'button', data: {k: `sug-${s.id}`}, onclick: () => applySuggestion(s)},
              icon('bolt'),
              h('span.row-main', null, h('span.row-title', null, s.title), h('span.row-sub', null, s.why)),
              h('span.row-end', null, 'Ansehen …'),
            ),
          )
        : h('p.empty', null, 'Noch keine'),
    );
    // Verlauf
    const rows = smartHistoryRows(info.history ?? []);
    undoBtn.disabled = !rows.length;
    rebuild(histList, JSON.stringify(rows), () =>
      rows.length
        ? rows.map(r => h('li', null, h('time.num', null, r.time), h('span', null, r.text)))
        : h('li.empty', null, 'Noch keine Änderungen.'),
    );
  }

  /** @param {any} s */
  async function applySuggestion(s) {
    const ok = await confirmDialog({
      title: `Vorschlag übernehmen: ${s.title}?`,
      confirmLabel: 'Übernehmen',
      body: [s.why, 'Wirkt ab sofort. Mit „Letzte Änderung rückgängig“ kommst du jederzeit zurück.'],
    });
    if (!ok) return;
    await run([undoBtn, ...sugButtons()], sugOut, async () => {
      const r = await api.post('/api/smart/suggestion', {id: s.id});
      sugOut.set(r.message ?? `Übernommen: ${s.title}`, 'ok');
      ctx.session.log(`Vorschlag übernommen: ${s.title}`, 'ok');
      await ctx.session.refreshSmart();
    });
  }

  const name = hardwareOf(st.snap).fan.name ?? 'Lüfter';
  now.meta(`${name} · gesendet, nicht bestätigt`);
  host.append(now.node, smartSec.node, learnSec.node, profSec.node, biasSec.node, sugSec.node, histSec.node);
  renderSmart();
  renderInfo();
  ctx.session.refreshSmart();
  const offs = [ctx.store.on(['live', 'state', 'busy'], renderSmart), ctx.store.on(['smart'], renderInfo)];
  return {
    unmount() {
      controls.off();
      for (const off of offs) off();
    },
  };
}
