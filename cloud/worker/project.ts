// One monitored application. Its Durable Object owns everything about it: its backends (the
// services reporting to it, each with its own DSN key), settings, issues with their latest
// events, the query history (every request the SDKs send, one row each), hourly statement
// statistics (SQLite), and the dashboards watching it live (hibernating WebSockets). The
// Worker only routes here.
//
// Evaluation (what's wrong in a request) is querylens-core's job (`digest`); this class
// decides what to remember. Everything an SDK sends is kept under the backend whose key it
// used: issues are keyed by the finding's stable id per backend and environment, a resolved
// issue seen again comes back flagged as regressed (see issues/reopen.ts), an ignored one stays
// ignored. SDKs send a problem once per window and count the requests they held back; the
// counts go to the issues seen on the same route (`issue_routes`), so totals cover every
// request. Each backend has its own ORM, releases and source code. Statistics are merged into
// one row per hour being counted (`stats_pending`, see analysis/stats.ts) and get a row per
// statement shape once it's over; reads add up both.
// It also keeps what fixing an issue takes (`issueContext`: the code around it when the SDK
// sends source context, the request it was last seen in), the releases each environment
// reported (for `regressions`), and the latest AI suggestion per issue.
// Email alerts (alerts/): issues that are new or regressed and match the project's rules are
// queued as they're recorded and sent from the alarm, so ingestion never waits on SMTP. The
// SMTP password stays here: the dashboard only learns whether it's set.
import { DurableObject } from 'cloudflare:workers'

import type { Backend } from '../bindings/Backend'
import type { CaptureFinding } from '../bindings/CaptureFinding'
import type { CapturedStatement } from '../bindings/CapturedStatement'
import type { Digest } from '../bindings/Digest'
import type { DigestedTransaction } from '../bindings/DigestedTransaction'
import type { Found } from '../bindings/Found'
import type { Issue } from '../bindings/Issue'
import type { IssueDetail } from '../bindings/IssueDetail'
import type { IssueEvent } from '../bindings/IssueEvent'
import type { IssueStatus } from '../bindings/IssueStatus'
import type { LiveEvent } from '../bindings/LiveEvent'
import type { LiveFinding } from '../bindings/LiveFinding'
import type { OriginCount } from '../bindings/OriginCount'
import type { Orm } from '../bindings/Orm'
import type { Project as ProjectInfo } from '../bindings/Project'
import type { ProjectSettings } from '../bindings/ProjectSettings'
import type { QueryShape } from '../bindings/QueryShape'
import type { SourceSnippet } from '../bindings/SourceSnippet'
import type { StoredRequest } from '../bindings/StoredRequest'
import type { AlertDelivery, EmailAlerts, EmailAlertsUpdate, TestEmailReply } from '../shared/alerts'
import type { IssueContext, Regression, RegressionReport, Suggestion } from '../shared/api'
import { mime } from './alerts/mime'
import {
  type AlertFacts,
  AlertSettingsError,
  EMPTY_ALERTS,
  type IssueChange,
  type StoredAlerts,
  alertMail,
  cooledDown,
  matches,
  mergeAlerts,
  notReady,
  testMail,
} from './alerts/rules'
import { type Envelope, SmtpError, type SmtpServer, sendMail } from './alerts/smtp'
import { dial } from './alerts/socket'
import { type ReleaseSeen, type ShapeTotals, comparison, judge } from './analysis/regressions'
import { MAX_PENDING_SHAPES, type Shapes, hourOf, merge, openHour } from './analysis/stats'
import { digest } from './core'
import { randomHex, sameSecret } from './http'
import { cameBack } from './issues/reopen'

export const DEFAULT_SETTINGS: ProjectSettings = {
  slowMs: 100,
  loopMin: 5,
  chatty: 50,
  largeRows: 1000,
  liveSampleRate: 0.05,
  resendMs: 600_000,
}

/** Latest events kept per issue. */
const EVENTS_PER_ISSUE = 10
/** Statements kept per stored event, and SQL characters per statement. */
const EVENT_STATEMENTS = 200
const STORED_SQL = 4000
/** Statements and SQL characters kept per request in the query history (and sent live). */
const HISTORY_STATEMENTS = 100
const HISTORY_SQL = 2000
/** Query history: the latest requests, and for at most this long. */
const HISTORY_REQUESTS = 20_000
const HISTORY_DAYS = 7
/** Requests between two trims of the history by count. */
const HISTORY_TRIM_EVERY = 500
const ORIGINS = 5
const STATS_RETENTION_HOURS = 24 * 30
const HOUR_MS = 3_600_000
/** Source snippets kept (one per line of code), and given with an issue. */
const SOURCES_KEPT = 5000
const SOURCES_PER_ISSUE = 3
/** Regressions reported, and how many recent requests are searched for a run to link to. */
const REGRESSIONS = 20
const REGRESSION_LINKS = 10
const LINK_SEARCH_REQUESTS = 2000
/** Alert emails sent per alarm run, queued at most, and tries before one is dropped. */
const ALERTS_PER_RUN = 20
const ALERT_QUEUE_MAX = 200
const ALERT_TRIES = 3
const ALERT_RETRY_MS = 60_000
/** Backends per project, disconnected ones included. */
export const MAX_BACKENDS = 50

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS backends (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    key TEXT UNIQUE,
    orm TEXT,
    created_at TEXT NOT NULL,
    last_seen TEXT
  );
  CREATE TABLE IF NOT EXISTS issues (
    id INTEGER PRIMARY KEY,
    backend TEXT NOT NULL,
    environment TEXT NOT NULL,
    key TEXT NOT NULL,
    kind TEXT NOT NULL,
    severity TEXT NOT NULL,
    title TEXT NOT NULL,
    detail TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    sample_sql TEXT NOT NULL,
    parent_sql TEXT,
    transaction_name TEXT,
    origins_json TEXT NOT NULL,
    fix_json TEXT,
    status TEXT NOT NULL,
    regressed INTEGER NOT NULL DEFAULT 0,
    times_seen INTEGER NOT NULL,
    occurrences INTEGER NOT NULL,
    impact_ms REAL NOT NULL,
    first_seen TEXT NOT NULL,
    last_seen TEXT NOT NULL,
    first_release TEXT,
    last_release TEXT,
    resolved_at TEXT,
    UNIQUE (backend, environment, key)
  );
  CREATE INDEX IF NOT EXISTS issues_recent ON issues (status, last_seen DESC);
  CREATE TABLE IF NOT EXISTS issue_events (
    id INTEGER PRIMARY KEY,
    issue_id INTEGER NOT NULL,
    at TEXT NOT NULL,
    release TEXT,
    transaction_name TEXT,
    duration_ms REAL NOT NULL,
    finding_json TEXT NOT NULL,
    statements_json TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS issue_events_latest ON issue_events (issue_id, id DESC);
  CREATE TABLE IF NOT EXISTS issue_routes (
    issue_id INTEGER NOT NULL,
    transaction_name TEXT NOT NULL,
    PRIMARY KEY (issue_id, transaction_name)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS requests (
    id INTEGER PRIMARY KEY,
    backend TEXT NOT NULL,
    environment TEXT NOT NULL,
    release TEXT,
    name TEXT NOT NULL,
    at TEXT NOT NULL,
    duration_ms REAL NOT NULL,
    db_ms REAL NOT NULL,
    statements_json TEXT NOT NULL,
    findings_json TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS query_shapes (
    backend TEXT NOT NULL,
    environment TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    sample_sql TEXT NOT NULL,
    kind TEXT NOT NULL,
    tables_json TEXT NOT NULL,
    last_seen TEXT NOT NULL,
    PRIMARY KEY (backend, environment, fingerprint)
  );
  CREATE TABLE IF NOT EXISTS sources (
    backend TEXT NOT NULL,
    origin TEXT NOT NULL,
    first_line INTEGER NOT NULL,
    lines_json TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (backend, origin)
  );
  CREATE TABLE IF NOT EXISTS releases (
    backend TEXT NOT NULL,
    environment TEXT NOT NULL,
    release TEXT NOT NULL,
    first_seen INTEGER NOT NULL,
    PRIMARY KEY (backend, environment, release)
  );
  CREATE TABLE IF NOT EXISTS suggestions (
    issue_id INTEGER PRIMARY KEY,
    input_hash TEXT NOT NULL,
    suggestion_json TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS query_stats (
    backend TEXT NOT NULL,
    environment TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    hour INTEGER NOT NULL,
    calls INTEGER NOT NULL,
    total_ms REAL NOT NULL,
    max_ms REAL NOT NULL,
    errors INTEGER NOT NULL,
    rows REAL NOT NULL,
    PRIMARY KEY (backend, environment, fingerprint, hour)
  );
  CREATE TABLE IF NOT EXISTS stats_pending (
    backend TEXT NOT NULL,
    environment TEXT NOT NULL,
    hour INTEGER NOT NULL,
    shapes_json TEXT NOT NULL,
    PRIMARY KEY (backend, environment, hour)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS alert_queue (
    id INTEGER PRIMARY KEY,
    issue_id INTEGER NOT NULL,
    change TEXT NOT NULL,
    request_id INTEGER,
    seq INTEGER,
    duration_ms REAL,
    attempts INTEGER NOT NULL DEFAULT 0,
    not_before INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS alert_sent (issue_id INTEGER PRIMARY KEY, at INTEGER NOT NULL);
`

/** The hours still being counted, as rows of `query_stats`. `first`: 0 when the hour has a row there too (a report came late). */
const PENDING_STATS = `(
  SELECT p.backend, p.environment, j.key AS fingerprint, p.hour, json_extract(j.value, '$[0]') AS calls,
    json_extract(j.value, '$[1]') AS total_ms, json_extract(j.value, '$[2]') AS max_ms,
    json_extract(j.value, '$[3]') AS errors, json_extract(j.value, '$[4]') AS rows,
    NOT EXISTS (SELECT 1 FROM query_stats w WHERE w.backend = p.backend AND w.environment = p.environment
      AND w.fingerprint = j.key AND w.hour = p.hour) AS first
  FROM stats_pending p, json_each(p.shapes_json) j
)`

/**
 * Statistics per shape: `totals` (aggregates of the rows `s` matching `where`) of the hours
 * written out and of those still being counted, one row each, for the caller to add up.
 * Summed apart, the first follow their index; through a plain union, every row is sorted.
 */
function statsPerShape(totals: string, where: string): string {
  const from = (rows: string) =>
    `SELECT s.backend, s.environment, s.fingerprint, ${totals} FROM ${rows} s WHERE ${where} GROUP BY s.backend, s.environment, s.fingerprint`
  return `(${from('(SELECT *, 1 AS first FROM query_stats)')} UNION ALL ${from(PENDING_STATS)})`
}

/**
 * Before backends, a project had one DSN key and its rows no backend. These tables' keys
 * gained `backend`, so they're rebuilt (the columns listed are copied); `requests` only
 * gains a column. Everything goes to one backend made from the old key, so its DSN still works.
 */
const REKEYED: Record<string, string> = {
  issues:
    'id, environment, key, kind, severity, title, detail, fingerprint, sample_sql, parent_sql, transaction_name, origins_json, ' +
    'fix_json, status, regressed, times_seen, occurrences, impact_ms, first_seen, last_seen, first_release, last_release, resolved_at',
  query_shapes: 'environment, fingerprint, sample_sql, kind, tables_json, last_seen',
  sources: 'origin, first_line, lines_json, updated_at',
  releases: 'environment, release, first_seen',
  query_stats: 'environment, fingerprint, hour, calls, total_ms, max_ms, errors, rows',
}

const BACKEND_ID = /^[0-9a-f]{8}$/

export function isBackendId(id: string): boolean {
  return BACKEND_ID.test(id)
}

interface BackendRow {
  id: string
  name: string
  key: string | null
  orm: Orm | null
  createdAt: string
  lastSeen: string | null
}

/** What changing a backend came to: its id, or why not. */
export type BackendChange = { ok: true; id: string } | { ok: false; status: 404 | 409; message: string }

export type AlertsChange = { ok: true; alerts: EmailAlerts } | { ok: false; status: 400 | 404; message: string }

/** An issue that became new or regressed in a request, before it's checked against the rules. */
interface AlertCandidate {
  issue: Issue
  change: IssueChange
  /** The statement of the request to link to (`null`: not in the stored request), and its time. */
  seq: number | null
  durationMs: number | null
}

export type IngestResult = { ok: true; config: ProjectSettings } | { ok: false; status: 401 | 400; message: string }

export interface IssueQuery {
  backend?: string
  environment?: string
  status?: IssueStatus
  sort?: 'last_seen' | 'first_seen' | 'times_seen' | 'impact'
  search?: string
  limit?: number
}

type Row = Record<string, SqlStorageValue>

const SEVERITY_RANK: Record<string, number> = { high: 2, medium: 1, low: 0 }

function iso(epochMs: number): string {
  const now = Date.now()
  // A clock far in the future (or nonsense) reads as now.
  const ms = Number.isFinite(epochMs) && epochMs > 0 && epochMs <= now + 300_000 ? epochMs : now
  return new Date(ms).toISOString()
}

function clip(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max)}…` : s
}

function trimStatements(statements: CapturedStatement[], count: number, sql: number): CapturedStatement[] {
  return statements.slice(0, count).map((s) => ({ ...s, sql: clip(s.sql, sql) }))
}

function mergeOrigins(a: OriginCount[], b: OriginCount[]): OriginCount[] {
  const counts = new Map(a.map((o) => [o.origin, o.count]))
  for (const o of b) counts.set(o.origin, (counts.get(o.origin) ?? 0) + o.count)
  return [...counts]
    .map(([origin, count]) => ({ origin, count }))
    .sort((x, y) => y.count - x.count || x.origin.localeCompare(y.origin))
    .slice(0, ORIGINS)
}

function requestFromRow(r: Row): StoredRequest {
  return {
    id: Number(r.id),
    backend: String(r.backend),
    environment: String(r.environment),
    release: (r.release as string | null) ?? null,
    name: String(r.name),
    at: String(r.at),
    durationMs: Number(r.duration_ms),
    dbMs: Number(r.db_ms),
    statements: JSON.parse(String(r.statements_json)) as CapturedStatement[],
    findings: JSON.parse(String(r.findings_json)) as LiveFinding[],
  }
}

function issueFromRow(r: Row): Issue {
  const origins = JSON.parse(String(r.origins_json)) as OriginCount[]
  return {
    id: Number(r.id),
    backend: String(r.backend),
    environment: String(r.environment),
    kind: r.kind as Issue['kind'],
    severity: r.severity as Issue['severity'],
    title: String(r.title),
    detail: String(r.detail),
    culprit: origins[0]?.origin ?? null,
    transaction: (r.transaction_name as string | null) ?? null,
    status: r.status as IssueStatus,
    regressed: Boolean(r.regressed),
    timesSeen: Number(r.times_seen),
    occurrences: Number(r.occurrences),
    impactMs: Number(r.impact_ms),
    firstSeen: String(r.first_seen),
    lastSeen: String(r.last_seen),
    firstRelease: (r.first_release as string | null) ?? null,
    lastRelease: (r.last_release as string | null) ?? null,
  }
}

export class Project extends DurableObject<Env> {
  private readonly sql: SqlStorage
  /** Backend, environment and release triples already recorded, so most envelopes skip the write. */
  private readonly knownReleases = new Set<string>()
  /** The backends, oldest first: read on every envelope, so kept in memory. */
  private backendRows: BackendRow[] = []
  /** When each backend last sent anything; stored at most hourly (rows written are scarce). */
  private readonly lastSeen = new Map<string, string>()
  /** The email alert settings, read on every envelope with a new issue. */
  private alertsCache: StoredAlerts | null = null

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    this.sql = ctx.storage.sql
    ctx.blockConcurrencyWhile(async () => {
      this.migrate()
      this.sql.exec(SCHEMA)
      this.loadBackends()
    })
    // Keep-alive pings are answered without waking the object.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'))
  }

  /** A project from before backends: its key becomes its first backend (see `REKEYED`). */
  private migrate() {
    const columns = this.sql.exec<{ name: string }>('PRAGMA table_info(issues)').toArray()
    if (columns.length === 0 || columns.some((c) => c.name === 'backend')) return
    const id = randomHex(4)
    this.ctx.storage.transactionSync(() => {
      for (const table of Object.keys(REKEYED)) this.sql.exec(`ALTER TABLE ${table} RENAME TO ${table}_v1`)
      this.sql.exec('DROP INDEX IF EXISTS issues_recent')
      // A constant default adds the column without rewriting the rows; inserts always set it.
      this.sql.exec(`ALTER TABLE requests ADD COLUMN backend TEXT NOT NULL DEFAULT '${id}'`)
      this.sql.exec(SCHEMA)
      for (const [table, columns] of Object.entries(REKEYED)) {
        this.sql.exec(`INSERT INTO ${table} (backend, ${columns}) SELECT ?, ${columns} FROM ${table}_v1`, id)
        this.sql.exec(`DROP TABLE ${table}_v1`)
      }
      const key = this.meta('key')
      if (key) {
        this.sql.exec(
          'INSERT INTO backends (id, name, key, orm, created_at) VALUES (?, ?, ?, ?, ?)',
          id,
          this.meta('name') ?? 'Backend',
          key,
          this.meta('orm'),
          this.meta('created_at') ?? new Date().toISOString(),
        )
      }
      this.sql.exec("DELETE FROM meta WHERE key IN ('key', 'orm')")
    })
  }

  // ───────────────────────────── identity and settings ─────────────────────────────

  private meta(key: string): string | null {
    const row = this.sql.exec<{ value: string }>('SELECT value FROM meta WHERE key = ?', key).toArray()[0]
    return row?.value ?? null
  }

  private setMeta(key: string, value: string) {
    this.sql.exec('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)', key, value)
  }

  private settings(): ProjectSettings {
    const raw = this.meta('settings')
    return { ...DEFAULT_SETTINGS, ...(raw ? (JSON.parse(raw) as Partial<ProjectSettings>) : {}) }
  }

  /** Set up a new project, with no backend yet. Fails if this object already is one. */
  async create(id: string, name: string): Promise<void> {
    if (this.meta('id')) throw new Error('Project already exists')
    this.ctx.storage.transactionSync(() => {
      this.setMeta('id', id)
      this.setMeta('name', name)
      this.setMeta('created_at', new Date().toISOString())
    })
    // Daily housekeeping (old statistics).
    this.setMeta('housekeeping_at', String(Date.now() + 24 * HOUR_MS))
    await this.ctx.storage.setAlarm(Date.now() + 24 * HOUR_MS)
  }

  /** `null` when this object isn't a project. `origin` is the backend's public URL, for the DSNs. */
  async info(origin: string): Promise<ProjectInfo | null> {
    const id = this.meta('id')
    if (!id) return null
    const url = new URL(origin)
    return {
      id,
      name: this.meta('name') ?? id,
      backends: this.backendRows.map(
        (b): Backend => ({
          id: b.id,
          name: b.name,
          dsn: b.key ? `${url.protocol}//${b.key}@${url.host}/${id}` : null,
          orm: b.orm,
          createdAt: b.createdAt,
          lastSeen: this.lastSeen.get(b.id) ?? b.lastSeen,
        }),
      ),
      settings: this.settings(),
      createdAt: this.meta('created_at') ?? '',
    }
  }

  async rename(name: string): Promise<void> {
    if (!this.meta('id')) throw new Error('No such project')
    this.setMeta('name', name)
  }

  async updateSettings(patch: Partial<ProjectSettings>): Promise<ProjectSettings> {
    if (!this.meta('id')) throw new Error('No such project')
    const next = { ...this.settings() }
    const num = (v: unknown, min: number, max: number) =>
      typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : undefined
    next.slowMs = num(patch.slowMs, 1, 600_000) ?? next.slowMs
    next.loopMin = Math.round(num(patch.loopMin, 2, 1000) ?? next.loopMin)
    next.chatty = Math.round(num(patch.chatty, 2, 100_000) ?? next.chatty)
    next.largeRows = num(patch.largeRows, 1, 1e9) ?? next.largeRows
    next.liveSampleRate = num(patch.liveSampleRate, 0, 1) ?? next.liveSampleRate
    // From 5 seconds (as good as every request) to a day.
    next.resendMs = Math.round(num(patch.resendMs, 5_000, 86_400_000) ?? next.resendMs)
    this.setMeta('settings', JSON.stringify(next))
    return next
  }

  // ───────────────────────────── backends ─────────────────────────────

  private loadBackends() {
    this.backendRows = this.sql
      .exec('SELECT * FROM backends ORDER BY created_at, id')
      .toArray()
      .map((r) => ({
        id: String(r.id),
        name: String(r.name),
        key: (r.key as string | null) ?? null,
        orm: (r.orm as Orm | null) ?? null,
        createdAt: String(r.created_at),
        lastSeen: (r.last_seen as string | null) ?? null,
      }))
  }

  private nameTaken(name: string, except?: string): boolean {
    return this.backendRows.some((b) => b.id !== except && b.name.toLowerCase() === name.toLowerCase())
  }

  private keyTaken(key: string, except?: string): boolean {
    return this.backendRows.some((b) => b.id !== except && b.key === key)
  }

  /** Connect a backend: it gets its own DSN key. */
  async addBackend(name: string, key: string): Promise<BackendChange> {
    if (!this.meta('id')) return { ok: false, status: 404, message: 'No such project.' }
    if (this.backendRows.length >= MAX_BACKENDS) {
      return { ok: false, status: 409, message: `A project has at most ${MAX_BACKENDS} backends.` }
    }
    if (this.nameTaken(name)) return { ok: false, status: 409, message: `There’s already a backend called “${name}”.` }
    if (this.keyTaken(key)) return { ok: false, status: 409, message: 'Another backend uses that key.' }
    const id = randomHex(4)
    this.sql.exec('INSERT INTO backends (id, name, key, created_at) VALUES (?, ?, ?, ?)', id, name, key, new Date().toISOString())
    this.loadBackends()
    return { ok: true, id }
  }

  async renameBackend(id: string, name: string): Promise<BackendChange> {
    if (!this.backendRows.some((b) => b.id === id)) return { ok: false, status: 404, message: 'No such backend.' }
    if (this.nameTaken(name, id)) return { ok: false, status: 409, message: `There’s already a backend called “${name}”.` }
    this.sql.exec('UPDATE backends SET name = ? WHERE id = ?', name, id)
    this.loadBackends()
    return { ok: true, id }
  }

  /**
   * Replace a backend's DSN key (`null`: disconnect it). SDKs still using the old one are
   * refused from now on; its history stays.
   */
  async setBackendKey(id: string, key: string | null): Promise<BackendChange> {
    if (!this.backendRows.some((b) => b.id === id)) return { ok: false, status: 404, message: 'No such backend.' }
    if (key && this.keyTaken(key, id)) return { ok: false, status: 409, message: 'Another backend uses that key.' }
    this.sql.exec('UPDATE backends SET key = ? WHERE id = ?', key, id)
    this.loadBackends()
    return { ok: true, id }
  }

  /** The backend an SDK's key belongs to; every key is compared, in constant time. */
  private backendFor(key: string): BackendRow | null {
    let found: BackendRow | null = null
    for (const b of this.backendRows) if (b.key && sameSecret(key, b.key)) found = b
    return found
  }

  private seen(b: BackendRow) {
    const now = new Date().toISOString()
    this.lastSeen.set(b.id, now)
    if (b.lastSeen && b.lastSeen > new Date(Date.now() - HOUR_MS).toISOString()) return
    this.sql.exec('UPDATE backends SET last_seen = ? WHERE id = ?', now, b.id)
    b.lastSeen = now
  }

  // ───────────────────────────── ingest ─────────────────────────────

  /** Cheap pre-body check; `ingest()` repeats it after the body is read. */
  authorize(key: string): boolean {
    return this.backendFor(key) !== null
  }

  /** One SDK envelope: evaluate, remember, broadcast. Answers with the settings the SDK filters by. */
  async ingest(key: string, body: string): Promise<IngestResult> {
    const backend = this.backendFor(key)
    if (!backend) return { ok: false, status: 401, message: 'Unknown project or key: check the SDK’s DSN.' }
    const settings = this.settings()
    let d: Digest
    try {
      d = digest(body, backend.orm, settings)
    } catch (e) {
      return { ok: false, status: 400, message: String(e) }
    }
    if (d.orm && d.orm !== backend.orm) {
      this.sql.exec('UPDATE backends SET orm = ? WHERE id = ?', d.orm, backend.id)
      backend.orm = d.orm
    }
    this.seen(backend)

    const b = backend.id
    const live: LiveEvent[] = []
    let queued = 0
    this.ctx.storage.transactionSync(() => {
      for (const txn of d.transactions) {
        const at = iso(txn.start)
        const candidates: AlertCandidate[] = []
        const findings = this.recordFindings(b, d, txn, at, live, candidates)
        const request = this.recordRequest(b, d, txn, at, findings)
        live.push({ type: 'transaction', ...request })
        queued += this.queueAlerts(candidates, request.id)
      }
      this.recordRepeats(b, d)
      this.recordStats(b, d)
      this.recordRelease(b, d)
      this.recordSources(b, d.sources)
    })
    // One throughput event per reported period (an envelope may carry several).
    const periods = new Map<number, typeof d.stats>()
    for (const s of d.stats) periods.set(s.start, [...(periods.get(s.start) ?? []), s])
    for (const [start, rows] of periods) {
      live.push({
        type: 'throughput',
        backend: b,
        environment: d.environment,
        at: iso(start),
        periodMs: rows[0].periodMs,
        calls: rows.reduce((n, s) => n + s.calls, 0),
        totalMs: rows.reduce((n, s) => n + s.totalMs, 0),
        errors: rows.reduce((n, s) => n + s.errors, 0),
      })
    }
    this.broadcast(live)
    if (queued > 0) await this.alarmSoon()
    return { ok: true, config: settings }
  }

  /** Fold one request's findings into their issues; returns them for the live feed. */
  private recordFindings(
    b: string,
    d: Digest,
    txn: DigestedTransaction,
    at: string,
    live: LiveEvent[],
    candidates: AlertCandidate[],
  ): LiveFinding[] {
    if (txn.findings.length === 0) return []
    const statements = JSON.stringify(trimStatements(txn.statements, EVENT_STATEMENTS, STORED_SQL))
    return txn.findings.map((f) => {
      const { issue, isNew, regressed } = this.upsertIssue(b, d, txn, at, f)
      this.sql.exec('INSERT OR IGNORE INTO issue_routes (issue_id, transaction_name) VALUES (?, ?)', issue.id, txn.name)
      this.sql.exec(
        `INSERT INTO issue_events (issue_id, at, release, transaction_name, duration_ms, finding_json, statements_json)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        issue.id,
        at,
        d.release,
        txn.name,
        txn.durationMs,
        JSON.stringify(f.finding),
        statements,
      )
      this.sql.exec(
        `DELETE FROM issue_events WHERE issue_id = ?1 AND id NOT IN
           (SELECT id FROM issue_events WHERE issue_id = ?1 ORDER BY id DESC LIMIT ?2)`,
        issue.id,
        EVENTS_PER_ISSUE,
      )
      if (isNew || regressed) {
        live.push({ type: 'issue', issue, regressed })
        candidates.push({ issue, change: regressed ? 'regressed' : 'new', ...this.statementOf(txn, f.finding.fingerprint) })
      }
      return { issueId: issue.id, fingerprint: f.finding.fingerprint, kind: f.finding.kind, severity: f.finding.severity, title: f.finding.title }
    })
  }

  private upsertIssue(b: string, d: Digest, txn: DigestedTransaction, at: string, f: Found): { issue: Issue; isNew: boolean; regressed: boolean } {
    const finding: CaptureFinding = f.finding
    const fix = finding.fix ? JSON.stringify(finding.fix) : null
    const current = this.sql
      .exec(
        'SELECT id, status, severity, origins_json, resolved_at FROM issues WHERE backend = ? AND environment = ? AND key = ?',
        b,
        d.environment,
        finding.id,
      )
      .toArray()[0]
    if (!current) {
      const row = this.sql
        .exec(
          `INSERT INTO issues (backend, environment, key, kind, severity, title, detail, fingerprint, sample_sql, parent_sql,
             transaction_name, origins_json, fix_json, status, regressed, times_seen, occurrences, impact_ms,
             first_seen, last_seen, first_release, last_release)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'unresolved', 0, 1, ?, ?, ?, ?, ?, ?)
           RETURNING *`,
          b,
          d.environment,
          finding.id,
          finding.kind,
          finding.severity,
          finding.title,
          finding.detail,
          finding.fingerprint,
          f.sampleSql,
          f.parentSql,
          txn.name,
          JSON.stringify(mergeOrigins([], finding.origins)),
          fix,
          finding.occurrences,
          finding.impactMs,
          at,
          at,
          d.release,
          d.release,
        )
        .one()
      return { issue: issueFromRow(row), isNew: true, regressed: false }
    }
    const regressed = current.status === 'resolved' && this.cameBack(b, d, at, current.resolved_at as string | null)
    const severity =
      SEVERITY_RANK[finding.severity] > SEVERITY_RANK[String(current.severity)] ? finding.severity : String(current.severity)
    const origins = mergeOrigins(JSON.parse(String(current.origins_json)) as OriginCount[], finding.origins)
    const row = this.sql
      .exec(
        `UPDATE issues SET severity = ?, title = ?, detail = ?, sample_sql = ?, parent_sql = ?, transaction_name = ?,
           origins_json = ?, fix_json = ?,${regressed ? " status = 'unresolved', regressed = 1, resolved_at = NULL," : ''}
           times_seen = times_seen + 1, occurrences = occurrences + ?, impact_ms = impact_ms + ?,
           last_seen = MAX(last_seen, ?), first_release = COALESCE(first_release, ?), last_release = COALESCE(?, last_release)
         WHERE id = ? RETURNING *`,
        severity,
        finding.title,
        finding.detail,
        f.sampleSql,
        f.parentSql,
        txn.name,
        JSON.stringify(origins),
        fix,
        finding.occurrences,
        finding.impactMs,
        at,
        d.release,
        d.release,
        current.id,
      )
      .one()
    return { issue: issueFromRow(row), isNew: false, regressed }
  }

  /** Whether a resolved issue seen in a request that started `at` is back, or it's an echo from before the fix. */
  private cameBack(b: string, d: Digest, at: string, resolvedAt: string | null): boolean {
    const releases = this.sql
      .exec('SELECT release, first_seen FROM releases WHERE backend = ? AND environment = ? ORDER BY first_seen DESC', b, d.environment)
      .toArray()
      .map((r): ReleaseSeen => ({ release: String(r.release), firstSeenMs: Number(r.first_seen) }))
    return cameBack({ atMs: Date.parse(at), release: d.release }, resolvedAt ? Date.parse(resolvedAt) : null, releases, Date.now())
  }

  /**
   * Add the requests an SDK held back to the issues they showed: those already seen on the
   * same route, since the SDK's own check is broader than the evaluation. Only totals change:
   * reopening an issue takes a request that was sent. One write per issue and report.
   */
  private recordRepeats(b: string, d: Digest) {
    const totals = new Map<number, { requests: number; occurrences: number; impactMs: number; last: number }>()
    for (const r of d.repeats) {
      const found = this.sql
        .exec<{ id: number }>(
          `SELECT i.id FROM issues i JOIN issue_routes t ON t.issue_id = i.id AND t.transaction_name = ?
           WHERE i.backend = ? AND i.environment = ? AND i.key IN (${r.keys.map(() => '?').join(', ')})
           ORDER BY i.last_seen DESC LIMIT 1`,
          r.transaction,
          b,
          d.environment,
          ...r.keys,
        )
        .toArray()[0]
      if (!found) continue
      const t = totals.get(found.id) ?? { requests: 0, occurrences: 0, impactMs: 0, last: 0 }
      totals.set(found.id, {
        requests: t.requests + r.requests,
        occurrences: t.occurrences + r.occurrences,
        impactMs: t.impactMs + r.impactMs,
        last: Math.max(t.last, r.last),
      })
    }
    for (const [id, t] of totals) {
      this.sql.exec(
        `UPDATE issues SET times_seen = times_seen + ?, occurrences = occurrences + ?, impact_ms = impact_ms + ?,
           last_seen = MAX(last_seen, ?) WHERE id = ?`,
        t.requests,
        t.occurrences,
        t.impactMs,
        iso(t.last),
        id,
      )
    }
  }

  /** One row per request: the query history the dashboard lists and reports on. */
  private recordRequest(b: string, d: Digest, txn: DigestedTransaction, at: string, findings: LiveFinding[]): StoredRequest {
    const statements = trimStatements(txn.statements, HISTORY_STATEMENTS, HISTORY_SQL)
    const { id } = this.sql
      .exec<{ id: number }>(
        `INSERT INTO requests (backend, environment, release, name, at, duration_ms, db_ms, statements_json, findings_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
        b,
        d.environment,
        d.release,
        txn.name,
        at,
        txn.durationMs,
        txn.dbMs,
        JSON.stringify(statements),
        JSON.stringify(findings),
      )
      .one()
    if (id % HISTORY_TRIM_EVERY === 0) this.sql.exec('DELETE FROM requests WHERE id <= ?', id - HISTORY_REQUESTS)
    return {
      id,
      backend: b,
      environment: d.environment,
      release: d.release,
      name: txn.name,
      at,
      durationMs: txn.durationMs,
      dbMs: txn.dbMs,
      statements,
      findings,
    }
  }

  private recordStats(b: string, d: Digest) {
    if (d.stats.length === 0) return
    const nowMs = Date.now()
    const now = new Date(nowMs).toISOString()
    // Rows written are the free plan's scarcest resource: a known shape's `last_seen` is
    // refreshed at most daily (a skipped upsert writes nothing); its latest hour says the rest.
    const stale = new Date(nowMs - 24 * HOUR_MS).toISOString()
    const hours = new Map<number, typeof d.stats>()
    for (const s of d.stats) {
      this.sql.exec(
        `INSERT INTO query_shapes (backend, environment, fingerprint, sample_sql, kind, tables_json, last_seen)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (backend, environment, fingerprint) DO UPDATE SET last_seen = excluded.last_seen
         WHERE query_shapes.last_seen < ?`,
        b,
        d.environment,
        s.fingerprint,
        clip(s.sampleSql, STORED_SQL),
        s.kind,
        JSON.stringify(s.tables),
        now,
        stale,
      )
      const hour = hourOf(s.start, nowMs)
      const rows = hours.get(hour)
      if (rows) rows.push(s)
      else hours.set(hour, [s])
    }
    for (const [hour, rows] of hours) {
      const pending = this.sql
        .exec<{ shapes_json: string }>(
          'SELECT shapes_json FROM stats_pending WHERE backend = ? AND environment = ? AND hour = ?',
          b,
          d.environment,
          hour,
        )
        .toArray()[0]
      const shapes = merge(pending ? (JSON.parse(pending.shapes_json) as Shapes) : {}, rows)
      this.sql.exec(
        'INSERT OR REPLACE INTO stats_pending (backend, environment, hour, shapes_json) VALUES (?, ?, ?, ?)',
        b,
        d.environment,
        hour,
        JSON.stringify(shapes),
      )
      if (Object.keys(shapes).length >= MAX_PENDING_SHAPES) this.writeOutStats(hour, hour + 1)
    }
    this.writeOutStats(0, openHour(nowMs))
  }

  /** Give the shapes counted in the hours from `from` up to `to` (not included) their rows. Runs in a transaction. */
  private writeOutStats(from: number, to: number) {
    const pending = this.sql.exec('SELECT * FROM stats_pending WHERE hour >= ? AND hour < ?', from, to).toArray()
    if (pending.length === 0) return
    for (const p of pending) {
      for (const [fingerprint, totals] of Object.entries(JSON.parse(String(p.shapes_json)) as Shapes)) {
        this.sql.exec(
          `INSERT INTO query_stats (backend, environment, fingerprint, hour, calls, total_ms, max_ms, errors, rows)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (backend, environment, fingerprint, hour) DO UPDATE SET
             calls = calls + excluded.calls, total_ms = total_ms + excluded.total_ms,
             max_ms = MAX(max_ms, excluded.max_ms), errors = errors + excluded.errors, rows = rows + excluded.rows`,
          p.backend,
          p.environment,
          fingerprint,
          p.hour,
          ...totals,
        )
      }
    }
    this.sql.exec('DELETE FROM stats_pending WHERE hour >= ? AND hour < ?', from, to)
  }

  /** When each backend's environment first reported each release: the baselines of `regressions`. */
  private recordRelease(b: string, d: Digest) {
    if (!d.release) return
    const key = JSON.stringify([b, d.environment, d.release])
    if (this.knownReleases.has(key)) return
    this.sql.exec(
      'INSERT OR IGNORE INTO releases (backend, environment, release, first_seen) VALUES (?, ?, ?, ?)',
      b,
      d.environment,
      d.release,
      Date.now(),
    )
    this.knownReleases.add(key)
  }

  /** The latest code around each origin; unchanged code writes nothing. */
  private recordSources(b: string, sources: SourceSnippet[]) {
    const now = new Date().toISOString()
    for (const s of sources) {
      this.sql.exec(
        `INSERT INTO sources (backend, origin, first_line, lines_json, updated_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (backend, origin) DO UPDATE SET first_line = excluded.first_line, lines_json = excluded.lines_json,
           updated_at = excluded.updated_at
         WHERE sources.lines_json != excluded.lines_json OR sources.first_line != excluded.first_line`,
        b,
        s.origin,
        s.firstLine,
        JSON.stringify(s.lines),
        now,
      )
    }
  }

  /** One alarm does both jobs: daily housekeeping (`housekeeping_at`) and queued alert emails. */
  async alarm(): Promise<void> {
    if (Date.now() >= Number(this.meta('housekeeping_at') ?? 0)) {
      const cutoff = Math.floor(Date.now() / HOUR_MS) - STATS_RETENTION_HOURS
      // Hours of an app that went quiet: no report came to write them out.
      this.ctx.storage.transactionSync(() => this.writeOutStats(0, openHour(Date.now())))
      this.sql.exec('DELETE FROM query_stats WHERE hour < ?', cutoff)
      this.sql.exec('DELETE FROM sources WHERE rowid NOT IN (SELECT rowid FROM sources ORDER BY updated_at DESC LIMIT ?)', SOURCES_KEPT)
      this.sql.exec('DELETE FROM requests WHERE at < ?', new Date(Date.now() - HISTORY_DAYS * 24 * HOUR_MS).toISOString())
      this.setMeta('housekeeping_at', String(Date.now() + 24 * HOUR_MS))
    }
    try {
      await this.sendQueuedAlerts()
    } finally {
      await this.scheduleAlarm()
    }
  }

  /** The next alarm: the next housekeeping, or sooner for queued emails. */
  private async scheduleAlarm() {
    const housekeeping = Number(this.meta('housekeeping_at') ?? 0) || Date.now() + 24 * HOUR_MS
    const { next } = this.sql.exec<{ next: number | null }>('SELECT MIN(not_before) AS next FROM alert_queue').one()
    await this.ctx.storage.setAlarm(Math.max(Date.now(), Math.min(housekeeping, next ?? Number.POSITIVE_INFINITY)))
  }

  /** Wake up now for queued emails, unless an alarm already is due. */
  private async alarmSoon() {
    const at = await this.ctx.storage.getAlarm()
    if (at === null || at > Date.now()) await this.ctx.storage.setAlarm(Date.now())
  }

  // ───────────────────────────── email alerts ─────────────────────────────

  private storedAlerts(): StoredAlerts {
    if (!this.alertsCache) {
      const raw = this.meta('alerts')
      const saved = raw ? (JSON.parse(raw) as Partial<StoredAlerts>) : {}
      this.alertsCache = {
        smtp: { ...EMPTY_ALERTS.smtp, ...saved.smtp },
        rules: { ...EMPTY_ALERTS.rules, ...saved.rules },
        dashboardUrl: saved.dashboardUrl ?? null,
      }
    }
    return this.alertsCache
  }

  private lastDelivery(): AlertDelivery | null {
    const raw = this.meta('alerts_last')
    return raw ? (JSON.parse(raw) as AlertDelivery) : null
  }

  private recordDelivery(subject: string, ok: boolean, reply: string) {
    const last: AlertDelivery = { at: new Date().toISOString(), ok, reply: reply.slice(0, 500), subject: subject.slice(0, 300) }
    this.setMeta('alerts_last', JSON.stringify(last))
  }

  /** The settings as the dashboard sees them: never the password, only whether it's set. */
  async emailAlerts(): Promise<EmailAlerts | null> {
    if (!this.meta('id')) return null
    const { smtp, rules } = this.storedAlerts()
    return { smtp, rules, passwordSet: Boolean(this.meta('smtp_password')), last: this.lastDelivery() }
  }

  /** Save the dashboard's changes; `dashboardUrl` is where links in emails point. */
  async updateEmailAlerts(patch: EmailAlertsUpdate, dashboardUrl: string): Promise<AlertsChange> {
    if (!this.meta('id')) return { ok: false, status: 404, message: 'No such project.' }
    let next: StoredAlerts
    try {
      next = { ...mergeAlerts(this.storedAlerts(), patch), dashboardUrl }
    } catch (e) {
      if (e instanceof AlertSettingsError) return { ok: false, status: 400, message: e.message }
      throw e
    }
    this.ctx.storage.transactionSync(() => {
      this.setMeta('alerts', JSON.stringify(next))
      if (typeof patch?.password === 'string') {
        if (patch.password) this.setMeta('smtp_password', patch.password.slice(0, 1024))
        else this.sql.exec("DELETE FROM meta WHERE key = 'smtp_password'")
      }
      // Turned off: nothing queued goes out.
      if (!next.rules.enabled) this.sql.exec('DELETE FROM alert_queue')
    })
    this.alertsCache = next
    return { ok: true, alerts: (await this.emailAlerts()) as EmailAlerts }
  }

  private smtpServer(alerts: StoredAlerts): SmtpServer {
    const { smtp } = alerts
    return {
      host: smtp.host,
      port: smtp.port,
      security: smtp.security,
      username: smtp.username,
      password: this.meta('smtp_password') ?? '',
      hello: smtp.from.split('@')[1] || 'querylens',
    }
  }

  /** Send a test email with the saved settings: the server's reply, or where and why it failed. */
  async testEmail(): Promise<TestEmailReply> {
    const alerts = this.storedAlerts()
    const missing = notReady(alerts.smtp, Boolean(this.meta('smtp_password')))
    if (missing) return { ok: false, reply: missing }
    const mail = testMail(this.meta('name') ?? 'QueryLens', alerts.smtp)
    try {
      const [reply] = await sendMail(dial, this.smtpServer(alerts), [{ from: mail.from, to: mail.to, data: mime(mail) }])
      this.recordDelivery(mail.subject, true, reply)
      return { ok: true, reply }
    } catch (e) {
      const reply = e instanceof SmtpError ? e.message : String(e)
      this.recordDelivery(mail.subject, false, reply)
      return { ok: false, reply }
    }
  }

  /** The statement of a request a finding points at: its slowest run of the shape. */
  private statementOf(txn: DigestedTransaction, fingerprint: string): { seq: number | null; durationMs: number | null } {
    let slowest: CapturedStatement | null = null
    for (const s of txn.statements) if (s.fingerprint === fingerprint && (!slowest || s.durationMs > slowest.durationMs)) slowest = s
    if (!slowest) return { seq: null, durationMs: null }
    // The query report opens statements of the stored request, which keeps the first ones only.
    const stored = txn.statements.slice(0, HISTORY_STATEMENTS)
    const linked = stored.includes(slowest) ? slowest : stored.find((s) => s.fingerprint === fingerprint)
    return { seq: linked?.seq ?? null, durationMs: slowest.durationMs }
  }

  /** Queue the candidates that match the rules and aren't cooling down; returns how many. Runs in ingest's transaction. */
  private queueAlerts(candidates: AlertCandidate[], requestId: number): number {
    if (candidates.length === 0) return 0
    const { rules } = this.storedAlerts()
    if (!rules.enabled) return 0
    const now = Date.now()
    let queued = 0
    for (const c of candidates) {
      if (!matches(rules, c.issue, c.change)) continue
      const last = this.sql.exec<{ at: number }>('SELECT at FROM alert_sent WHERE issue_id = ?', c.issue.id).toArray()[0]
      if (!cooledDown(last?.at ?? null, now, rules.cooldownMinutes)) continue
      const { n } = this.sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM alert_queue').one()
      if (n >= ALERT_QUEUE_MAX) break
      this.sql.exec('INSERT OR REPLACE INTO alert_sent (issue_id, at) VALUES (?, ?)', c.issue.id, now)
      this.sql.exec(
        'INSERT INTO alert_queue (issue_id, change, request_id, seq, duration_ms, not_before) VALUES (?, ?, ?, ?, ?, ?)',
        c.issue.id,
        c.change,
        c.seq === null ? null : requestId,
        c.seq,
        c.durationMs,
        now,
      )
      queued++
    }
    return queued
  }

  /** Send what's due in the queue, in one SMTP session. A failure is retried a few times, then dropped. */
  private async sendQueuedAlerts() {
    const now = Date.now()
    const rows = this.sql.exec('SELECT * FROM alert_queue WHERE not_before <= ? ORDER BY id LIMIT ?', now, ALERTS_PER_RUN).toArray()
    if (rows.length === 0) return
    const alerts = this.storedAlerts()
    const projectId = this.meta('id')
    const missing = notReady(alerts.smtp, Boolean(this.meta('smtp_password')))
    if (!alerts.rules.enabled || missing || !projectId) {
      if (missing && alerts.rules.enabled) this.recordDelivery('Alert', false, `Not sent: ${missing}`)
      this.sql.exec('DELETE FROM alert_queue WHERE id <= ?', Number(rows[rows.length - 1].id))
      return
    }
    const project = { id: projectId, name: this.meta('name') ?? projectId }
    const batch: { id: number; attempts: number; subject: string; envelope: Envelope }[] = []
    for (const r of rows) {
      const detail = await this.issue(Number(r.issue_id))
      if (!detail || detail.issue.status === 'ignored') {
        this.sql.exec('DELETE FROM alert_queue WHERE id = ?', r.id)
        continue
      }
      const facts: AlertFacts = {
        project,
        backend: this.backendRows.find((b) => b.id === detail.issue.backend)?.name ?? null,
        issue: detail.issue,
        change: r.change as IssueChange,
        sql: detail.sampleSql,
        durationMs: r.duration_ms === null ? null : Number(r.duration_ms),
        report: r.request_id === null || r.seq === null ? null : { request: Number(r.request_id), seq: Number(r.seq) },
        dashboardUrl: alerts.dashboardUrl,
      }
      const mail = alertMail(facts, alerts.smtp)
      batch.push({ id: Number(r.id), attempts: Number(r.attempts), subject: mail.subject, envelope: { from: mail.from, to: mail.to, data: mime(mail) } })
    }
    if (batch.length === 0) return
    let sent = 0
    try {
      const replies = await sendMail(
        dial,
        this.smtpServer(alerts),
        batch.map((m) => m.envelope),
      )
      sent = replies.length
      this.recordDelivery(batch[batch.length - 1].subject, true, replies[replies.length - 1])
    } catch (e) {
      sent = e instanceof SmtpError ? e.sent : 0
      this.recordDelivery(batch[sent]?.subject ?? 'Alert', false, e instanceof SmtpError ? e.message : String(e))
    }
    this.ctx.storage.transactionSync(() => {
      batch.forEach((m, i) => {
        if (i < sent || m.attempts + 1 >= ALERT_TRIES) this.sql.exec('DELETE FROM alert_queue WHERE id = ?', m.id)
        else this.sql.exec('UPDATE alert_queue SET attempts = attempts + 1, not_before = ? WHERE id = ?', now + ALERT_RETRY_MS * 2 ** m.attempts, m.id)
      })
    })
  }

  // ───────────────────────────── reading ─────────────────────────────

  async issues(q: IssueQuery): Promise<Issue[]> {
    const order = {
      last_seen: 'last_seen DESC',
      first_seen: 'first_seen DESC',
      times_seen: 'times_seen DESC, last_seen DESC',
      impact: 'impact_ms DESC, last_seen DESC',
    }[q.sort ?? 'last_seen']
    const search = q.search?.trim() ? `%${q.search.trim()}%` : null
    return this.sql
      .exec(
        `SELECT * FROM issues
         WHERE (?1 IS NULL OR environment = ?1) AND (?2 IS NULL OR status = ?2)
           AND (?3 IS NULL OR title LIKE ?3 OR sample_sql LIKE ?3 OR origins_json LIKE ?3 OR transaction_name LIKE ?3)
           AND (?5 IS NULL OR backend = ?5)
         ORDER BY ${order} LIMIT ?4`,
        q.environment ?? null,
        q.status ?? null,
        search,
        Math.min(Math.max(q.limit ?? 100, 1), 500),
        q.backend ?? null,
      )
      .toArray()
      .map(issueFromRow)
  }

  async issue(id: number): Promise<IssueDetail | null> {
    const r = this.sql.exec('SELECT * FROM issues WHERE id = ?', id).toArray()[0]
    if (!r) return null
    return {
      issue: issueFromRow(r),
      fingerprint: String(r.fingerprint),
      sampleSql: String(r.sample_sql),
      parentSql: (r.parent_sql as string | null) ?? null,
      origins: JSON.parse(String(r.origins_json)) as OriginCount[],
      fix: r.fix_json ? JSON.parse(String(r.fix_json)) : null,
      resolvedAt: (r.resolved_at as string | null) ?? null,
    }
  }

  async setStatus(id: number, status: IssueStatus): Promise<IssueDetail | null> {
    this.sql.exec(
      `UPDATE issues SET status = ?2, resolved_at = CASE WHEN ?2 = 'resolved' THEN ?3 ELSE NULL END,
         regressed = CASE WHEN ?2 = 'unresolved' THEN regressed ELSE 0 END
       WHERE id = ?1`,
      id,
      status,
      new Date().toISOString(),
    )
    return this.issue(id)
  }

  /** The query history, newest first; `before` (a request id) pages back. */
  async requests(before: number | null, limit: number): Promise<StoredRequest[]> {
    return this.sql
      .exec('SELECT * FROM requests WHERE (?1 IS NULL OR id < ?1) ORDER BY id DESC LIMIT ?2', before, Math.min(Math.max(limit, 1), 500))
      .toArray()
      .map(requestFromRow)
  }

  async request(id: number): Promise<StoredRequest | null> {
    const r = this.sql.exec('SELECT * FROM requests WHERE id = ?', id).toArray()[0]
    return r ? requestFromRow(r) : null
  }

  async events(id: number, limit = EVENTS_PER_ISSUE): Promise<IssueEvent[]> {
    return this.sql
      .exec('SELECT * FROM issue_events WHERE issue_id = ? ORDER BY id DESC LIMIT ?', id, Math.min(Math.max(limit, 1), EVENTS_PER_ISSUE))
      .toArray()
      .map((r) => ({
        id: Number(r.id),
        at: String(r.at),
        release: (r.release as string | null) ?? null,
        transaction: (r.transaction_name as string | null) ?? null,
        durationMs: Number(r.duration_ms),
        finding: JSON.parse(String(r.finding_json)) as CaptureFinding,
        statements: JSON.parse(String(r.statements_json)) as CapturedStatement[],
      }))
  }

  /** Statement shapes (per backend) by total time over the last `hours`, or one shape when `fingerprint` is set. */
  async queries(
    q: { backend: string | null; environment: string | null; fingerprint: string | null },
    hours: number,
    limit = 50,
  ): Promise<QueryShape[]> {
    const since = Math.floor(Date.now() / HOUR_MS) - Math.min(Math.max(hours, 1), STATS_RETENTION_HOURS) + 1
    return this.sql
      .exec(
        `SELECT s.backend, s.fingerprint, MIN(q.sample_sql) AS sample_sql, MIN(q.kind) AS kind, MIN(q.tables_json) AS tables_json,
                SUM(s.calls) AS calls, SUM(s.total_ms) AS total_ms, MAX(s.max_ms) AS max_ms, SUM(s.errors) AS errors,
                SUM(s.rows) AS rows, MAX(q.last_seen) AS last_seen, MAX(s.last_hour) AS last_hour
         FROM ${statsPerShape(
           `SUM(s.calls) AS calls, SUM(s.total_ms) AS total_ms, MAX(s.max_ms) AS max_ms, SUM(s.errors) AS errors,
            SUM(s.rows) AS rows, MAX(s.hour) AS last_hour`,
           `(?1 IS NULL OR s.environment = ?1) AND s.hour >= ?2 AND (?4 IS NULL OR s.fingerprint = ?4)
            AND (?5 IS NULL OR s.backend = ?5)`,
         )} s JOIN query_shapes q USING (backend, environment, fingerprint)
         GROUP BY s.backend, s.fingerprint ORDER BY SUM(s.total_ms) DESC LIMIT ?3`,
        q.environment,
        since,
        Math.min(Math.max(limit, 1), 500),
        q.fingerprint,
        q.backend,
      )
      .toArray()
      .map((r) => {
        const calls = Number(r.calls)
        const totalMs = Number(r.total_ms)
        return {
          backend: String(r.backend),
          fingerprint: String(r.fingerprint),
          sampleSql: String(r.sample_sql),
          kind: r.kind as QueryShape['kind'],
          tables: JSON.parse(String(r.tables_json)) as string[],
          calls,
          totalMs,
          meanMs: calls > 0 ? totalMs / calls : 0,
          maxMs: Number(r.max_ms),
          errors: Number(r.errors),
          rows: Number(r.rows),
          lastSeen: [String(r.last_seen), new Date(Number(r.last_hour) * HOUR_MS).toISOString()].sort()[1],
        }
      })
  }

  // ───────────────────────────── fixing ─────────────────────────────

  /** What a coding agent or a model needs to fix an issue. */
  async issueContext(id: number): Promise<IssueContext | null> {
    const detail = await this.issue(id)
    const projectId = this.meta('id')
    if (!detail || !projectId) return null
    const [latest] = await this.events(id, 1)
    const backend = this.backendRows.find((b) => b.id === detail.issue.backend)
    return {
      project: { id: projectId, name: this.meta('name') ?? projectId },
      backend: backend ? { id: backend.id, name: backend.name, orm: backend.orm } : null,
      detail,
      latest: latest ?? null,
      sources: this.sourcesFor(detail.issue.backend, detail.origins.slice(0, SOURCES_PER_ISSUE).map((o) => o.origin)),
    }
  }

  /** The code around one line of a backend, when its SDK sent it. */
  async source(backend: string, origin: string): Promise<SourceSnippet | null> {
    return this.sourcesFor(backend, [origin])[0] ?? null
  }

  private sourcesFor(backend: string, origins: string[]): SourceSnippet[] {
    if (origins.length === 0) return []
    return this.sql
      .exec(`SELECT * FROM sources WHERE backend = ? AND origin IN (${origins.map(() => '?').join(', ')})`, backend, ...origins)
      .toArray()
      .map((r) => ({ origin: String(r.origin), firstLine: Number(r.first_line), lines: JSON.parse(String(r.lines_json)) as string[] }))
      .sort((a, b) => origins.indexOf(a.origin) - origins.indexOf(b.origin))
  }

  /** The stored suggestion for an issue, and the hash of the context it was written from. */
  async storedSuggestion(issueId: number): Promise<{ inputHash: string; suggestion: Suggestion } | null> {
    const r = this.sql.exec('SELECT input_hash, suggestion_json FROM suggestions WHERE issue_id = ?', issueId).toArray()[0]
    return r ? { inputHash: String(r.input_hash), suggestion: JSON.parse(String(r.suggestion_json)) as Suggestion } : null
  }

  async saveSuggestion(suggestion: Suggestion, inputHash: string): Promise<void> {
    this.sql.exec(
      'INSERT OR REPLACE INTO suggestions (issue_id, input_hash, suggestion_json) VALUES (?, ?, ?)',
      suggestion.issueId,
      inputHash,
      JSON.stringify(suggestion),
    )
  }

  // ───────────────────────────── regressions ─────────────────────────────

  /**
   * Statement shapes that got slower or started failing in one backend's `environment` (see
   * analysis/regressions.ts). Backends deploy on their own, so each is judged against its own releases.
   */
  async regressions(backend: string, environment: string, nowMs = Date.now()): Promise<RegressionReport> {
    const releases = this.sql
      .exec(
        'SELECT release, first_seen FROM releases WHERE backend = ? AND environment = ? ORDER BY first_seen DESC LIMIT 2',
        backend,
        environment,
      )
      .toArray()
      .map((r): ReleaseSeen => ({ release: String(r.release), firstSeenMs: Number(r.first_seen) }))
    const c = comparison(releases, nowMs)
    const shapes = this.sql
      .exec(
        `SELECT s.fingerprint, MIN(q.sample_sql) AS sample_sql, MIN(q.kind) AS kind, MIN(q.tables_json) AS tables_json,
           SUM(b_calls) AS b_calls, SUM(b_ms) AS b_ms, SUM(b_errors) AS b_errors, SUM(b_hours) AS b_hours,
           SUM(a_calls) AS a_calls, SUM(a_ms) AS a_ms, SUM(a_errors) AS a_errors, SUM(a_hours) AS a_hours
         FROM ${statsPerShape(
           `SUM(CASE WHEN s.hour < ?3 THEN s.calls ELSE 0 END) AS b_calls,
            SUM(CASE WHEN s.hour < ?3 THEN s.total_ms ELSE 0 END) AS b_ms,
            SUM(CASE WHEN s.hour < ?3 THEN s.errors ELSE 0 END) AS b_errors,
            SUM(CASE WHEN s.hour < ?3 THEN s.first ELSE 0 END) AS b_hours,
            SUM(CASE WHEN s.hour >= ?4 THEN s.calls ELSE 0 END) AS a_calls,
            SUM(CASE WHEN s.hour >= ?4 THEN s.total_ms ELSE 0 END) AS a_ms,
            SUM(CASE WHEN s.hour >= ?4 THEN s.errors ELSE 0 END) AS a_errors,
            SUM(CASE WHEN s.hour >= ?4 THEN s.first ELSE 0 END) AS a_hours`,
           's.environment = ?1 AND s.hour >= ?2 AND (s.hour < ?3 OR s.hour >= ?4) AND s.backend = ?5',
         )} s JOIN query_shapes q USING (backend, environment, fingerprint)
         GROUP BY s.fingerprint`,
        environment,
        c.beforeFrom,
        c.beforeTo,
        c.afterFrom,
        backend,
      )
      .toArray()
      .map(
        (r): ShapeTotals => ({
          fingerprint: String(r.fingerprint),
          sampleSql: String(r.sample_sql),
          kind: r.kind as ShapeTotals['kind'],
          tables: JSON.parse(String(r.tables_json)) as string[],
          before: { calls: Number(r.b_calls), totalMs: Number(r.b_ms), errors: Number(r.b_errors), hours: Number(r.b_hours) },
          after: { calls: Number(r.a_calls), totalMs: Number(r.a_ms), errors: Number(r.a_errors), hours: Number(r.a_hours) },
        }),
      )
    const regressions: Regression[] = judge(shapes)
      .slice(0, REGRESSIONS)
      .map((r, i) => ({ ...r, latest: i < REGRESSION_LINKS ? this.latestRun(backend, environment, r.fingerprint) : null }))
    return { backend, environment, baseline: c.baseline, regressions }
  }

  /** The newest stored run of a statement shape among the latest requests, to link to. */
  private latestRun(backend: string, environment: string, fingerprint: string): { request: number; seq: number } | null {
    const r = this.sql
      .exec(
        `SELECT id, statements_json FROM requests
         WHERE backend = ? AND environment = ? AND id > (SELECT COALESCE(MAX(id), 0) - ? FROM requests)
           AND instr(statements_json, ?) > 0
         ORDER BY id DESC LIMIT 1`,
        backend,
        environment,
        LINK_SEARCH_REQUESTS,
        `"fingerprint":${JSON.stringify(fingerprint)}`,
      )
      .toArray()[0]
    if (!r) return null
    const statements = JSON.parse(String(r.statements_json)) as CapturedStatement[]
    const run = statements.findLast((s) => s.fingerprint === fingerprint)
    return run ? { request: Number(r.id), seq: run.seq } : null
  }

  async environments(): Promise<string[]> {
    return this.sql
      .exec<{ environment: string }>(
        'SELECT environment FROM issues UNION SELECT environment FROM query_shapes ORDER BY 1',
      )
      .toArray()
      .map((r) => r.environment)
  }

  /** Each backend and environment with statistics: what regressions are judged per. */
  async streams(): Promise<{ backend: string; environment: string }[]> {
    return this.sql
      .exec<{ backend: string; environment: string }>('SELECT DISTINCT backend, environment FROM query_shapes ORDER BY 1, 2')
      .toArray()
  }

  // ───────────────────────────── live feed ─────────────────────────────

  /** A dashboard's WebSocket (the Worker has checked its token). */
  async fetch(request: Request): Promise<Response> {
    if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
      return new Response('Expected a WebSocket', { status: 426 })
    }
    const { 0: client, 1: server } = new WebSocketPair()
    this.ctx.acceptWebSocket(server)
    server.send(JSON.stringify({ type: 'hello', connections: this.ctx.getWebSockets().length }))
    const protocol = request.headers.get('sec-websocket-protocol')?.split(',')[0]?.trim()
    return new Response(null, {
      status: 101,
      webSocket: client,
      headers: protocol ? { 'Sec-WebSocket-Protocol': protocol } : undefined,
    })
  }

  async webSocketMessage(): Promise<void> {
    // Dashboards only listen; pings are auto-answered.
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    try {
      ws.close(code, reason)
    } catch {
      // Already closed.
    }
  }

  private broadcast(events: LiveEvent[]) {
    if (events.length === 0) return
    const sockets = this.ctx.getWebSockets()
    if (sockets.length === 0) return
    const message = JSON.stringify({ type: 'batch', events })
    for (const ws of sockets) {
      try {
        ws.send(message)
      } catch {
        // A closing socket; the runtime will call webSocketClose.
      }
    }
  }
}
