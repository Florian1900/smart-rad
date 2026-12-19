// @ts-check
// 4.0: Ansicht „Einstellungen“ (#/settings[/<seite>]).
//   Handy:            Liste der Seiten; eine Seite füllt den Bildschirm, „Zurück“ führt zur Liste.
//   Tablet, PC, TV:   Liste links, Seite rechts. Ohne Seite rechts der Überblick (Zugang, Version).
// Jede Seite ist ein eigenes Modul unter views/settings/ mit mount(host, ctx) → {unmount}.
import {h, text, data, show, swap} from '../dom.js';
import {icon} from '../ui.js';
import {hardwareOf, worstLevel, climateView, heaterView} from '../core.js';
import {fanLine} from '../model.js';
import * as cooling from './settings/cooling.js';
import * as control from './settings/control.js';
import * as climate from './settings/climate.js';
import * as devices from './settings/devices.js';
import * as problems from './settings/problems.js';
import * as athlete from './settings/athlete.js';
import * as heater from './settings/heater.js';
import * as connections from './settings/connections.js';
import * as display from './settings/display.js';
import * as backup from './settings/backup.js';
import * as log from './settings/log.js';
import * as access from './settings/access.js';

/** @typedef {import('../../app.js').Ctx} Ctx */
/** @typedef {{unmount?: () => void}} PageView */
/** @typedef {{mount: (host: HTMLElement, ctx: Ctx) => PageView | void}} PageModule */
/**
 * @typedef {object} Page
 * @property {string} id
 * @property {string} title
 * @property {string} icon
 * @property {PageModule} mod
 * @property {(ctx: Ctx) => string} summary Unterzeile in der Liste
 * @property {(ctx: Ctx) => boolean} [visible]
 */

const fanPresent = (/** @type {Ctx} */ ctx) =>
  Boolean(ctx.st.snap?.control) && hardwareOf(ctx.st.snap).fan.present;

/** @type {{group: string, pages: Page[]}[]} */
export const GROUPS = [
  {
    group: 'Lüfter',
    pages: [
      {
        id: 'cooling',
        title: 'Kühlung',
        icon: 'cooling',
        mod: cooling,
        visible: fanPresent,
        summary: ctx => fanLine(ctx.st.snap)?.text ?? 'Smart Auto, Profil, Komfort',
      },
      {
        id: 'control',
        title: 'Regelung',
        icon: 'edit',
        mod: control,
        visible: fanPresent,
        summary: () => 'Schwellen, Zeiten, Regelkette, Steuerprotokoll',
      },
    ],
  },
  {
    group: 'Raum und Geräte',
    pages: [
      {
        id: 'climate',
        title: 'Raumklima',
        icon: 'warm',
        mod: climate,
        visible: ctx => hardwareOf(ctx.st.snap).room.present,
        summary: ctx => {
          const v = ctx.st.snap?.climate ? climateView(ctx.st.snap.climate) : null;
          return v && v.room !== '—' && !ctx.stale
            ? `${v.room} °C · Abgleich und Kalibrierung`
            : 'Abgleich und Kalibrierung';
        },
      },
      {
        id: 'heater',
        title: 'Heizung',
        icon: 'bolt',
        mod: heater,
        summary: ctx => {
          const v = heaterView(ctx.st.snap?.training?.heater);
          return v ? `${v.name} · ${v.state}` : 'Hütte vorheizen mit einer Shelly-Steckdose';
        },
      },
      {
        id: 'devices',
        title: 'Geräte und Verbindungen',
        icon: 'system',
        mod: devices,
        summary: ctx => devicesSummary(ctx),
      },
      {
        id: 'problems',
        title: 'Probleme und Abhilfe',
        icon: 'alert',
        mod: problems,
        summary: ctx => {
          const n = ctx.issues().filter(i => i.level !== 'info').length;
          return n ? `${n} ${n === 1 ? 'Problem' : 'Probleme'}` : 'Keine Probleme erkannt';
        },
      },
    ],
  },
  {
    group: 'Du',
    pages: [
      {
        id: 'athlete',
        title: 'Athletenprofil',
        icon: 'ride',
        mod: athlete,
        summary: ctx => {
          const a = ctx.st.athlete;
          if (!a) return 'FTP, Gewicht, Puls';
          return [
            `FTP ${a.ftp} W`,
            `${String(a.weightKg).replace('.', ',')} kg`,
            a.hrMax ? `HFmax ${a.hrMax}` : null,
          ]
            .filter(Boolean)
            .join(' · ');
        },
      },
      {
        id: 'connections',
        title: 'Strava',
        icon: 'upload',
        mod: connections,
        summary: () => 'Fahrten per Knopf zu Strava hochladen',
      },
    ],
  },
  {
    group: 'App',
    pages: [
      {
        id: 'display',
        title: 'Anzeige',
        icon: 'tv',
        mod: display,
        summary: () => 'Datenfelder, Zeitfenster, Gerät',
      },
      {
        id: 'backup',
        title: 'Daten sichern',
        icon: 'download',
        mod: backup,
        summary: () => 'Einstellungen exportieren und importieren',
      },
      {
        id: 'log',
        title: 'Protokoll',
        icon: 'training',
        mod: log,
        summary: () => 'Ereignisse dieses Browsers',
      },
      {id: 'access', title: 'Zugang', icon: 'lock', mod: access, summary: ctx => versionText(ctx)},
    ],
  },
];
const PAGES = GROUPS.flatMap(g => g.pages);

/** @param {Ctx} ctx */
const versionText = ctx => {
  const v = ctx.st.snap?.version ?? ctx.st.version;
  return v ? `Sperren · Version ${v}` : 'Sperren und Abmelden';
};

/** @param {Ctx} ctx */
function devicesSummary(ctx) {
  const snap = ctx.st.snap;
  if (!snap || ctx.stale) return 'Keine aktuellen Daten';
  const l = snap.links ?? {};
  const hw = hardwareOf(snap);
  const parts = [];
  if (hw.room.present || hw.trainer.present || hw.heartRate.present)
    parts.push(l.sensor?.connected ? 'Sensorstation online' : 'Sensorstation getrennt');
  if (hw.fan.present) parts.push(l.fan?.connected ? 'Funkstation online' : 'Funkstation getrennt');
  return parts.join(' · ') || 'Verbindungen und Datenqualität';
}

/**
 * @param {HTMLElement} main
 * @param {Ctx} ctx
 * @param {import('../nav.js').Route} route
 */
export function mount(main, ctx, route) {
  const navList = h('nav.set-nav', {attrs: {'aria-label': 'Einstellungen'}});
  const pageHost = h('div.set-page');
  const root = h('div.set', null, navList, pageHost);
  main.append(root);

  /** @type {Map<string, {row: HTMLElement, sub: HTMLElement, page: Page}>} */
  const rows = new Map();
  for (const g of GROUPS) {
    const list = h('div.list');
    for (const page of g.pages) {
      const sub = h('span.row-sub');
      const row = h(
        'a.row.set-link',
        {href: `#/settings/${page.id}`, data: {k: `nav-${page.id}`, page: page.id}},
        icon(page.icon),
        h('span.row-main', null, h('span.row-title', null, page.title), sub),
        h('span.chev', null, icon('chevron')),
      );
      rows.set(page.id, {row, sub, page});
      list.append(row);
    }
    navList.append(
      h('section.set-group', {data: {group: g.group}}, h('h2.set-group-title', null, g.group), list),
    );
  }

  /** @type {{id: string | null, view: PageView | null} | null} */
  let current = null;

  /** @param {string | null} id */
  function open(id) {
    const page = id ? PAGES.find(p => p.id === id) : null;
    const key = page?.id ?? '';
    if (current && current.id === key) return;
    current?.view?.unmount?.();
    swap(pageHost);
    data(root, 'page', key || null);
    for (const {row, page: p} of rows.values()) {
      if (p.id === key) row.setAttribute('aria-current', 'page');
      else row.removeAttribute('aria-current');
    }
    if (id && !page) {
      // Unbekannte Seite: zurück zur Liste.
      ctx.nav.go('#/settings');
      return;
    }
    const body = h('div.set-content');
    if (page) {
      pageHost.append(
        h(
          'header.page-head.set-head',
          null,
          h(
            'a.btn.icon-btn.ghost.set-back',
            {href: '#/settings', data: {k: 'back'}, attrs: {'aria-label': 'Zurück zu den Einstellungen'}},
            icon('back'),
          ),
          h('h1', null, page.title),
        ),
      );
    } else {
      pageHost.append(h('header.page-head.set-head.set-head-home', null, h('h1', null, 'Einstellungen')));
    }
    pageHost.append(body);
    const mod = page ? page.mod : access;
    current = {id: key, view: mod.mount(body, ctx) || null};
  }

  function renderNav() {
    const issues = ctx.issues();
    const level = worstLevel(issues);
    for (const {row, sub, page} of rows.values()) {
      show(row, page.visible ? page.visible(ctx) : true);
      text(sub, page.summary(ctx));
      if (page.id === 'problems') data(row, 'tone', level && level !== 'info' ? level : null);
    }
  }

  open(route.param);
  renderNav();
  ctx.session.refreshAthlete();
  // Die Liste ändert sich selten; der volle Stand (state) und das Profil reichen, nicht jede Live-Sekunde.
  const off = ctx.store.on(['state', 'athlete', 'smart'], renderNav);

  return {
    /** @param {import('../nav.js').Route} r */
    update(r) {
      open(r.param);
      renderNav();
    },
    unmount() {
      off();
      current?.view?.unmount?.();
      current = null;
    },
  };
}
