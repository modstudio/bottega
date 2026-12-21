// concern: collect freshness
/** Decides whether the slow-collection freshness stamp may be recorded. Must not know the store or the clock. */

/** The source legs whose completion the slow stamp vouches for. */
const SLOW_SOURCE_LEGS: readonly string[] = ['git', 'tasks']

/** The stamp is owed only when every slow source leg ran and succeeded; a leg that did not run or failed leaves its data reading stale. */
export function slowLegsCompleted(results: readonly { source: string; ok: boolean }[]): boolean {
  return SLOW_SOURCE_LEGS.every((leg) => results.some(({ source, ok }) => source === leg && ok))
}
