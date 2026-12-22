// Whether a resolved issue seen in a request has come back. Two sightings prove nothing about
// the fix: a request that started before the issue was resolved (SDKs send in the background,
// and retry), and one from an instance still on an older release while a new one rolls out.
// Pure.
import type { ReleaseSeen } from '../analysis/regressions'

/** How long after a release first reports an older one may still be running. Past that, it's a rollback. */
export const ROLLOUT_MS = 3_600_000

export interface Sighting {
  /** When the request started, epoch ms. */
  atMs: number
  release: string | null
}

/** `releases`: the environment's, any order. `resolvedAtMs` null: unknown, so any sighting counts. */
export function cameBack(s: Sighting, resolvedAtMs: number | null, releases: ReleaseSeen[], nowMs: number): boolean {
  if (resolvedAtMs !== null && s.atMs < resolvedAtMs) return false
  const own = releases.find((r) => r.release === s.release)
  // No release, or one never seen before: the newest there is.
  if (!own) return true
  return !releases.some((r) => r.firstSeenMs > own.firstSeenMs && nowMs - r.firstSeenMs < ROLLOUT_MS)
}
