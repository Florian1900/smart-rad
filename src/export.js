// @ts-check
import {VERSION} from './version.js';

const [MAJOR, MINOR] = VERSION.split('.').map(Number);
// TCX export (Garmin Training Center v2) for upload to Strava, intervals.icu, TrainingPeaks & Co.
// Indoor ride without GPS: time, virtual distance, heart rate, cadence, speed and watts per sample.
const esc = s =>
  String(s).replace(
    /[<>&"']/g,
    c => ({'<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;'})[c],
  );
const iso = ms => new Date(ms).toISOString();
/** @type {(v: unknown) => v is number} */
const finite = v => Number.isFinite(v);

/** Yields the TCX document in chunks (stream-friendly). */
export function* workoutTcx(workout, points, analysis, {maxGapSeconds = 3} = {}) {
  const laps = workout.laps?.length
    ? workout.laps
    : [{number: 1, started_at: workout.started_at, ended_at: workout.ended_at}];
  const lapMetrics = analysis?.laps ?? [];
  const end = workout.ended_at ?? points.at(-1)?.at ?? workout.started_at;
  yield '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<TrainingCenterDatabase xmlns="http://www.garmin.com/xmlschemas/TrainingCenterDatabase/v2"' +
    ' xmlns:ns3="http://www.garmin.com/xmlschemas/ActivityExtension/v2"' +
    ' xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">\n' +
    `<Activities><Activity Sport="Biking"><Id>${iso(workout.started_at)}</Id>\n`;
  let distance = 0,
    prev = null,
    index = 0;
  const sorted = points.filter(p => finite(p?.at)).sort((a, b) => a.at - b.at);
  for (let li = 0; li < laps.length; li++) {
    const lap = laps[li],
      from = lap.started_at,
      to = lap.ended_at ?? end;
    const m = lapMetrics.find(x => x.number === lap.number)?.metrics ?? {};
    const seconds = Math.max(0, (to - from) / 1000);
    const lapStartDistance = distance;
    let track = '',
      maxHr = null;
    for (; index < sorted.length; index++) {
      const p = sorted[index];
      if (p.at > to && li < laps.length - 1) break;
      if (prev && finite(prev.speed) && finite(p.speed)) {
        const dt = (p.at - prev.at) / 1000;
        if (dt > 0 && dt <= maxGapSeconds) distance += ((prev.speed + p.speed) / 2 / 3.6) * dt;
      }
      prev = p;
      if (finite(p.heartRate)) maxHr = Math.max(maxHr ?? 0, p.heartRate);
      let tp = `<Trackpoint><Time>${iso(p.at)}</Time><DistanceMeters>${distance.toFixed(1)}</DistanceMeters>`;
      if (finite(p.heartRate)) tp += `<HeartRateBpm><Value>${Math.round(p.heartRate)}</Value></HeartRateBpm>`;
      if (finite(p.cadence)) tp += `<Cadence>${Math.min(254, Math.round(p.cadence))}</Cadence>`;
      if (finite(p.power) || finite(p.speed)) {
        tp += '<Extensions><ns3:TPX>';
        if (finite(p.speed)) tp += `<ns3:Speed>${(p.speed / 3.6).toFixed(3)}</ns3:Speed>`;
        if (finite(p.power)) tp += `<ns3:Watts>${Math.round(p.power)}</ns3:Watts>`;
        tp += '</ns3:TPX></Extensions>';
      }
      track += tp + '</Trackpoint>\n';
    }
    let head =
      `<Lap StartTime="${iso(from)}"><TotalTimeSeconds>${seconds.toFixed(1)}</TotalTimeSeconds>` +
      `<DistanceMeters>${(distance - lapStartDistance).toFixed(1)}</DistanceMeters>` +
      // Mechanical work in kJ is a common stand-in for kcal on the bike (~24 % efficiency).
      `<Calories>${finite(m.workKj) ? Math.round(m.workKj) : 0}</Calories>`;
    if (finite(m.avgHeartRate))
      head += `<AverageHeartRateBpm><Value>${Math.round(m.avgHeartRate)}</Value></AverageHeartRateBpm>`;
    if (finite(maxHr))
      head += `<MaximumHeartRateBpm><Value>${Math.round(maxHr)}</Value></MaximumHeartRateBpm>`;
    head += '<Intensity>Active</Intensity>';
    if (finite(m.avgCadence)) head += `<Cadence>${Math.min(254, Math.round(m.avgCadence))}</Cadence>`;
    head += '<TriggerMethod>Manual</TriggerMethod>\n<Track>\n';
    yield head +
      track +
      '</Track>' +
      (finite(m.avgPower)
        ? `<Extensions><ns3:LX><ns3:AvgWatts>${Math.round(m.avgPower)}</ns3:AvgWatts></ns3:LX></Extensions>`
        : '') +
      '</Lap>\n';
  }
  yield `<Notes>${esc(workout.title)}${workout.notes ? ' – ' + esc(workout.notes) : ''}</Notes>\n` +
    '<Creator xsi:type="Device_t"><Name>SMART RAD</Name><UnitId>0</UnitId><ProductID>0</ProductID>' +
    `<Version><VersionMajor>${MAJOR}</VersionMajor><VersionMinor>${MINOR}</VersionMinor></Version></Creator>\n` +
    '</Activity></Activities></TrainingCenterDatabase>\n';
}
