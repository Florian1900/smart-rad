// @ts-check
// Kleiner Schema-Prüfer ohne Abhängigkeiten. Er setzt Standardwerte ein und sammelt alle Fehler
// mit Feldpfad und verständlicher deutscher Beschreibung, statt beim ersten abzubrechen.

/**
 * @typedef {{type: 'string', default?: string | null, nullable?: boolean, pattern?: RegExp, hint?: string,
 *     minLength?: number, maxLength?: number}
 *   | {type: 'integer' | 'number', default?: number | null, nullable?: boolean, min?: number, max?: number,
 *     orZero?: boolean}
 *   | {type: 'boolean', default?: boolean}
 *   | {type: 'array', items: Schema, default?: unknown[] | null, nullable?: boolean, minItems?: number,
 *     maxItems?: number}
 *   | {type: 'object', props: Record<string, Schema>, default?: object, nullable?: boolean,
 *     additional?: Schema}} Schema
 */

/** Schlüssel, die mit "//" beginnen, sind Kommentare (JSON kennt keine). */
const isComment = key => key.startsWith('//');

/**
 * @param {Schema} schema
 * @returns {unknown}
 */
export function defaults(schema) {
  if (schema.type === 'object') {
    if (schema.default !== undefined) return structuredClone(schema.default);
    if (schema.nullable) return null;
    return Object.fromEntries(Object.entries(schema.props).map(([k, s]) => [k, defaults(s)]));
  }
  if ('default' in schema) return structuredClone(schema.default);
  return schema.type === 'array' ? [] : null;
}

/**
 * Prüft value gegen schema. Fehlende Felder bekommen ihren Standardwert.
 * @param {Schema} schema
 * @param {unknown} value
 * @param {string} path z. B. "fan.levels[2].button"
 * @param {string[]} errors
 * @returns {any}
 */
export function check(schema, value, path, errors) {
  const where = path || 'Konfiguration';
  if (value === undefined) {
    const d = defaults(schema);
    if (d === null && !('nullable' in schema && schema.nullable) && schema.type !== 'object')
      errors.push(`„${where}“ fehlt`);
    return d;
  }
  if (value === null) {
    if ('nullable' in schema && schema.nullable) return null;
    errors.push(`„${where}“ darf nicht leer sein`);
    return defaults(schema);
  }
  switch (schema.type) {
    case 'string': {
      if (typeof value !== 'string') return fail(errors, where, 'muss ein Text sein', schema);
      if (schema.minLength !== undefined && value.length < schema.minLength)
        return fail(errors, where, `braucht mindestens ${schema.minLength} Zeichen`, schema);
      if (schema.maxLength !== undefined && value.length > schema.maxLength)
        return fail(errors, where, `darf höchstens ${schema.maxLength} Zeichen haben`, schema);
      if (schema.pattern && !schema.pattern.test(value))
        return fail(errors, where, schema.hint ?? 'hat ein ungültiges Format', schema);
      return value;
    }
    case 'integer':
    case 'number': {
      const ok =
        typeof value === 'number' &&
        (schema.type === 'number' ? Number.isFinite(value) : Number.isInteger(value));
      // orZero: 0 schaltet aus, sonst gilt der Bereich (z. B. 0 oder 60–900).
      const range = `${schema.min ?? '…'} bis ${schema.max ?? '…'}${schema.orZero ? ' oder 0 = aus' : ''}`;
      const what = schema.type === 'integer' ? 'eine ganze Zahl' : 'eine Zahl';
      if (!ok) return fail(errors, where, `muss ${what} sein (${range})`, schema);
      if (schema.orZero && value === 0) return value;
      if (
        (schema.min !== undefined && value < schema.min) ||
        (schema.max !== undefined && value > schema.max)
      )
        return fail(errors, where, `muss zwischen ${range} liegen, ist ${value}`, schema);
      return value;
    }
    case 'boolean':
      if (typeof value !== 'boolean') return fail(errors, where, 'muss true oder false sein', schema);
      return value;
    case 'array': {
      if (!Array.isArray(value)) return fail(errors, where, 'muss eine Liste [...] sein', schema);
      if (schema.minItems !== undefined && value.length < schema.minItems)
        errors.push(`„${where}“ braucht mindestens ${schema.minItems} Einträge`);
      if (schema.maxItems !== undefined && value.length > schema.maxItems)
        errors.push(`„${where}“ darf höchstens ${schema.maxItems} Einträge haben`);
      return value.map((item, i) => check(schema.items, item, `${path}[${i}]`, errors));
    }
    case 'object': {
      if (typeof value !== 'object' || Array.isArray(value))
        return fail(errors, where, 'muss ein Objekt {...} sein', schema);
      /** @type {Record<string, unknown>} */
      const out = {};
      for (const [key, sub] of Object.entries(schema.props))
        out[key] = check(sub, /** @type {any} */ (value)[key], path ? `${path}.${key}` : key, errors);
      for (const [key, v] of Object.entries(value)) {
        if (isComment(key) || key in schema.props) continue;
        if (schema.additional) out[key] = check(schema.additional, v, path ? `${path}.${key}` : key, errors);
        else errors.push(`„${path ? `${path}.${key}` : key}“ ist unbekannt (Tippfehler?)`);
      }
      return out;
    }
  }
}

/**
 * @param {string[]} errors
 * @param {string} where
 * @param {string} message
 * @param {Schema} schema
 */
function fail(errors, where, message, schema) {
  errors.push(`„${where}“ ${message}`);
  return defaults(schema);
}
