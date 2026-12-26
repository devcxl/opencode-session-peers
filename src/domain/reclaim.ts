/**
 * Reclaiming records that outlived their owner: the sweep only bounds storage
 * growth, because readers already ignore expired records. The wide margin is
 * deliberate — see ADR-0008.
 */

/** How many record lifetimes past expiry a key must sit before it is reclaimed. */
export const RECLAIM_MARGIN = 10

/**
 * `expiredAt` is when the record stopped being valid and `lifetimeMs` is how
 * long it was valid for, so the margin scales with the thing being reclaimed
 * instead of being a second number to keep in sync with the first.
 */
export function reclaimable(expiredAt: number, now: number, lifetimeMs: number): boolean {
  return now - expiredAt > lifetimeMs * RECLAIM_MARGIN
}
