// Server und Firmware müssen dieselben Entity-Namen verwenden: eine Umbenennung im YAML ließe Werte sonst
// still wegfallen (ESPHome-/events liefert dann einfach nichts mehr unter dem alten Namen).
// Gelesen werden nur die Geräte-YAMLs und Pakete – nie esphome/secrets.yaml.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, readdirSync} from 'node:fs';
import {join, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {SENSOR_ENTITIES, FAN_ENTITIES, FAN_BUTTONS} from '../src/devices.js';

const dir = join(dirname(fileURLToPath(import.meta.url)), '../esphome');
/** @param {string[]} files */
const namesIn = files =>
  new Set(
    files.flatMap(f =>
      [...readFileSync(join(dir, f), 'utf8').matchAll(/^\s*-?\s*name:\s*"?([^"\n#]+?)"?\s*(?:#.*)?$/gm)].map(
        m => m[1].trim(),
      ),
    ),
  );
const packages = readdirSync(join(dir, 'packages'))
  .filter(f => f.endsWith('.yaml'))
  .map(f => `packages/${f}`);

test('Firmware: jede Entität der Sensorstation, die der Server liest, gibt es im YAML', () => {
  const names = namesIn(['sensorstation.yaml', ...packages]);
  const missing = Object.values(SENSOR_ENTITIES)
    .map(e => e.name)
    .filter(n => !names.has(n));
  assert.deepEqual(missing, []);
});

test('Firmware: Entitäten und Tasten der Funkstation stimmen mit dem Server überein', () => {
  const names = namesIn(['funkstation.yaml']);
  const missing = [...Object.values(FAN_ENTITIES).map(e => e.name), ...Object.values(FAN_BUTTONS)].filter(
    n => !names.has(n),
  );
  assert.deepEqual(missing, []);
});
