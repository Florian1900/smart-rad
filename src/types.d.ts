// Gemeinsame Typen für die JSDoc-Typprüfung (tsc --noEmit). Zur Laufzeit wird diese Datei nicht geladen.

export type Clock = () => number;

/** Status eines Messwerts. Nur 'valid' darf als Live-Wert angezeigt oder für die Regel genutzt werden. */
export type MeasurementStatus = 'valid' | 'stale' | 'unavailable' | 'disconnected' | 'invalid';

export interface Measurement {
  value: number | null;
  unit: string;
  status: MeasurementStatus;
  source: 'ble' | 'esp' | 'smart-rad';
  updatedAt: string | null;
  ageSeconds: number | null;
  entityId: string;
}

export interface LinkStatus {
  label: string;
  host: string | null;
  connected: boolean;
  since: string | null;
  lastEventAt: string | null;
  /** Letzter Messwert (state-Ereignis); Pings zählen nicht. */
  lastStateAt?: string | null;
  error: string | null;
  /** Herkunft der Adresse: fest konfiguriert, mDNS oder zuletzt bekannt */
  addressSource?: string | null;
}

export interface Check {
  ok: boolean;
  reason: string;
  /** Gerät nicht eingerichtet (kein Fehler) */
  absent?: boolean;
}

export interface Readiness {
  kickr: Check;
  heartRate: Check;
  room: Check;
  fan: Check;
  rule: Check;
}

/** Ein state-Ereignis aus dem ESPHome-Webserver (/events). */
export interface EsphomeStateEvent {
  id?: string;
  name_id?: string;
  value?: number | boolean | string | null;
  state?: string;
  [key: string]: unknown;
}

export interface EntitySpec {
  domain: 'sensor' | 'binary_sensor' | 'text_sensor' | 'text';
  name: string;
}

export interface ControlView {
  mode: 'Manuell' | 'Automatik' | 'Simulation';
  autoArmed: boolean;
  phase: string;
  lastCommand: string | null;
  lastCommandTime: string | null;
  lastCommandOk: boolean | null;
  lastCommandError: string | null;
  lastAttempt: {label: string; at: string; ok: boolean; error: string | null} | null;
  settings: Record<string, number>;
  requestedLevel: string | null;
  hysteresisTarget: string | null;
  simulatedLevel: string | null;
  reason: string;
  dataStatus: string;
  ruleSource: string;
  dryRunStatus: string;
  commandsEnabled: boolean;
  canArm: Check;
  realFanLevelConfirmed: false;
  levels: string[];
  signals: ('power' | 'hr' | 'temp')[];
  powerButton: boolean;
  sentLevel?: string | null;
  simLevel?: string | null;
  shadowLevel?: string | null;
  algorithm?: string;
  demand?: number | null;
  smart?: unknown;
  recordLevel: string | null;
  /** Schwellen nach Raumtemperatur (Schlüssel wie settings: watt2, hr2 …). */
  effectiveThresholds: Record<string, number> | null;
  adaptation: {
    roomDelta: number | null;
    wattShift: number;
    hrShift: number;
    hrCounts: boolean;
    warmupLeftSeconds: number;
    activeSeconds: number;
  } | null;
}

export interface Snapshot {
  version: string;
  timestamp: string;
  links: {sensor: LinkStatus; fan: LinkStatus};
  devices: Record<string, any>;
  measurements: Record<string, Measurement>;
  hardware: Record<'trainer' | 'heartRate' | 'room' | 'fan', {present: boolean; name: string}>;
  readiness: Readiness;
  /** Was gerade nicht stimmt, mit Ursache und Abhilfe (wichtigstes zuerst). */
  diagnosis: import('./diagnosis.js').Problem[];
  control: ControlView | null;
}

/** Zeile der Tabelle workouts. */
export type WorkoutRow = {
  id: number;
  started_at: number;
  ended_at: number | null;
  title: string;
  notes: string;
  stop_reason: string | null;
  ftp_at_start: number | null;
  weight_at_start: number | null;
  sample_interval_ms: number | null;
  hr_max_at_start: number | null;
  algorithm?: string | null;
  app_version?: string | null;
  settings_snapshot?: string | null;
};

export type LapRow = {
  number: number;
  label: string;
  started_at: number;
  ended_at: number | null;
};

export type Athlete = {
  ftp: number;
  weightKg: number;
  hrMax: number | null;
};

/** Ein gespeicherter Messpunkt, wie ihn points() liefert. */
export type SamplePoint = {
  at: number;
  power: number | null;
  cadence: number | null;
  speed: number | null;
  heartRate: number | null;
  temperature: number | null;
  humidity: number | null;
  fanLevel: string | null;
};
