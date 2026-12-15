// concern: ref-guard-refusals
/** Knows the refusals for installing the shared ref guard hooks, one builder and one code per condition; it must not know git, hook files or run records. */
import { refusal } from '../../../shared/refusal.ts'
import { RefusalError } from '../refusal-error.ts'

const RETRY_AFTER_REMOVAL = 'then start the run again'

const inspectAndRemove = (installed: string): string =>
  `inspect ${installed}, remove it yourself once it holds nothing you need, ${RETRY_AFTER_REMOVAL}`

/** The refusal for a ref guard hooks directory whose installed hook does not verify. */
export function refGuardUnverifiedHooksRefusal(hookDir: string): RefusalError {
  return new RefusalError(
    refusal(
      'ref-guard.hooks-unverified',
      `refusing to expose unverified shared ref guard hooks path: ${hookDir}`,
      {
        kind: 'edit',
        text: `remove ${hookDir} yourself so the guard installs again, ${RETRY_AFTER_REMOVAL}`,
      },
    ),
  )
}

/** The refusal for a ref guard hook directory that is a symlink. */
export function refGuardHookDirSymlinkRefusal(hookDir: string): RefusalError {
  return new RefusalError(
    refusal(
      'ref-guard.hook-dir-symlink',
      `refusing shared ref guard hook directory symlink: ${hookDir}`,
      { kind: 'edit', text: `remove the symlink ${hookDir} yourself, ${RETRY_AFTER_REMOVAL}` },
    ),
  )
}

/** The refusal for an original reference-transaction hook whose path cannot be resolved. */
export function refGuardOriginalHookUnresolvedRefusal(originalHook: string): RefusalError {
  return new RefusalError(
    refusal(
      'ref-guard.original-hook-unresolved',
      `refusing shared ref guard wrapper: original hook cannot be resolved: ${originalHook}`,
      {
        kind: 'edit',
        text: `repair or remove the dangling hook ${originalHook} yourself, ${RETRY_AFTER_REMOVAL}`,
      },
    ),
  )
}

/** The refusal for an original hook that resolves to the guard's own installed path. */
export function refGuardOriginalHookOwnPathRefusal(installed: string): RefusalError {
  return new RefusalError(
    refusal(
      'ref-guard.original-hook-own-path',
      `refusing shared ref guard wrapper: original hook resolves to its own path ${installed}`,
      {
        kind: 'edit',
        text: `point core.hooksPath at a hooks directory whose reference-transaction hook is not ${installed}, ${RETRY_AFTER_REMOVAL}`,
      },
    ),
  )
}

/** The refusal for an original hook that is already the tracked shared guard. */
export function refGuardOriginalHookIsGuardRefusal(
  originalHook: string,
  guard: string,
): RefusalError {
  return new RefusalError(
    refusal(
      'ref-guard.original-hook-is-guard',
      `refusing shared ref guard wrapper: original hook ${originalHook} resolves to tracked shared guard ${guard}`,
      {
        kind: 'edit',
        text: `remove ${originalHook} yourself so the guard wraps no copy of itself, ${RETRY_AFTER_REMOVAL}`,
      },
    ),
  )
}

/** The refusal for an installed hook that would be replaced by the wrapper. */
export function refGuardHookReplaceRefusal(installed: string, target: string): RefusalError {
  return new RefusalError(
    refusal(
      'ref-guard.hook-replace-existing',
      `refusing to replace existing shared ref guard hook ${installed} (resolves to ${target})`,
      {
        kind: 'edit',
        text: inspectAndRemove(installed),
      },
    ),
  )
}

/** The refusal for an installed hook the guard does not recognize. */
export function refGuardHookUnrecognizedRefusal(installed: string): RefusalError {
  return new RefusalError(
    refusal(
      'ref-guard.hook-unrecognized',
      `refusing to replace unrecognized shared ref guard hook ${installed}`,
      {
        kind: 'edit',
        text: inspectAndRemove(installed),
      },
    ),
  )
}
