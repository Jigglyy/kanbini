import { flushSync } from 'react-dom'
import { defaultScheduler, notifyManager } from '@tanstack/react-query'

/** Commit a React Query cache write and render it SYNCHRONOUSLY.
 *
 *  A plain `qc.setQueryData` - even wrapped in `flushSync` - renders a tick
 *  late: React Query's default scheduler (`systemSetTimeoutZero`) defers
 *  observer notifications to a macrotask. Two places can't wait that tick:
 *
 *  - A drop that reorders (a same-list card move, a list-column move). The
 *    reorder must be on screen before dnd-kit's drop-animation layout
 *    effect measures the source node, or it measures the OLD slot, glides
 *    the overlay back there, and the item snaps to its new slot afterwards
 *    ("goes to the new spot, snaps back, then lands"). See board.tsx.
 *  - A controlled input whose value lives in the cache (Settings > Window).
 *    React puts a clicked radio / checkbox back to its old value at the end
 *    of the event unless the new value has rendered by then, so it flashed
 *    unchecked for a frame (and a Playwright `check()` could read it then).
 *
 *  This swaps React Query to a synchronous scheduler just for the write, so
 *  `flushSync` re-renders the subscribers before returning, then restores
 *  the default. Scoped + restored in `finally` so no other notification
 *  stays synchronous (the async batching the drag perf work relies on is
 *  untouched outside this one call). */
export function flushCacheSync(write: () => void): void {
  notifyManager.setScheduler((cb) => cb())
  try {
    flushSync(write)
  } finally {
    notifyManager.setScheduler(defaultScheduler)
  }
}
