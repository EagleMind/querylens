// What looks wrong in one request, per statement shape: the cheap local check that decides
// whether a request is worth sending. A superset of what the backend flags (querylens-core
// `capture::detect`), which has the last word. Pure: no I/O, no clock.
'use strict';

const { createHash } = require('crypto');

/** Calls from which the backend judges a statement by its 95th percentile, not its slowest run. */
const PERCENTILE_CALLS = 20;

/**
 * Scrubbed SQL as the backend groups it: placeholders alike, and lists of values the same
 * whatever their length (`IN (?, ?, ?)`, multi-row `VALUES`).
 */
function shapeKey(sql) {
  return sql
    .replace(/[$?]\d+/g, '?')
    .replace(/\(\s*\?(?:\s*,\s*\?)*\s*\)(?:\s*,\s*\(\s*\?(?:\s*,\s*\?)*\s*\))*/g, '(?)');
}

/** A short id for a shape, so what's remembered per shape doesn't hold its SQL. */
function shapeId(key) {
  return createHash('sha1').update(key).digest('base64').slice(0, 16);
}

/** COUNT / SUM (not DISTINCT, no GROUP BY) over a JOIN: may count joined rows. */
function joinedAggregate(sql) {
  return /\b(?:count|sum)\s*\(\s*(?!distinct\b)/i.test(sql) && /\bjoin\b/i.test(sql) && !/\bgroup\s+by\b/i.test(sql);
}

/** Whether the backend would call these runs slow, given how many of them were. */
function slowOverall(calls, slowCalls) {
  if (calls < PERCENTILE_CALLS) return slowCalls > 0;
  return slowCalls >= calls - Math.round((calls - 1) * 0.95);
}

/**
 * The problems among a request's statements: one entry per shape that has any, plus one with
 * no `key` when the request runs too many statements. `queries`: `{ key, sql, durationMs, rows,
 * error, wildcard, mongo }`; `isJoinedAggregate(key)` can be a cached `joinedAggregate`.
 *
 * Each entry: `{ key, sql, calls, totalMs, errors, problems, counted }`. `problems` (loop,
 * slow, error, large, pattern, join, chatty) are reasons to send the request; `counted` those
 * worth counting when it isn't sent, i.e. without one slow run among many.
 */
function findProblems(queries, limits, isJoinedAggregate = joinedAggregate) {
  const shapes = new Map();
  let totalMs = 0;
  for (const q of queries) {
    totalMs += q.durationMs;
    let s = shapes.get(q.key);
    if (!s) {
      s = { key: q.key, sql: q.sql, calls: 0, totalMs: 0, errors: 0, slow: 0, large: false, wildcard: false, mongo: q.mongo };
      shapes.set(q.key, s);
    }
    s.calls++;
    s.totalMs += q.durationMs;
    if (q.error) s.errors++;
    if (q.durationMs >= limits.slowMs) s.slow++;
    if (q.rows >= limits.largeRows) s.large = true;
    if (q.wildcard) s.wildcard = true;
  }
  const out = [];
  for (const s of shapes.values()) {
    const problems = [];
    // Executions, consecutive or not: the backend allows a few statements in between, so no
    // loop is missed here.
    if (s.calls >= limits.loopMin) problems.push('loop');
    if (s.slow > 0) problems.push('slow');
    if (s.errors > 0) problems.push('error');
    if (s.large) problems.push('large');
    // Checked by the backend, which needs to see them: a wildcard search, a count over a join.
    if (s.wildcard) problems.push('pattern');
    if (!s.mongo && isJoinedAggregate(s.key)) problems.push('join');
    if (problems.length === 0) continue;
    const counted = slowOverall(s.calls, s.slow) ? problems : problems.filter((p) => p !== 'slow');
    out.push({ key: s.key, sql: s.sql, calls: s.calls, totalMs: s.totalMs, errors: s.errors, problems, counted });
  }
  if (queries.length >= limits.chatty) {
    out.push({ key: null, sql: null, calls: queries.length, totalMs, errors: 0, problems: ['chatty'], counted: ['chatty'] });
  }
  return out;
}

module.exports = { findProblems, joinedAggregate, shapeKey, shapeId };
