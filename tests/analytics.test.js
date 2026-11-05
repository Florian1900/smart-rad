import test from 'node:test';
import assert from 'node:assert/strict';
import {analyzeSamples, powerZone} from '../src/analytics.js';
const point = (at, power, heartRate = 120) => ({
  at,
  power,
  heartRate,
  cadence: 90,
  speed: 25,
  temperature: 20,
});
test('FTP zone boundaries and zero watts', () => {
  assert.equal(powerZone(0, 270), 1);
  assert.equal(powerZone(148.5, 270), 2);
  assert.equal(powerZone(202.5, 270), 3);
  assert.equal(powerZone(243, 270), 4);
  assert.equal(powerZone(283.5, 270), 5);
  assert.equal(powerZone(324, 270), 6);
  assert.equal(powerZone(405, 270), 7);
  assert.equal(powerZone(null, 270), null);
  assert.equal(powerZone(120, null), null);
});
test('zone time and kJ integrate valid segments only', () => {
  const pts = [point(0, 100), point(5000, 100), point(10000, 200), point(15000, 200)];
  const a = analyzeSamples(pts, {ftp: 270, weightKg: 80, startAt: 0, endAt: 15000});
  assert.equal(a.validPowerSeconds, 15);
  assert.equal(a.workKj, 2.3); // (100*5+150*5+200*5)/1000=2.25 -> 2.3
  assert.equal(a.zoneSeconds[0], 7.425);
  assert.equal(a.zoneSeconds[1], 7.575);
  assert.equal(a.coveragePercent, 100);
  assert.equal(a.avgWkg, 1.88);
});
test('gaps and missing power do not create invented energy/zone time', () => {
  const pts = [point(0, 200), point(5000, null), point(10000, 200), point(30000, 200), point(35000, 0)];
  const a = analyzeSamples(pts, {ftp: 250, startAt: 0, endAt: 35000});
  assert.equal(a.validPowerSeconds, 5);
  assert.equal(a.workKj, 0.5);
  assert.ok(Math.abs(a.zoneSeconds.reduce((x, y) => x + y, 0) - 5) < 1e-9);
  assert.ok(a.coveragePercent < 20);
});
test('do not invent power dependent analytics for historic rides without FTP', () => {
  const a = analyzeSamples([point(0, 180), point(5000, 180)], {startAt: 0, endAt: 5000});
  assert.equal(a.avgPctFtp, null);
  assert.equal(a.avgWkg, null);
  assert.deepEqual(a.zoneSeconds, [0, 0, 0, 0, 0, 0, 0]);
});
