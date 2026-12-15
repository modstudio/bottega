// concern: user-canon-home-refusals
/** Knows the refusals for user canon home files, one builder and one code per condition; it must not know filesystems, stores or rendering. */
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { refusal } from '../../../shared/refusal.ts'
import { RefusalError } from '../refusal-error.ts'

/** The refusal for an unmarked home file whose content differs from the stored user canon row. */
export function homeFileUnmarkedDiffersRefusal(harness: string, path: string): RefusalError {
  return new RefusalError(
    refusal(
      'canon.user-home-unmarked-differs',
      `refusing to overwrite unmarked ${harness} home file ${path}: its content differs from user canon`,
      [
        {
          kind: 'edit',
          text: `keep the file (file wins): ${PLATFORM_SLUG} doc canon import --user`,
        },
        {
          kind: 'edit',
          text: `keep the store (store wins): ${PLATFORM_SLUG} doc canon hydrate --user --adopt`,
        },
      ],
    ),
  )
}

/** The refusal for a canon row whose home path has a missing parent outside the managed directories. */
export function homePathParentMissingRefusal(
  harness: string,
  rowPath: string,
  parent: string,
): RefusalError {
  return new RefusalError(
    refusal(
      'canon.user-home-parent-missing',
      `refusing ${harness} home path ${rowPath}: parent directory does not exist`,
      { kind: 'edit', text: `create the directory ${parent} yourself and run the hydrate again` },
    ),
  )
}

/** The refusal for a hard-linked home file, whether adopted or checked. */
export function homeFileHardLinkRefusal(harness: string, path: string): RefusalError {
  return new RefusalError(
    refusal(
      'canon.user-home-hard-link',
      `refusing ${harness} home file ${path}: hard links are not allowed`,
      { kind: 'edit', text: 'replace it with a singly linked regular file' },
    ),
  )
}

/** The refusal for a home path that is a link, the wrong type, or outside the home; `detail` says which. */
export function homePathUnsafeRefusal(harness: string, path: string, detail: string): RefusalError {
  return new RefusalError(
    refusal('canon.user-home-unsafe-path', `refusing ${harness} home path ${path}: ${detail}`, {
      kind: 'edit',
      text: 'replace the link with a regular file or directory',
    }),
  )
}

/** The refusal for a home file that changed between collection and write. */
export function homeFileChangedAfterCollectionRefusal(path: string): RefusalError {
  return new RefusalError(
    refusal(
      'canon.user-home-changed-after-collection',
      `refusing user canon hydrate: ${path} changed after collection`,
      { kind: 'edit', text: 'inspect the change and run the hydrate command again' },
    ),
  )
}
