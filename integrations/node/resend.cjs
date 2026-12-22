// Which requests with problems are sent, and the count of those that aren't.
//
// A problem (a route, a statement shape and what's wrong with it) is sent with its whole
// request once per window. Until the next one, requests showing only problems already sent
// are held back and counted, so the backend's totals cover every request, not the ones it
// was sent. A problem not sent yet never waits behind another one of the same route.
// Pure: the caller gives the time.
'use strict';

const { shapeId } = require('./problems.cjs');

/** Problems remembered as sent; the ones sent longest ago go first. */
const MAX_SENT = 5000;
/** Requests with problems sent per route and window: SQL written differently every time can't flood the backend. */
const MAX_SENDS_PER_ROUTE = 20;
const MAX_ROUTES = 1000;
/** Counts kept between two reports, and characters of SQL they hold. */
const MAX_HELD = 500;
const MAX_HELD_SQL = 1024 * 1024;

/** Set `key` as the newest entry of `map`, dropping the oldest over `max`. */
function remember(map, key, value, max) {
  map.delete(key);
  if (map.size >= max) map.delete(map.keys().next().value);
  map.set(key, value);
}

function createResend() {
  /** Problem → when a request showing it was last sent. */
  const sent = new Map();
  /** Route → `{ from, count }`: requests sent in the window that started at `from`. */
  const routes = new Map();
  let held = new Map();
  let heldSql = 0;

  function hold(name, id, p, now) {
    if (p.counted.length === 0) return;
    const key = `${name}\n${id}\n${p.counted.join(',')}`;
    let h = held.get(key);
    if (!h) {
      const size = p.sql ? p.sql.length : 0;
      if (held.size >= MAX_HELD || heldSql + size > MAX_HELD_SQL) return;
      heldSql += size;
      h = { name, ...(p.sql === null ? {} : { sql: p.sql }), problems: p.counted, requests: 0, calls: 0, totalMs: 0, errors: 0, last: now };
      held.set(key, h);
    }
    h.requests++;
    h.calls += p.calls;
    h.totalMs += p.totalMs;
    h.errors += p.errors;
    h.last = now;
  }

  return {
    /**
     * Whether to send a request of route `name` showing `found` (from `findProblems`, not
     * empty). One that isn't sent is counted. `windowMs`: the project's `resendMs`.
     */
    admit(name, found, now, windowMs) {
      const ids = found.map((p) => (p.key === null ? '' : shapeId(p.key)));
      const keys = found.flatMap((p, i) => p.problems.map((problem) => `${name}\n${problem}\n${ids[i]}`));
      let route = routes.get(name);
      if (!route || now - route.from >= windowMs) route = { from: now, count: 0 };
      const due = keys.some((k) => !sent.has(k) || now - sent.get(k) >= windowMs);
      if (!due || route.count >= MAX_SENDS_PER_ROUTE) {
        found.forEach((p, i) => hold(name, ids[i], p, now));
        return false;
      }
      route.count++;
      remember(routes, name, route, MAX_ROUTES);
      for (const k of keys) remember(sent, k, now, MAX_SENT);
      return true;
    },
    /** The requests held back since the last call, per route, shape and problems. */
    take() {
      const entries = [...held.values()];
      held = new Map();
      heldSql = 0;
      return entries;
    },
  };
}

module.exports = { createResend, MAX_SENDS_PER_ROUTE };
