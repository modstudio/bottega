// concern: migration guard cleanup
/** Clears a migration guard after its work and reports a cleanup failure without hiding the first one. */

function cleanupFailureMessage(failure: unknown, cleanupError: unknown): string {
  const original = failure instanceof Error ? failure.message : String(failure)
  const cleanup = cleanupError instanceof Error ? cleanupError.message : String(cleanupError)
  return `${original}; clearing the migration guard also failed: ${cleanup}`
}

export function runWithCleanup(apply: () => void, cleanup: () => void): void {
  let failure: unknown
  try {
    apply()
  } catch (error) {
    failure = error
  }
  try {
    cleanup()
  } catch (cleanupError) {
    if (failure) throw new Error(cleanupFailureMessage(failure, cleanupError))
    throw cleanupError
  }
  if (failure) throw failure
}

export async function runWithCleanupAsync(
  apply: () => Promise<void>,
  cleanup: () => void,
): Promise<void> {
  let failure: unknown
  try {
    await apply()
  } catch (error) {
    failure = error
  }
  try {
    cleanup()
  } catch (cleanupError) {
    if (failure) throw new Error(cleanupFailureMessage(failure, cleanupError))
    throw cleanupError
  }
  if (failure) throw failure
}
