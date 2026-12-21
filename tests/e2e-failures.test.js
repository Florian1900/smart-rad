// Ausfälle in der Hütte, Ende zu Ende mit dem echten Server und zwei simulierten ESP32:
// Jeder Ausfall wird erkannt, angezeigt und sicher behandelt – und nach der Rückkehr geht es weiter.
import test from 'node:test';
import assert from 'node:assert/strict';
import {startRig, until} from './helpers/harness.mjs';

test(
  'Ausfälle: KICKR aus, Pulsgurt weg, Funkstation weg, Sensorstation-Neustart, ESP schweigt',
  {timeout: 120000},
  async () => {
    const rig = await startRig({env: {ESP_WATCHDOG_SECONDS: '5'}});
    try {
      await rig.start();
      await rig.login();
      await until(() => rig.status().then(s => s.readiness.rule.ok), 10000, 'Daten fließen');

      // KICKR aus / Schlafmodus: in höchstens 7 s nicht mehr live, Grund wird genannt.
      rig.sim.kickr = false;
      const t0 = Date.now();
      const off = await until(
        () => rig.status().then(s => (!s.readiness.kickr.ok ? s : null)),
        8000,
        'KICKR aus',
      );
      assert.ok(Date.now() - t0 <= 8000);
      assert.match(off.readiness.kickr.reason, /nicht per Bluetooth|keine Daten/);
      assert.equal(off.devices.kickr.fresh, false);
      assert.equal(off.readiness.rule.ok, true, 'Puls trägt die Regel weiter');
      rig.sim.kickr = true;
      await until(() => rig.status().then(s => s.readiness.kickr.ok), 8000, 'KICKR wieder da');

      // Pulsgurt weg: Puls „Kein gültiges Pulssignal“, die Regel läuft mit Leistung weiter.
      rig.sim.pulse = false;
      const noHr = await until(
        () => rig.status().then(s => (!s.readiness.heartRate.ok ? s : null)),
        8000,
        'Puls weg',
      );
      assert.match(noHr.readiness.heartRate.reason, /Kein gültiges Pulssignal/);
      await until(() => rig.status().then(s => s.readiness.rule.ok), 20000, 'Regel mit Leistung');
      rig.sim.pulse = true;

      // Funkstation weg: Automatik zeigt den Grund, manuelle Tasten werden abgelehnt; nach der Rückkehr geht es weiter.
      assert.equal((await rig.post('/api/action', {action: 'auto_start', confirm: 'FAN_ON'})).status, 202);
      await rig.fan.offline();
      const fanGone = await until(
        () => rig.status().then(s => (!s.links.fan.connected ? s : null)),
        8000,
        'Funkstation weg',
      );
      assert.ok(fanGone.links.fan.error);
      assert.equal(fanGone.control.commandsEnabled, false);
      const refused = await rig.post('/api/action', {action: 'manual_2'});
      assert.equal(refused.status, 409);
      assert.match((await refused.json()).error, /Funkstation nicht erreichbar/);
      await rig.fan.online();
      await until(() => rig.status().then(s => s.links.fan.connected), 20000, 'Funkstation wieder da');
      const presses = rig.fan.presses.length;
      assert.equal((await rig.post('/api/action', {action: 'manual_3'})).status, 202);
      assert.equal(rig.fan.presses.length, presses + 1);
      assert.equal(rig.fan.presses.at(-1), 'Stufe III');
      const status = await rig.status();
      assert.equal(
        status.control.mode,
        'Automatik',
        'Stufe von Hand gilt 10 min, Smart Auto läuft weiter (4.5)',
      );
      assert.equal(status.control.smart.fanPower, 'an', 'eine gesendete Stufe schaltet den Lüfter ein');

      // Sensorstation startet neu: Neustart gezählt, Verbindung kommt von selbst wieder, Daten fließen.
      rig.sim.uptime = 0;
      rig.sensor.reboot('Laufzeit');
      await until(
        () => rig.status().then(s => s.devices.sensorstation.restarts === 1),
        20000,
        'Neustart erkannt',
      );
      await until(
        () => rig.status().then(s => s.links.sensor.connected && s.readiness.rule.ok),
        20000,
        'wieder live',
      );

      // ESP schweigt (Verbindung offen, keine Daten, kein Ping): Watchdog trennt, Neuverbindung danach.
      rig.sensor.silent = true;
      const silent = await until(
        () => rig.status().then(s => (!s.links.sensor.connected ? s : null)),
        12000,
        'Watchdog',
      );
      assert.match(silent.links.sensor.error, /Zeitüberschreitung/);
      assert.equal(silent.readiness.kickr.ok, false);
      rig.sensor.silent = false;
      await until(
        () => rig.status().then(s => s.links.sensor.connected && s.readiness.kickr.ok),
        30000,
        'zurück',
      );
    } catch (e) {
      console.error('SERVER LOG:\n' + rig.log);
      throw e;
    } finally {
      await rig.stop();
    }
  },
);

test('falsches ESP-Passwort: klare Meldung, kein Dauerfeuer an Anfragen', {timeout: 30000}, async () => {
  const rig = await startRig({sensorPassword: 'anderes'});
  try {
    await rig.start();
    await rig.login();
    const s = await until(
      () => rig.status().then(x => (x.links.sensor.error ? x : null)),
      8000,
      'Fehlermeldung',
    );
    assert.equal(s.links.sensor.connected, false);
    assert.match(s.links.sensor.error, /Passwort falsch/);
    const before = rig.sensor.requests;
    await new Promise(r => setTimeout(r, 6000));
    // Zurückhaltung: 1 s, 2 s, 4 s … zwischen den Versuchen (je Versuch 2 Anfragen wegen Digest).
    assert.ok(
      rig.sensor.requests - before <= 8,
      `höchstens wenige Versuche, waren ${rig.sensor.requests - before}`,
    );
    assert.equal(s.readiness.rule.ok, false);
    assert.match(s.readiness.kickr.reason, /Sensorstation nicht erreichbar \(Passwort falsch\)/);
  } catch (e) {
    console.error('SERVER LOG:\n' + rig.log);
    throw e;
  } finally {
    await rig.stop();
  }
});
