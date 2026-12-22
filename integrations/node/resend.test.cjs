// node --test "integrations/node/*.test.cjs"
'use strict';
const { test } = require('node:test');
const assert = require('node:assert');

const { findProblems, shapeKey } = require('./problems.cjs');
const { createResend, MAX_SENDS_PER_ROUTE } = require('./resend.cjs');
const { createMonitor } = require('./monitor.cjs');

const LIMITS = { slowMs: 100, loopMin: 5, chatty: 50, largeRows: 1000 };
const run = (sql, extra = {}) => ({ key: shapeKey(sql), sql, durationMs: 1, rows: 1, error: null, wildcard: false, mongo: false, ...extra });
const times = (n, make) => Array.from({ length: n }, (_, i) => make(i));

test('lists of any length and numbered placeholders are one shape, like the backend’s fingerprint', () => {
  assert.equal(shapeKey('SELECT * FROM t WHERE id IN (?, ?, ?) AND x = ?'), shapeKey('SELECT * FROM t WHERE id IN (?) AND x = ?'));
  assert.equal(shapeKey('SELECT * FROM t WHERE id IN ($1, $2) AND x = $3'), shapeKey('SELECT * FROM t WHERE id IN ($1) AND x = $2'));
  assert.equal(shapeKey('INSERT INTO t (a, b) VALUES (?, ?), (?, ?), (?,?)'), 'INSERT INTO t (a, b) VALUES (?)');
  assert.equal(shapeKey('SELECT coalesce(a, b) FROM t1'), 'SELECT coalesce(a, b) FROM t1');
});

test('problems are found per shape, with what each cost', () => {
  const found = findProblems(
    [...times(6, () => run('SELECT 1 FROM items WHERE id = ?', { durationMs: 2 })), run('SELECT 1 FROM users', { durationMs: 300 }), run('SELECT 1 FROM ok')],
    LIMITS,
  );
  assert.deepEqual(
    found.map((p) => [p.key, p.problems, p.calls, p.totalMs]),
    [
      ['SELECT 1 FROM items WHERE id = ?', ['loop'], 6, 12],
      ['SELECT 1 FROM users', ['slow'], 1, 300],
    ],
  );
  const chatty = findProblems(times(50, (i) => run(`SELECT a${i} FROM t`)), LIMITS);
  assert.deepEqual(chatty.map((p) => [p.key, p.problems, p.calls]), [[null, ['chatty'], 50]]);
});

test('one slow run among many is a reason to send, not a slow statement to count', () => {
  const runs = (slow) => times(40, (i) => run('SELECT 1 FROM t', { durationMs: i < slow ? 500 : 1 }));
  const limits = { ...LIMITS, loopMin: 100 };
  // The 95th percentile of 40 runs is the third slowest.
  assert.deepEqual(findProblems(runs(1), limits).map((p) => [p.problems, p.counted]), [[['slow'], []]]);
  assert.deepEqual(findProblems(runs(2), limits)[0].counted, []);
  assert.deepEqual(findProblems(runs(3), limits)[0].counted, ['slow']);
});

const loopOf = (table, n = 6) => findProblems(times(n, () => run(`SELECT 1 FROM ${table} WHERE id = ?`, { durationMs: 2 })), LIMITS);

test('a problem is sent once per window; the requests held back are counted', () => {
  const r = createResend();
  assert.equal(r.admit('GET /a', loopOf('items'), 0, 1000), true);
  assert.equal(r.admit('GET /a', loopOf('items'), 10, 1000), false);
  assert.equal(r.admit('GET /a', loopOf('items', 10), 20, 1000), false);
  assert.equal(r.admit('GET /b', loopOf('items'), 20, 1000), true, 'another route');
  assert.deepEqual(r.take(), [
    { name: 'GET /a', sql: 'SELECT 1 FROM items WHERE id = ?', problems: ['loop'], requests: 2, calls: 16, totalMs: 32, errors: 0, last: 20 },
  ]);
  assert.deepEqual(r.take(), [], 'counted once');
  assert.equal(r.admit('GET /a', loopOf('items'), 1000, 1000), true, 'the window is over');
});

test('a new problem never waits behind another one of the same route', () => {
  const r = createResend();
  assert.equal(r.admit('GET /a', loopOf('items'), 0, 1000), true);
  assert.equal(r.admit('GET /a', loopOf('users'), 1, 1000), true);
  assert.equal(r.admit('GET /a', [...loopOf('items'), ...loopOf('users')], 2, 1000), false, 'both sent already');
  assert.deepEqual(r.take().map((h) => [h.sql.includes('items'), h.requests]), [[true, 1], [false, 1]]);
});

test('SQL written differently every time can’t flood the backend', () => {
  const r = createResend();
  const sent = times(500, (i) => r.admit('GET /a', loopOf(`t_${i}`), i, 10_000)).filter(Boolean).length;
  assert.equal(sent, MAX_SENDS_PER_ROUTE);
  assert.equal(r.admit('GET /a', loopOf('late'), 10_000, 10_000), true, 'the next window');
});

test('the monitor accounts for every request with a problem, sent or not', async () => {
  for (const sendValues of [false, true]) {
    const items = [];
    const send = async (lines) => {
      items.push(...lines.trim().split('\n').map((l) => JSON.parse(l)));
      return { status: 202, body: '{}' };
    };
    const m = createMonitor({ dsn: 'https://k3y@h.test/p', environment: 'production', sampleRate: 0, sendValues, send }, {});
    const request = (table, id) => {
      const t = m.startTransaction('GET /orders');
      for (let i = 0; i < 6; i++) {
        m.record(t, { started: 0, durationMs: 2, sql: `SELECT * FROM ${table} WHERE id = ${id + i}`, params: [], rows: 1, error: null, origin: () => 'a.js:1', conn: 1 });
      }
      m.endTransaction(t);
    };
    for (let r = 0; r < 100; r++) request('items', r * 10);
    request('users', 1);
    await m.flush();
    const sent = items.filter((i) => i.type === 'transaction');
    assert.equal(sent.length, 2, 'one request per problem');
    assert.ok(sent[1].queries[0].sql.includes('users'));
    const [repeats, ...rest] = items.filter((i) => i.type === 'repeats');
    assert.equal(rest.length, 0);
    const [entry] = repeats.entries;
    assert.equal(repeats.entries.length, 1);
    assert.deepEqual([entry.name, entry.sql, entry.problems, entry.requests, entry.calls, entry.totalMs], ['GET /orders', 'SELECT * FROM items WHERE id = ?', ['loop'], 99, 594, 1188]);
  }
});
