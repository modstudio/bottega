// concern: setup-refusals
/** Knows the refusals for setup apply, the legacy PATH link, restore and the environment-name migration, one builder and one code per condition; it must not know stores, rows or rendering. */
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { refusal } from '../../../shared/refusal.ts'
import { RefusalError } from '../refusal-error.ts'

/** The refusal for a worktree recipe path that resolves outside the repository. */
export function recipePathOutsideRepositoryRefusal(root: string): RefusalError {
  return new RefusalError(
    refusal(
      'setup.recipe-path-outside-repository',
      `refusing worktree recipe path outside repository ${root}`,
      { kind: 'edit', text: `set the worktree recipe path to a location inside ${root}` },
    ),
  )
}

/** The refusal for a worktree recipe parent directory whose real path leaves the repository. */
export function recipeParentOutsideRepositoryRefusal(root: string): RefusalError {
  return new RefusalError(
    refusal(
      'setup.recipe-parent-outside-repository',
      `refusing worktree recipe parent outside repository ${root}`,
      {
        kind: 'edit',
        text: `replace the link in the recipe path with a directory inside ${root}`,
      },
    ),
  )
}

/** The refusal for a worktree recipe path component that is a symbolic link. */
export function recipePathSymlinkRefusal(path: string): RefusalError {
  return new RefusalError(
    refusal(
      'setup.recipe-path-symlink',
      `refusing worktree recipe path: ${path} is a symbolic link`,
      { kind: 'edit', text: `replace the link at ${path} with a directory` },
    ),
  )
}

/** The refusal for a worktree recipe path component that is not a directory. */
export function recipePathNotDirectoryRefusal(path: string): RefusalError {
  return new RefusalError(
    refusal(
      'setup.recipe-path-not-directory',
      `refusing worktree recipe path: ${path} is not a directory`,
      { kind: 'edit', text: `replace ${path} with a directory` },
    ),
  )
}

/** The refusal for a worktree recipe file that already exists. */
export function recipeExistsRefusal(path: string): RefusalError {
  return new RefusalError(
    refusal('setup.recipe-exists', `refusing to overwrite worktree recipe ${path}`, {
      kind: 'edit',
      text: `re-run ${PLATFORM_SLUG} machine setup plan`,
    }),
  )
}

/** The refusal for a legacy PATH entry that is not a removable leftover symlink. */
export function legacyPathNotRemovableRefusal(path: string): RefusalError {
  return new RefusalError(
    refusal(
      'setup.legacy-path-not-removable',
      `refusing to remove ${path}: it is not a removable leftover PATH symlink`,
      {
        kind: 'edit',
        text: `leave ${path} or remove it by hand if you own it, then re-run ${PLATFORM_SLUG} machine setup plan`,
      },
    ),
  )
}

/** The refusal for a legacy PATH link that now points somewhere other than the planned target. */
export function legacyPathRetargetedRefusal(path: string, target: string): RefusalError {
  return new RefusalError(
    refusal(
      'setup.legacy-path-retargeted',
      `refusing to remove ${path}: it now points at ${target}`,
      {
        kind: 'edit',
        text: `re-run ${PLATFORM_SLUG} machine setup plan and apply the new plan`,
      },
    ),
  )
}

/** The refusal for a restore whose recorded state file is absent at its new path. */
export function restoreStateFileAbsentRefusal(newPath: string): RefusalError {
  return new RefusalError(
    refusal(
      'setup.restore-state-file-absent',
      `refusing setup restore: recorded state file is absent: ${newPath}`,
      {
        kind: 'edit',
        text: `recover the recorded database at ${newPath}, then re-run ${PLATFORM_SLUG} machine setup restore`,
      },
    ),
  )
}

/** The refusal for a restore backup whose manifest is malformed. */
export function restoreManifestMalformedRefusal(directory: string): RefusalError {
  return new RefusalError(
    refusal(
      'setup.restore-manifest-malformed',
      `refusing setup restore: malformed manifest in ${directory}`,
      {
        kind: 'edit',
        text: `restore from a backup directory whose manifest.json is intact: ${PLATFORM_SLUG} machine setup restore <backup-dir>`,
      },
    ),
  )
}

/** The refusal for two environment names that both set one new name in the files; `first` and `second` locate them. */
export function environmentNameConflictRefusal(
  first: { name: string; path: string; line: number },
  second: { name: string; path: string; line: number },
  newName: string,
): RefusalError {
  return new RefusalError(
    refusal(
      'setup.environment-name-conflict',
      `refusing environment migration: ${first.name} in ${first.path} at line ${first.line} and ${second.name} in ${second.path} at line ${second.line} both set ${newName}`,
      {
        kind: 'edit',
        text: `delete ${second.path} line ${second.line}, then re-run ${PLATFORM_SLUG} machine setup apply`,
      },
    ),
  )
}

/** The refusal for a legacy environment name that remains in a file the migration cannot rewrite. */
export function environmentNameResidueRefusal(
  name: string,
  path: string,
  line: number,
): RefusalError {
  return new RefusalError(
    refusal(
      'setup.environment-name-residue',
      `refusing environment migration: ${name} remains in ${path} at line ${line}`,
      {
        kind: 'edit',
        text: `edit ${path} line ${line}, then re-run ${PLATFORM_SLUG} machine setup apply`,
      },
    ),
  )
}

/** The refusal for legacy and new environment names with different values in the running process; `names` lists the pairs. */
export function environmentProcessConflictRefusal(names: string): RefusalError {
  return new RefusalError(
    refusal(
      'setup.environment-process-conflict',
      `refusing environment migration: ${names} have different values in the running process`,
      {
        kind: 'edit',
        text: `unset one name from each pair, then re-run ${PLATFORM_SLUG} machine setup apply`,
      },
    ),
  )
}

/** The refusal for a setup migration or restore started from an orchestrator worker run; `command` is what the user runs. */
export function setupWorkerRunUserOnlyRefusal(
  action: 'migration' | 'restore',
  command: string,
): RefusalError {
  return new RefusalError(
    refusal(
      'setup.worker-run-user-only',
      `refusing setup ${action} from an orchestrator worker run`,
      { kind: 'edit', text: `ask the user to run ${command}` },
    ),
  )
}
