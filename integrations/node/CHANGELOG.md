# Changelog

## 0.4.1

- **Totals cover every request.** The requests held back between two sends of the same
  problem are counted and reported (every 15 minutes in production, every minute elsewhere),
  so an issue's request count and time cost are the app's, not those of the requests sent. Needs backend
  0.7.1 or later; older ones ignore the counts.
- The window between two sends (`resendMs`) is per statement, not only per route and kind of problem: a second N+1 on a route
  no longer waits behind the first. At most 20 requests with problems are sent per route and
  window.
- Loops whose statements differ only by the length of a list (`IN (?, ?)`) are noticed, and,
  with `sendValues`, loops whose values are written in the SQL.

## 0.4.0

- **Sequelize**: statements Sequelize runs on its own now get the line of your code whose call
  needed them. That covers the `SET time_zone` on each new MySQL connection, a pool's
  validation query, and the BEGIN/COMMIT of a managed transaction. They used to show up with
  no line of your code.
- Scrubbed SQL keeps what is structure, not data: JSON path operands (`tasks->0->>'name'`,
  `data #>> '{a,b}'`, MySQL `'$.kind'` paths) and interval units (`INTERVAL '2 months'` is
  sent as `INTERVAL '? months'`). Queries using these now group by the key or unit they use,
  so they get new fingerprints: their earlier issues stay as they were.
- **Value profiles**: with values scrubbed, each value still says what it was like, never what it
  was: its type, a length range, where a LIKE wildcard sits, a list's length, a date's age. The
  backend uses them to tell `LIKE '%term%'` (no index can serve it) from `LIKE 'term%'`.
- Requests with a wildcard search, or a COUNT / SUM over a JOIN, are sent for the backend to
  check (inflated counts, conditions no index can use), sampled or not.
- A problem is sent again at most once per project-set window (`resendMs`, 10 minutes by
  default), instead of every 30 seconds.

## 0.3.0

Upgrading from 0.2.0 needs no change in your app. The new drivers are picked up as soon as
they're installed; source context is off until you turn it on.

### New databases and drivers

- **SQLite**: [`better-sqlite3`](https://github.com/WiseLibs/better-sqlite3),
  [`sqlite3`](https://github.com/TryGhost/node-sqlite3), `node:sqlite` (the SDK never loads it
  itself, so it doesn't print Node's experimental warning), and
  [libSQL / Turso](https://github.com/tursodatabase/libsql-client-ts) (HTTP, WebSocket and
  local files).
- **MongoDB**: the [`mongodb`](https://www.mongodb.com/docs/drivers/node/) driver and
  [Mongoose](https://mongoosejs.com/). Commands are sent as value-free shapes
  (`db.orders.find({"userId": ?})`, or `Order.find(…)` through a Mongoose model), and a cursor
  read in batches counts as one query. The SDK turns on the driver's command monitoring when
  a client connects.
- **Neon** (`@neondatabase/serverless`): HTTP queries and the WebSocket `Pool` / `Client`.
- **PlanetScale** (`@planetscale/database`).
- **postgres.js** (`postgres`), and Drizzle's postgres-js driver.
- **Prisma**, with the new `querylens-node/prisma` client extension: queries carry the line
  of your Prisma call. See the README.

Drivers that ship separate CommonJS and ES module builds (Neon, PlanetScale, libSQL) are
patched in both, so apps using `import` are covered.

### Better attribution

- Drizzle queries carry the line of code that awaited them.
- `pg` and `mysql2` pool queries carry the line that called `pool.query`, and queries waiting
  for a free connection stay in their own request.

### Source context (opt-in)

`sourceContext: true` or `QUERYLENS_SOURCE_CONTEXT=1` sends the code around each line that ran
a reported query, so the dashboard can show it and write fixes against it. Lines are read in
the background, once per process. Only files inside the project are read, and anything that
looks like a secret is masked before sending.

### Compatibility

- Node.js 18 or later, as before. `node:sqlite` needs a Node version that has it (22.5+).
- Works with older QueryLens backends: they skip what they don't know (source context,
  MongoDB shapes). Deploy the latest backend to get SQLite and MongoDB findings and fixes.
