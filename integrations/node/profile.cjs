// Value profiles: what a statement's values were like, never what they were. Sent even
// when values are scrubbed, one per `?` / `$n` the statement leaves (see scrub.cjs `slots`),
// so the server can tell a `LIKE '%term%'` that no index can serve from a `LIKE 'term%'`,
// an IN list of 3 values from one of 30,000, or a comparison with NULL.
//
//   { t: 'text', len: 32, w: 'both' }   a string of 9 to 32 characters, % at both ends
//   { t: 'array', n: 1200 }              an array of 1,200 values (`= ANY($1)`)
//   { t: 'date', age: 'month' }          a date between a week and a month ago
//
// `t`: int, num, bool, text, uuid, date, json, bytes, array, null. `len`: the smallest of
// 0, 8, 32, 128, 1024, 8192, 65536 at least the length (65536: longer). `w`: where a LIKE
// wildcard (`%` or `_`) sits: start, end, both. `age`: future, hour, day, week, month,
// quarter, year, older. Nothing here can be turned back into the value.
'use strict';

const LENGTHS = [0, 8, 32, 128, 1024, 8192, 65536];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;
const AGES = [
  [3_600_000, 'hour'],
  [86_400_000, 'day'],
  [7 * 86_400_000, 'week'],
  [31 * 86_400_000, 'month'],
  [92 * 86_400_000, 'quarter'],
  [366 * 86_400_000, 'year'],
];

function lengthBucket(n) {
  return LENGTHS.find((b) => n <= b) ?? LENGTHS[LENGTHS.length - 1];
}

function age(ms, now) {
  const ago = now - ms;
  if (!Number.isFinite(ago)) return undefined;
  if (ago < 0) return 'future';
  for (const [limit, name] of AGES) if (ago <= limit) return name;
  return 'older';
}

function wildcards(s) {
  const start = s[0] === '%' || s[0] === '_';
  const end = s.length > 1 && (s[s.length - 1] === '%' || s[s.length - 1] === '_');
  return start && end ? 'both' : start ? 'start' : end ? 'end' : undefined;
}

function textProfile(s, now) {
  if (UUID.test(s)) return { t: 'uuid' };
  if (ISO_DATE.test(s)) {
    const at = Date.parse(s);
    if (Number.isFinite(at)) return { t: 'date', age: age(at, now) };
  }
  const p = { t: 'text', len: lengthBucket(s.length) };
  const w = wildcards(s);
  if (w) p.w = w;
  return p;
}

/** The profile of a bound value, as the app passed it to the driver. */
function profile(v, now = Date.now()) {
  try {
    if (v === null || v === undefined) return { t: 'null' };
    switch (typeof v) {
      case 'boolean':
        return { t: 'bool' };
      case 'number':
        return { t: Number.isInteger(v) ? 'int' : 'num' };
      case 'bigint':
        return { t: 'int' };
      case 'string':
        return textProfile(v, now);
    }
    if (v instanceof Date) return { t: 'date', age: age(v.getTime(), now) };
    if (Buffer.isBuffer(v) || v instanceof Uint8Array) return { t: 'bytes', len: lengthBucket(v.length) };
    if (Array.isArray(v)) return { t: 'array', n: v.length };
    return { t: 'json', len: lengthBucket(JSON.stringify(v).length) };
  } catch {
    return null;
  }
}

/** The profile of a literal as written in SQL: `'it''s'`, `42`, `1.5`, `TRUE`, MySQL `"x"`. */
function literalProfile(text, now = Date.now()) {
  if (/^(true|false)$/i.test(text)) return { t: 'bool' };
  if (/^\d+$/.test(text)) return { t: 'int' };
  if (/^[\d.]+$/.test(text)) return { t: 'num' };
  const quote = text[0];
  if (quote !== "'" && quote !== '"') return null;
  const body = text.slice(1, -1).split(quote + quote).join(quote).replace(/\\(.)/g, '$1');
  return textProfile(body, now);
}

/**
 * Profiles for a scrubbed statement's slots. `raw`: the bound values as the app passed
 * them; a bare `?` takes the next one in MySQL and SQLite, and is an operator in PostgreSQL.
 */
function slotProfiles(slots, raw, dialect, now = Date.now()) {
  const positional = dialect === 'mysql' || dialect === 'sqlite';
  let next = 0;
  return slots.map((s) => {
    if (s.v !== undefined) return literalProfile(s.v, now);
    if (s.p !== undefined) return s.p >= 0 && s.p < raw.length ? profile(raw[s.p], now) : null;
    return positional && next < raw.length ? profile(raw[next++], now) : null;
  });
}

module.exports = { profile, literalProfile, slotProfiles };
