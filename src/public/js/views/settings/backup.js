// @ts-check
// 4.0: Daten sichern – Einstellungen als Datei exportieren und wieder einspielen.
// Trainings selbst sichert der Server (tägliche Sicherung, siehe docs/BETRIEB.md); einzelne Einheiten
// lassen sich im Verlauf als TCX/CSV exportieren.
import {h} from '../../dom.js';
import {api, confirmDialog, icon} from '../../ui.js';
import {exportFileName, parseImport, importResult} from '../../settings-model.js';
import {section, status, button, run} from './kit.js';

/**
 * @param {HTMLElement} host
 * @param {import('../../../app.js').Ctx} ctx
 */
export function mount(host, ctx) {
  const sec = section('Einstellungen', {meta: 'Regelwerte, Smart Auto, Athletenprofil'});
  const out = status();
  const exportBtn = button('Exportieren', {icon: 'download', cls: '.primary', k: 'export'});
  exportBtn.addEventListener('click', () =>
    run([exportBtn], out, async () => {
      const data = await api.get('/api/settings/export');
      const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], {type: 'application/json'}));
      const a = h('a', {attrs: {href: url, download: exportFileName(data.exportedAt)}});
      document.body.append(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      out.set('Exportiert.', 'ok');
    }),
  );

  const file = /** @type {HTMLInputElement} */ (
    h('input.set-file', {
      type: 'file',
      accept: 'application/json,.json',
      data: {k: 'import-file'},
      attrs: {id: 'setImport'},
    })
  );
  const importLabel = h(
    'label.btn',
    {attrs: {for: 'setImport'}},
    icon('plus'),
    h('span', null, 'Importieren …'),
  );
  file.addEventListener('change', async () => {
    const f = file.files?.[0];
    file.value = '';
    if (!f) return;
    const parsed = parseImport(await f.text(), f.size);
    if (parsed.ok === false) {
      out.set(parsed.error, 'crit');
      return;
    }
    const ok = await confirmDialog({
      title: 'Einstellungen importieren?',
      tone: 'warn',
      confirmLabel: 'Importieren',
      body: [
        parsed.summary,
        'Überschreibt Regelwerte, Smart-Auto-Profil und Athletenprofil. Smart-Auto-Änderungen lassen sich unter Kühlung rückgängig machen.',
      ],
    });
    if (!ok) return;
    await run([exportBtn], out, async () => {
      const r = await api.post('/api/settings/import', {data: parsed.data, confirm: 'IMPORT'});
      const res = importResult(r);
      out.set(res.text, res.tone);
      ctx.session.log(`Einstellungen importiert: ${res.text}`, res.tone);
      ctx.session.refreshAthlete();
      ctx.session.refreshSmart();
    });
  });

  sec.body.append(h('div.btn-row', null, exportBtn, file, importLabel), out.node);

  const more = section('Trainings', {meta: 'täglich auf dem Server gesichert'});
  more.body.append(
    h(
      'div.btn-row',
      null,
      h(
        'a.btn',
        {href: '#/history', data: {k: 'history'}},
        icon('training'),
        h('span', null, 'Einheit als TCX/CSV'),
      ),
    ),
  );
  host.append(sec.node, more.node);
  return {unmount() {}};
}
