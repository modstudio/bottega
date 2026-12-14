// concern: settings-file-refusals
/** Knows the refusals for settings file kinds, the secrets file, its import source and the settings backups, one builder and one code per condition; it must not know stores, rows or rendering. */
import { refusal } from '../../../shared/refusal.ts'
import { RefusalError } from '../refusal-error.ts'

/** What a refused file is called in the condition text. */
export type SettingsFileSubject = 'settings path' | 'settings secrets file'

/** The refusal for a path that is not a regular file. */
export function pathNotRegularRefusal(
  path: string,
  subject: SettingsFileSubject = 'settings path',
): RefusalError {
  return new RefusalError(
    refusal('settings.path-not-regular', `refusing ${subject} ${path}: expected a regular file`, {
      kind: 'edit',
      text: `replace ${path} with a regular file`,
    }),
  )
}

/** The refusal for a path that is a symbolic link; `target` names where the link points when known. */
export function pathSymlinkRefusal(path: string, target?: string): RefusalError {
  return new RefusalError(
    refusal(
      'settings.path-symlink',
      `refusing settings path ${path}: symbolic links are not allowed${target === undefined ? '' : ` (it targets ${target})`}`,
      { kind: 'edit', text: `replace the link at ${path} with a regular file` },
    ),
  )
}

/** The refusal for a path with more than one hard link. */
export function pathHardLinkRefusal(
  path: string,
  subject: SettingsFileSubject = 'settings path',
): RefusalError {
  return new RefusalError(
    refusal(
      'settings.path-hard-linked',
      `refusing ${subject} ${path}: hard links are not allowed`,
      { kind: 'edit', text: `replace ${path} with a copy that has a single link` },
    ),
  )
}

/** The refusal for a regular file that could not be opened; `cause` is the open error. */
export function pathNotOpenableRefusal(path: string, cause: unknown): RefusalError {
  const error = new RefusalError(
    refusal(
      'settings.path-not-openable',
      `refusing settings path ${path}: could not open a regular file`,
      { kind: 'edit', text: `replace ${path} with a regular file this user can read` },
    ),
  )
  error.cause = cause
  return error
}

/** The refusal for a secrets file the current user does not own. */
export function secretsFileNotOwnedRefusal(path: string): RefusalError {
  return new RefusalError(
    refusal(
      'settings.secrets-file-not-owned',
      `refusing settings secrets file ${path}: file is not owned by the current user`,
      { kind: 'edit', text: `make the current user the owner of ${path}` },
    ),
  )
}

/** The refusal for a secrets file whose mode lets the group or others in. */
export function secretsFileModeRefusal(path: string, mode: number): RefusalError {
  return new RefusalError(
    refusal(
      'settings.secrets-file-mode',
      `refusing settings secrets file ${path}: mode ${mode.toString(8).padStart(4, '0')} permits group or other access`,
      { kind: 'edit', text: `chmod 600 ${path}` },
    ),
  )
}

/** The refusal for a secrets file line that is neither blank, a comment nor NAME=value. */
export function secretsFileLineRefusal(path: string, line: number): RefusalError {
  return new RefusalError(
    refusal(
      'settings.secrets-file-line-invalid',
      `refusing settings secrets file ${path}: invalid line ${line}`,
      {
        kind: 'edit',
        text: `fix line ${line} of ${path} to read NAME=value, or start it with # to comment it out`,
      },
    ),
  )
}

/** The refusal for a secrets file that names one key twice. */
export function secretsFileDuplicateRefusal(path: string, name: string): RefusalError {
  return new RefusalError(
    refusal(
      'settings.secrets-file-key-duplicate',
      `refusing settings secrets file ${path}: duplicate key ${name}`,
      { kind: 'edit', text: `remove the extra ${name} line from ${path}` },
    ),
  )
}

/** The refusal for a secrets file value whose quotes do not close. */
export function secretsFileQuoteRefusal(path: string, line: number): RefusalError {
  return new RefusalError(
    refusal(
      'settings.secrets-file-quote-invalid',
      `refusing settings secrets file ${path}: invalid quoted value at line ${line}`,
      { kind: 'edit', text: `fix the quoting of the value at line ${line} of ${path}` },
    ),
  )
}

/** The refusal for an env import source whose top-level JSON is not an object. */
export function envImportNotObjectRefusal(path: string): RefusalError {
  return new RefusalError(
    refusal(
      'settings.env-import-not-object',
      `refusing settings env import: expected an object in ${path}`,
      {
        kind: 'edit',
        text: `write ${path} as a JSON object whose env key is an object of string values`,
      },
    ),
  )
}

/** The refusal for an env import source whose env key is not an object. */
export function envImportEnvNotObjectRefusal(path: string): RefusalError {
  return new RefusalError(
    refusal(
      'settings.env-import-env-not-object',
      `refusing settings env import: env must be an object in ${path}`,
      {
        kind: 'edit',
        text: `write ${path} as a JSON object whose env key is an object of string values`,
      },
    ),
  )
}

/** The refusal for an env variable name that is not valid; `surface` names the operation that met it, such as "env import". */
export function envNameInvalidRefusal(name: string, surface: string): RefusalError {
  return new RefusalError(
    refusal(
      'settings.env-name-invalid',
      surface === 'env import'
        ? `refusing settings ${surface}: invalid env name ${name}`
        : `refusing settings ${surface}: invalid name ${name}`,
      {
        kind: 'edit',
        text: `rename ${name} to start with a letter or underscore and use only letters, digits and underscores`,
      },
    ),
  )
}

/** The refusal for an env import source whose value is not a string. */
export function envImportValueRefusal(name: string): RefusalError {
  return new RefusalError(
    refusal(
      'settings.env-value-not-string',
      `refusing settings env import: ${name} must have a string value`,
      { kind: 'edit', text: `make the value of ${name} a string` },
    ),
  )
}

/** The refusal for an env import that would replace a different value already in the secrets file. */
export function envImportConflictRefusal(name: string, path: string): RefusalError {
  return new RefusalError(
    refusal(
      'settings.env-value-conflict',
      `refusing settings env import: ${name} already has a different value in ${path}`,
      { kind: 'edit', text: `reconcile ${name} without printing either value` },
    ),
  )
}

/** The refusal for a backup that is not a settings backup file in the backups directory. */
export function restoreBackupUnrecognizedRefusal(backup: string): RefusalError {
  return new RefusalError(
    refusal(
      'settings.restore-backup-unrecognized',
      `refusing settings restore: ${backup} is not a recognized settings backup`,
      { kind: 'edit', text: 'pass a backup file from the settings backups directory' },
    ),
  )
}

/** The refusal for a backup that is not a complete backup made for this target. */
export function restoreBackupTargetRefusal(backup: string, target: string): RefusalError {
  return new RefusalError(
    refusal(
      'settings.restore-backup-mismatch',
      `refusing settings restore: ${backup} is not a recognized complete backup for ${target}`,
      { kind: 'edit', text: `pass a complete backup that was made for ${target}` },
    ),
  )
}

/** The refusal for a backup whose contents no longer match its metadata. */
export function restoreBackupMetadataRefusal(backup: string): RefusalError {
  return new RefusalError(
    refusal(
      'settings.restore-backup-metadata-mismatch',
      `refusing settings restore: ${backup} does not match its metadata`,
      {
        kind: 'edit',
        text: 'pass a different backup, because this one was altered after it was written',
      },
    ),
  )
}

/** The refusal for a restore whose target file is gone. */
export function restoreTargetMissingRefusal(target: string, backup: string): RefusalError {
  return new RefusalError(
    refusal(
      'settings.restore-target-missing',
      `refusing settings restore: ${target} no longer exists`,
      {
        kind: 'edit',
        text: `copy ${backup} to ${target} yourself, because restore does not recreate a missing file`,
      },
    ),
  )
}

/** The refusal for a restore whose target was edited after the backup was installed. */
export function restoreTargetChangedRefusal(target: string): RefusalError {
  return new RefusalError(
    refusal(
      'settings.restore-target-changed',
      `refusing settings restore: ${target} changed after the backup was installed`,
      { kind: 'edit', text: 'inspect the later edits, or pass --force to discard them' },
    ),
  )
}

/** The refusal for a write whose target changed after it was planned. */
export function writeChangedAfterPlanRefusal(path: string): RefusalError {
  return new RefusalError(
    refusal(
      'settings.write-changed-after-plan',
      `refusing settings write: ${path} changed after planning`,
      { kind: 'edit', text: 'inspect the change and run the render command again' },
    ),
  )
}

/** The refusal for a settings backups path that is not a real directory. */
export function backupsDirectoryRefusal(directory: string): RefusalError {
  return new RefusalError(
    refusal(
      'settings.backups-dir-invalid',
      `refusing settings backups path ${directory}: expected a real directory`,
      {
        kind: 'edit',
        text: `replace ${directory} with a real directory owned by the current user`,
      },
    ),
  )
}

/** The refusal for a settings backups directory the current user does not own. */
export function backupsDirectoryOwnerRefusal(directory: string): RefusalError {
  return new RefusalError(
    refusal(
      'settings.backups-dir-not-owned',
      `refusing settings backups path ${directory}: not owned by the current user`,
      { kind: 'edit', text: `make the current user the owner of ${directory}` },
    ),
  )
}
