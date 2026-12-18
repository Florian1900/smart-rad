// @ts-check
// 4.0: Athletenprofil – FTP, Gewicht, maximale Herzfrequenz; dazu die Leistungs- und HF-Zonen.
import {h, swap} from '../../dom.js';
import {api} from '../../ui.js';
import {num, zoneRanges, hrZoneRanges} from '../../core.js';
import {section, status, button, numberField, run} from './kit.js';
import {athleteErrors, powerZoneRows, hrZoneRows} from '../../settings-model.js';
import {ftpCard} from '../ftp.js';

/**
 * @param {HTMLElement} host
 * @param {import('../../../app.js').Ctx} ctx
 */
export function mount(host, ctx) {
  const st = ctx.st;
  const form = section('Profil');
  const ftp = numberField({label: 'FTP', unit: 'W', min: 70, max: 600, step: 1, k: 'ftp'});
  const weight = numberField({label: 'Gewicht', unit: 'kg', min: 30, max: 250, step: 0.1, k: 'weight'});
  const hrMax = numberField({
    label: 'Maximale Herzfrequenz',
    unit: 'bpm',
    min: 120,
    max: 230,
    step: 1,
    k: 'hrmax',
    optional: true,
  });
  hrMax.input.placeholder = 'optional';
  const out = status();
  const save = button('Speichern', {icon: 'check', cls: '.primary', k: 'save'});
  const formNode = h(
    'form.form',
    {attrs: {novalidate: ''}},
    h('div.form-grid', null, ftp.node, weight.node, hrMax.node),
    h('div.btn-row', null, save),
    out.node,
  );
  save.type = 'submit';
  // 4.2: Schätzung aus den Fahrten, Vorschlag und Verlauf
  const ftpInfo = ftpCard(ctx);
  form.body.append(ftpInfo.node, formNode);

  const zones = section('Leistungszonen');
  const zoneHost = h('div.table-wrap');
  zones.body.append(zoneHost);
  const hr = section('Herzfrequenzzonen');
  const hrHost = h('div');
  hr.body.append(hrHost);

  let filled = false;
  /** FTP, mit der das Formular gefüllt wurde (ändert sie sich woanders, z. B. per Vorschlag, neu füllen) */
  let filledFtp = /** @type {number | null} */ (null);
  function fill() {
    const a = st.athlete;
    if (!a) return;
    if (!filled) {
      filledFtp = a.ftp;
      ftp.set(a.ftp);
      weight.set(a.weightKg);
      hrMax.set(a.hrMax ?? null);
      filled = true;
    }
    swap(zoneHost, table(['Zone', '', 'Watt', 'W/kg'], powerZoneRows(zoneRanges(a.ftp), a.weightKg)));
    if (a.hrMax)
      swap(
        hrHost,
        h('div.table-wrap', null, table(['Zone', '', 'bpm', '% HFmax'], hrZoneRows(hrZoneRanges(a.hrMax)))),
      );
    else swap(hrHost, h('p.empty', null, 'HFmax eintragen'));
  }

  formNode.addEventListener('submit', async e => {
    e.preventDefault();
    const values = {ftp: ftp.value(), weightKg: weight.value(), hrMax: hrMax.value()};
    const errors = athleteErrors(values);
    ftp.invalid(errors.ftp ?? null);
    weight.invalid(errors.weightKg ?? null);
    hrMax.invalid(errors.hrMax ?? null);
    const first = Object.keys(errors)[0];
    if (first) {
      out.set('Bitte die markierten Felder prüfen.', 'crit');
      ({ftp, weightKg: weight, hrMax})[first].input.focus();
      return;
    }
    await run([save], out, async () => {
      const r = await api.post('/api/athlete', {
        ftp: values.ftp,
        weightKg: Math.round(Number(values.weightKg) * 10) / 10,
        hrMax: values.hrMax,
      });
      st.athlete = r.athlete;
      filled = false;
      fill();
      out.set(
        st.active
          ? 'Gespeichert. Die laufende Einheit behält ihre FTP; neue Einheiten nutzen das neue Profil.'
          : 'Profil gespeichert.',
        'ok',
      );
      ctx.session.log(
        `Athletenprofil: FTP ${r.athlete.ftp} W, ${num(r.athlete.weightKg, 1)} kg${r.athlete.hrMax ? `, HFmax ${r.athlete.hrMax} bpm` : ''}`,
        'ok',
      );
      ctx.store.emit('athlete');
      ctx.session.refreshFtp(true);
    });
  });

  fill();
  ftpInfo.render();
  const off = ctx.store.on(['athlete', 'ftp'], topics => {
    // Übernommener Vorschlag: nur das FTP-Feld nachziehen, ungespeicherte Eingaben bei Gewicht/HFmax bleiben
    if (filled && topics.has('athlete') && st.athlete && st.athlete.ftp !== filledFtp) {
      filledFtp = st.athlete.ftp;
      ftp.set(st.athlete.ftp);
    }
    fill();
    ftpInfo.render();
  });
  host.append(form.node, zones.node, hr.node);
  return {unmount: off};
}

/**
 * @param {string[]} head
 * @param {{z: number, label: string, cells: string[]}[]} rows
 */
function table(head, rows) {
  return h(
    'table.table',
    null,
    h(
      'thead',
      null,
      h(
        'tr',
        null,
        head.map(t => h('th', {attrs: {scope: 'col'}}, t)),
      ),
    ),
    h(
      'tbody',
      null,
      rows.map(r =>
        h(
          'tr',
          {data: {z: r.z}},
          h('td', null, h('span.set-zone', null, `Z${r.label}`)),
          r.cells.map(c => h('td', null, c)),
        ),
      ),
    ),
  );
}
