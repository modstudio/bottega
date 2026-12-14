import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  chmodSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RefusalError } from '../refusal-error.ts'
import { editSettingsEnv, validateOwnedSettingsBody } from './settings.ts'
import { mergeSettingsEnv, readSettingsEnv, settingsEnvironmentFromJson } from './settings-env.ts'
import * as builders from './settings-file-refusals.ts'
import { readSettingsFile } from './settings-files.ts'
import { planSettingsWrite } from './settings-write.ts'

let root = ''
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'settings-file-refusals-'))
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

function refused(run: () => unknown): { code: string; remedies: number } {
  try {
    run()
  } catch (error) {
    if (error instanceof RefusalError)
      return { code: error.refusalDetail.code, remedies: error.refusalDetail.remedies.length }
    throw error
  }
  throw new Error('expected a refusal')
}

describe('settings refusals carry a code and one remedy', () => {
  test('every builder returns a settings code with a remedy and no two share a code', () => {
    const samples = [
      builders.pathNotRegularRefusal('p'),
      builders.pathSymlinkRefusal('p', 't'),
      builders.pathHardLinkRefusal('p'),
      builders.pathNotOpenableRefusal('p', new Error('x')),
      builders.secretsFileNotOwnedRefusal('p'),
      builders.secretsFileModeRefusal('p', 0o644),
      builders.secretsFileLineRefusal('p', 1),
      builders.secretsFileDuplicateRefusal('p', 'A'),
      builders.secretsFileQuoteRefusal('p', 1),
      builders.envImportShapeRefusal('p', 'file'),
      builders.envImportNameRefusal('1A'),
      builders.envImportValueRefusal('A'),
      builders.envImportConflictRefusal('A', 'p'),
      builders.restoreBackupUnrecognizedRefusal('b'),
      builders.restoreBackupTargetRefusal('b', 't'),
      builders.restoreBackupMetadataRefusal('b'),
      builders.restoreTargetMissingRefusal('t', 'b'),
      builders.restoreTargetChangedRefusal('t'),
      builders.writeChangedAfterPlanRefusal('p'),
      builders.backupsDirectoryRefusal('d'),
      builders.backupsDirectoryOwnerRefusal('d'),
    ].map((error) => error.refusalDetail)
    const codes = samples.map((sample) => sample.code)
    expect(new Set(codes).size).toBe(codes.length)
    for (const sample of samples) {
      expect(sample.code).toMatch(/^settings\.[a-z-]+$/)
      expect(sample.remedies).toHaveLength(1)
    }
    expect(builders.pathNotOpenableRefusal('p', 'why').cause).toBe('why')
  })

  test('one file-kind condition keeps one code across the settings file and the write path', () => {
    const directory = join(root, 'dir')
    mkdirSync(directory)
    expect(refused(() => readSettingsFile(directory)).code).toBe('settings.path-not-regular')
    const target = join(root, 'real.json')
    writeFileSync(target, '{}')
    const link = join(root, 'link.json')
    symlinkSync(target, link)
    expect(refused(() => readSettingsFile(link)).code).toBe('settings.path-symlink')
    expect(refused(() => planSettingsWrite(link, '{}\n')).code).toBe('settings.path-symlink')
    linkSync(target, join(root, 'twin.json'))
    expect(refused(() => planSettingsWrite(target, '{}\n')).code).toBe('settings.path-hard-linked')
  })

  test('secrets file and env import conditions refuse with their codes', () => {
    const secrets = join(root, 'settings.env')
    writeFileSync(secrets, 'A=1\n', { mode: 0o644 })
    chmodSync(secrets, 0o644)
    expect(refused(() => readSettingsEnv(secrets)).code).toBe('settings.secrets-file-mode')
    chmodSync(secrets, 0o600)
    writeFileSync(secrets, 'not a line\n', { mode: 0o600 })
    expect(refused(() => readSettingsEnv(secrets)).code).toBe('settings.secrets-file-line-invalid')
    writeFileSync(secrets, 'A=1\nA=2\n', { mode: 0o600 })
    expect(refused(() => readSettingsEnv(secrets)).code).toBe('settings.secrets-file-key-duplicate')
    writeFileSync(secrets, 'A="open\n', { mode: 0o600 })
    expect(refused(() => readSettingsEnv(secrets)).code).toBe('settings.secrets-file-quote-invalid')
    writeFileSync(secrets, 'A=1\n', { mode: 0o600 })
    expect(refused(() => mergeSettingsEnv(secrets, { A: '2' }, true)).code).toBe(
      'settings.env-value-conflict',
    )
    const source = join(root, 'source.json')
    writeFileSync(source, '[]')
    expect(refused(() => settingsEnvironmentFromJson(source)).code).toBe(
      'settings.env-import-shape',
    )
    writeFileSync(source, '{"env":{"1A":"x"}}')
    expect(refused(() => settingsEnvironmentFromJson(source)).code).toBe(
      'settings.env-name-invalid',
    )
    writeFileSync(source, '{"env":{"A":1}}')
    expect(refused(() => settingsEnvironmentFromJson(source)).code).toBe(
      'settings.env-value-not-string',
    )
  })

  test('settings body and env edits refuse with their codes', () => {
    expect(refused(() => validateOwnedSettingsBody('{')).code).toBe('settings.body-json-invalid')
    expect(refused(() => validateOwnedSettingsBody('{"nope":1}')).code).toBe(
      'settings.body-keys-invalid',
    )
    const owned = { permissions: {}, hooks: {}, envKeys: [] }
    expect(refused(() => editSettingsEnv(owned, { operation: 'set', name: 'A' })).code).toBe(
      'settings.env-value-required',
    )
    expect(
      refused(() => editSettingsEnv(owned, { operation: 'set', name: '1A', value: 'x' })).code,
    ).toBe('settings.env-name-invalid-operation')
  })
})
