// @ts-check
// Bounded in-memory training preview. No database/files and no unbounded growth.
export class RecentHistory {
  constructor({limit = 450} = {}) {
    this.limit = limit;
    this.points = [];
  }
  push(snapshot) {
    const m = snapshot.measurements;
    this.points.push({
      at: snapshot.timestamp,
      power: m.power.value,
      avg15: m.avg15.value,
      heartRate: m.heartRate.value,
      temperature: m.temperature.value,
      cadence: m.cadence.value,
      humidity: m.humidity.value,
      speed: m.speed.value,
      avg3: m.avg3.value,
      avg30: m.avg30.value,
    });
    if (this.points.length > this.limit) this.points.splice(0, this.points.length - this.limit);
  }
  list(minutes = 15, now = Date.now()) {
    const start = now - minutes * 60_000;
    return this.points.filter(x => Date.parse(x.at) >= start);
  }
}
