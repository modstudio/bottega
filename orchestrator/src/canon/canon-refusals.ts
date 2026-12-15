// concern: canon-refusals
/** Knows the refusals for project canon import and hydration, user canon commands and the canon mirror's branch, worktree, pull request and landing conditions, one builder and one code per condition; it must not know stores, rows, trees or rendering. */
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { refusal } from '../../../shared/refusal.ts'
import { RefusalError } from '../refusal-error.ts'
import {
  EMPTY_PROJECT_CANON_IMPORT_REMEDY,
  EMPTY_PROJECT_CANON_STORE_CONDITION,
} from './canon-empty-store-refusal.ts'

/** The refusal for a project canon import whose tree holds no canon rows. */
export function canonImportNoRowsRefusal(requestedCwd: string): RefusalError {
  return new RefusalError(
    refusal(
      'canon.import-no-rows',
      `refusing canon import: no canon rows found under --cwd ${requestedCwd}`,
      { kind: 'edit', text: 'pass --cwd for a tree that holds rendered canon files' },
    ),
  )
}

/** The refusal for a rendered project row whose body differs from the global canon row of the same slug. */
export function canonImportRenderedDiffersRefusal(slug: string): RefusalError {
  return new RefusalError(
    refusal(
      'canon.import-rendered-differs-from-global',
      `refusing canon import: rendered ${slug} differs from canon/_/${slug}`,
      { kind: 'edit', text: `edit the global canon row canon/_/${slug}` },
    ),
  )
}

/** The refusal for a canon import whose desired set is empty; `scope` names whose canon it is. */
export function canonImportEmptySetRefusal(scope: 'project' | 'user'): RefusalError {
  return new RefusalError(
    refusal(
      'canon.import-empty-set',
      scope === 'user'
        ? 'refusing user canon import: desired canon set is empty'
        : 'refusing canon import: desired canon set is empty',
      {
        kind: 'edit',
        text:
          scope === 'user'
            ? 'add canon files to the Claude home and run the import again'
            : 'add canon files to the tree and run the import again',
      },
    ),
  )
}

/** The refusal for a project canon import that introduces findings; `findingsText` is the rendered findings list. */
export function canonImportFindingsRefusal(findingsText: string): RefusalError {
  return new RefusalError(
    refusal('canon.import-findings', findingsText, {
      kind: 'edit',
      text: 'fix the listed canon findings in the tree and run the import again',
    }),
  )
}

/** The refusal for a user canon import that introduces findings. */
export function userCanonImportFindingsRefusal(): RefusalError {
  return new RefusalError(
    refusal('canon.user-import-findings', 'refusing user canon import: introduced canon findings', {
      kind: 'edit',
      text: 'fix the canon findings in the Claude home files and run the import again',
    }),
  )
}

/** The refusal for a user canon import whose Claude home holds no canon files. */
export function userCanonImportNoFilesRefusal(homePath: string): RefusalError {
  return new RefusalError(
    refusal(
      'canon.user-import-no-files',
      `refusing user canon import: no canon files found under ${homePath}`,
      { kind: 'edit', text: `add canon files under ${homePath} and run the import again` },
    ),
  )
}

/** The refusal for canon hydration aimed at a registered main checkout. */
export function canonHydrateMainCheckoutRefusal(projectPath: string): RefusalError {
  return new RefusalError(
    refusal(
      'canon.hydrate-main-checkout',
      `refusing to hydrate registered main checkout ${projectPath}`,
      {
        kind: 'edit',
        text: 'pass --cwd for a worktree; canon hydration writes a disposable project tree, never the main checkout',
      },
    ),
  )
}

/** The refusal for project canon hydration against a store that holds no project canon while the tree has managed canon paths. */
export function canonHydrateEmptyProjectStoreRefusal(): RefusalError {
  return new RefusalError(
    refusal(
      'canon.hydrate-empty-project-store',
      `refusing canon hydrate: ${EMPTY_PROJECT_CANON_STORE_CONDITION}`,
      [
        {
          kind: 'edit',
          text: `keep the tree's canon by importing with \`${EMPTY_PROJECT_CANON_IMPORT_REMEDY}\``,
        },
        { kind: 'edit', text: 'or remove the managed canon files yourself' },
      ],
    ),
  )
}

/** The refusal for user canon hydration run from an orchestrator worker run; only the user runs it. */
export function userCanonHydrateWorkerRunRefusal(adopt = false): RefusalError {
  return new RefusalError(
    refusal(
      'canon.user-hydrate-from-worker',
      'refusing doc canon hydrate --user from an orchestrator worker run',
      {
        kind: 'edit',
        text: `ask the user to run ${PLATFORM_SLUG} doc canon hydrate --user${adopt ? ' --adopt' : ''}`,
      },
    ),
  )
}

/** The refusal for a canon mirror worktree that no recorded run owns. */
export function canonMirrorWorktreeUnownedRefusal(): RefusalError {
  return new RefusalError(
    refusal(
      'canon.mirror-worktree-unowned',
      'refusing unowned canon mirror worktree .claude/worktrees/canon-mirror; it was left intact',
      {
        kind: 'edit',
        text: 'inspect .claude/worktrees/canon-mirror, remove it yourself once it holds nothing you need, then run the canon mirror again',
      },
    ),
  )
}

/** The refusal for an owned canon mirror worktree whose run recorded no branch or base commit. */
export function canonMirrorWorktreeNoBranchRefusal(): RefusalError {
  return new RefusalError(
    refusal(
      'canon.mirror-worktree-no-branch-or-base',
      'refusing owned canon mirror worktree with no recorded branch or base',
      {
        kind: 'edit',
        text: 'inspect .claude/worktrees/canon-mirror, remove it yourself once it holds nothing you need, then run the canon mirror again',
      },
    ),
  )
}

/** The refusal for a local canon mirror branch at a tip the previous publication does not explain. */
export function canonMirrorBranchUnownedRefusal(
  branch: string,
  tip: string,
  expectedTip: string,
  expectedBase: string,
): RefusalError {
  return new RefusalError(
    refusal(
      'canon.mirror-branch-unowned',
      `refusing unowned local branch ${branch} at ${tip}; expected prior canon-mirror tip ${expectedTip} or base ${expectedBase}; it was left intact`,
      {
        kind: 'edit',
        text: `delete or rename the local branch ${branch} yourself once its commits are safe, then run the canon mirror again`,
      },
    ),
  )
}

/** The refusal for an open canon mirror pull request that does not match the branch the mirror expects. */
export function canonMirrorPullRequestForeignRefusal(
  number: number,
  expected: string,
  found: string,
): RefusalError {
  return new RefusalError(
    refusal(
      'canon.mirror-pr-foreign',
      `refusing foreign pull request ${number}: expected ${expected}, found ${found}`,
      {
        kind: 'edit',
        text: `close or retarget pull request ${number} yourself, then run the canon mirror again`,
      },
    ),
  )
}

/** The refusal for a canon mirror merge when the landing branch moved after checks passed. */
export function canonMirrorLandingMovedRefusal(): RefusalError {
  return new RefusalError(
    refusal(
      'canon.mirror-landing-branch-moved',
      'refusing merge because the landing branch moved after checks',
      {
        kind: 'edit',
        text: 'run the canon mirror again so its checks run against the new landing tip',
      },
    ),
  )
}

/** The refusal for a stored user canon row whose slug maps to no Claude home path. */
export function canonUserSlugNoHomeMappingRefusal(slug: string): RefusalError {
  return new RefusalError(
    refusal(
      'canon.user-slug-no-home-mapping',
      `refusing user canon slug with no Claude home mapping: ${slug}`,
      {
        kind: 'edit',
        text: `rename or remove the user canon row ${slug} so its slug maps to a Claude home path`,
      },
    ),
  )
}

/** The refusal for two canon rows that render to the same path. */
export function canonPathCollisionRefusal(first: string, second: string): RefusalError {
  return new RefusalError(
    refusal(
      'canon.path-collision',
      `refusing canon path collision: ${first} and ${second} render to the same path`,
      {
        kind: 'edit',
        text: `rename or remove ${first} or ${second} so the two render to different paths`,
      },
    ),
  )
}

/** The refusal for a stored canon row whose slug is not a canon path. */
export function canonNonCanonSlugRefusal(slug: string): RefusalError {
  return new RefusalError(
    refusal('canon.non-canon-slug', `refusing non-canon slug ${JSON.stringify(slug)}`, {
      kind: 'edit',
      text: `rename or remove the stored row ${JSON.stringify(slug)} so its slug is a canon path`,
    }),
  )
}
