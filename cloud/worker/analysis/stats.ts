// The hour being counted, before it becomes one row per statement shape. Rows written are the
// free plan's scarcest resource, and every SDK process reports every shape every few minutes:
// reports are merged into one stored row per backend, environment and hour (one write each,
// however many shapes), and the shapes get their own rows once the hour is over. Pure.
import type { StatRow } from '../../bindings/StatRow'
import { HOUR_MS } from './regressions.ts'

/** calls, total ms, max ms, errors, rows. */
export type Totals = [number, number, number, number, number]
/** Fingerprint → its totals: what the stored row holds, as JSON. */
export type Shapes = Record<string, Totals>

/** After an hour ends, how long reports about it are still expected: processes report at most 5 minutes late. */
const LATE_MS = 10 * 60_000
/** Shapes in one hour from which it's written out at once, so the merged row stays small. */
export const MAX_PENDING_SHAPES = 2000

/** The epoch hour a period counts towards; one that makes no sense, or is still to come, counts now. */
export function hourOf(startMs: number, nowMs: number): number {
  return Math.floor((Number.isFinite(startMs) && startMs > 0 && startMs < nowMs ? startMs : nowMs) / HOUR_MS)
}

/** The first hour still being counted: those before it can be written out. */
export function openHour(nowMs: number): number {
  return Math.floor((nowMs - LATE_MS) / HOUR_MS)
}

/** `shapes` with a report's statistics added. */
export function merge(shapes: Shapes, stats: StatRow[]): Shapes {
  const out: Shapes = { ...shapes }
  for (const s of stats) {
    const [calls, totalMs, maxMs, errors, rows] = out[s.fingerprint] ?? [0, 0, 0, 0, 0]
    out[s.fingerprint] = [calls + s.calls, totalMs + s.totalMs, Math.max(maxMs, s.maxMs), errors + s.errors, rows + s.rows]
  }
  return out
}
