import { Database } from 'bun:sqlite'
import { afterEach, expect, test } from 'bun:test'
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FROZEN_STATE_NAMES, PLATFORM_SLUG } from '../../../shared/brand.ts'
import { LEGACY_ORCHESTRATOR_DATABASE } from '../../../shared/state-directory.ts'
import {
  environmentFileDecision,
  environmentFilesDecision,
  environmentMigrationMessage,
  environmentSettingsDecision,
  migrateOperatorEnvironment,
  prepareStateFileMigration,
  restoreOperatorEnvironmentBackup,
  reversePreparedStateFileMigration,
  staleInstalledPlistEnvironmentNames,
} from './setup-environment.ts'

const temporary: string[] = []
const adapters = () => ({
  platform: 'darwin' as const,
  migrateSecrets: async () => [],
  migrateRegister: async () => [],
  migrateSettings: async () => [],
  sealedValues: async () => ({}),
  rerenderSettings: async () => false,
  preflight: async () => {},
})
afterEach(() => {
  for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true })
})

const knownNoHolders = { kind: 'known' as const, holders: [] }

test('cancelling after preparation reverses the state-file move and removes its backup', async () => {
  const root = mkdtempSync(join(tmpdir(), 'setup-state-cancel-'))
  temporary.push(root)
  const directory = join(root, 'orchestrator')
  mkdirSync(directory, { recursive: true })
  const legacy = join(directory, LEGACY_ORCHESTRATOR_DATABASE)
  const current = join(directory, FROZEN_STATE_NAMES.orchestratorDatabase)
  writeFileSync(legacy, 'store')
  const prepared = await prepareStateFileMigration(
    { BOTTEGA_STATE_HOME: root },
    () => knownNoHolders,
  )

  await expect(
    reversePreparedStateFileMigration(prepared!, { stateFileHolders: () => knownNoHolders }),
  ).resolves.toContain('reversed state-file move')
  expect(readFileSync(legacy, 'utf8')).toBe('store')
  expect(() => statSync(current)).toThrow()
  expect(() => statSync(prepared!.directory)).toThrow()
})

test('setup restore reverses a recorded state-file move', async () => {
  const root = mkdtempSync(join(tmpdir(), 'setup-state-file-'))
  temporary.push(root)
  const directory = join(root, 'orchestrator')
  mkdirSync(directory, { recursive: true })
  const legacy = join(directory, LEGACY_ORCHESTRATOR_DATABASE)
  const current = join(directory, FROZEN_STATE_NAMES.orchestratorDatabase)
  const environment = join(root, '.zshenv')
  const originalEnvironment = 'export ORCH_RECORD_URL=before\n'
  writeFileSync(environment, originalEnvironment)
  const initial = new Database(legacy, { create: true })
  initial.exec(
    "PRAGMA journal_mode = WAL; CREATE TABLE entries(value TEXT); INSERT INTO entries VALUES ('before')",
  )
  initial.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  initial.close()
  const prepared = await prepareStateFileMigration(
    { BOTTEGA_STATE_HOME: root },
    () => knownNoHolders,
  )
  expect(statSync(current).isFile()).toBeTrue()

  const report = await migrateOperatorEnvironment(root, {
    ...adapters(),
    preparedStateFileMigration: prepared,
  })
  expect(readFileSync(environment, 'utf8')).toBe('export BOTTEGA_RECORD_URL=before\n')
  let restoreWriter: Database | null = null
  await restoreOperatorEnvironmentBackup(report.backupDirectory!, {
    restoreRegister: async () => {
      restoreWriter = new Database(current, { readwrite: true })
      restoreWriter.exec("INSERT INTO entries VALUES ('during restore')")
    },
    restoreSecrets: async () => {},
    restoreSettings: async () => {},
    checkpointAndCloseStore: () => {
      restoreWriter?.exec('PRAGMA wal_checkpoint(TRUNCATE)')
      restoreWriter?.close()
      restoreWriter = null
    },
    stateFileHolders: () => knownNoHolders,
  })
  expect(readFileSync(environment, 'utf8')).toBe(originalEnvironment)
  const restored = new Database(legacy, { readonly: true })
  expect(restored.query('SELECT value FROM entries ORDER BY rowid').all()).toEqual([
    { value: 'before' },
    { value: 'during restore' },
  ])
  restored.close()
  expect(() => statSync(current)).toThrow()
})

test('setup restore reports collision and holder refusals instead of calling the store absent', async () => {
  for (const refusal of ['collision', 'holder'] as const) {
    const root = mkdtempSync(join(tmpdir(), `setup-state-refusal-${refusal}-`))
    temporary.push(root)
    const directory = join(root, 'orchestrator')
    mkdirSync(directory, { recursive: true })
    const legacy = join(directory, LEGACY_ORCHESTRATOR_DATABASE)
    const environment = join(root, '.zshenv')
    writeFileSync(environment, 'export ORCH_RECORD_URL=before\n')
    writeFileSync(legacy, 'store')
    const prepared = await prepareStateFileMigration(
      { BOTTEGA_STATE_HOME: root },
      () => knownNoHolders,
    )
    const report = await migrateOperatorEnvironment(root, {
      ...adapters(),
      preparedStateFileMigration: prepared,
    })
    expect(readFileSync(environment, 'utf8')).toBe('export BOTTEGA_RECORD_URL=before\n')
    if (refusal === 'collision') writeFileSync(legacy, 'collision')
    let registerRestores = 0
    await expect(
      restoreOperatorEnvironmentBackup(report.backupDirectory!, {
        restoreRegister: async () => {
          registerRestores += 1
        },
        restoreSecrets: async () => {},
        restoreSettings: async () => {},
        stateFileHolders: () =>
          refusal === 'holder'
            ? { kind: 'known', holders: [{ pid: 42, command: 'mcp serve' }] }
            : knownNoHolders,
      }),
    ).rejects.toThrow(refusal === 'collision' ? 'both names exist' : 'pid 42 (mcp serve)')
    expect(readFileSync(environment, 'utf8')).toBe('export BOTTEGA_RECORD_URL=before\n')
    expect(registerRestores).toBe(0)
  }
})

test('renames an old assignment while preserving its value byte for byte', () => {
  const value = String.raw`"a value with $HOME = and \\ escapes" # retained`
  const input = `export ORCH_RECORD_URL=${value}\r\n`
  expect(environmentFileDecision(input)).toEqual({
    kind: 'replace',
    text: `export BOTTEGA_RECORD_URL=${value}\r\n`,
    names: ['BOTTEGA_RECORD_URL'],
  })
})

test('leaves a new assignment unchanged', () => {
  expect(environmentFileDecision('BOTTEGA_RECORD_URL=value\n')).toEqual({ kind: 'unchanged' })
})

test('refuses a file that holds both old and new names and identifies both lines', () => {
  expect(environmentFileDecision('ORCH_RECORD_URL=old\nBOTTEGA_RECORD_URL=new\n')).toEqual({
    kind: 'refuse',
    oldName: 'ORCH_RECORD_URL',
    oldLine: 1,
    newName: 'BOTTEGA_RECORD_URL',
    newLine: 2,
  })
})

test('refuses an inventoried old name left in comments or quoted text', () => {
  expect(environmentFileDecision('# ORCH_RECORD_URL=comment\n')).toEqual({
    kind: 'refuse-residue',
    name: 'ORCH_RECORD_URL',
    line: 1,
  })
  expect(environmentFileDecision('"ORCH_RECORD_URL=quoted"\n')).toEqual({
    kind: 'refuse-residue',
    name: 'ORCH_RECORD_URL',
    line: 1,
  })
})

test.each([
  ['readonly ORCH_RECORD_URL=value\n', 1],
  ['OTHER=x ORCH_RECORD_URL=value\n', 1],
  ['echo $ORCH_RECORD_URL\n', 1],
  [`echo \${ORCH_RECORD_URL}\n`, 1],
] as const)('refuses unsupported old-name residue in %s', (text, line) => {
  expect(environmentFileDecision(text)).toEqual({
    kind: 'refuse-residue',
    name: 'ORCH_RECORD_URL',
    line,
  })
})

test('renames an indented assignment', () => {
  expect(environmentFileDecision('  export ORCH_RECORD_URL=value\n')).toEqual({
    kind: 'replace',
    text: '  export BOTTEGA_RECORD_URL=value\n',
    names: ['BOTTEGA_RECORD_URL'],
  })
})

test.each([
  ['ORCH_DB', 'BOTTEGA_ORCHESTRATOR_DB'],
  ['ORCH_DB_APP', 'BOTTEGA_ORCHESTRATOR_DB_APP'],
  ['HUB_DB', 'BOTTEGA_HUB_DB'],
  ['HUB_PORT', 'BOTTEGA_HUB_PORT'],
  ['ORCH_RECORD_API_URL', 'BOTTEGA_RECORD_API_URL'],
  ['HUB_RECORD_API_URL', 'BOTTEGA_RECORD_API_URL'],
] as const)('maps the inventoried special case %s exactly', (oldName, newName) => {
  expect(environmentFileDecision(`${oldName}=value\n`)).toEqual({
    kind: 'replace',
    text: `${newName}=value\n`,
    names: [newName],
  })
})

test.each([
  ['ORCH_PORTS_WEB', 'BOTTEGA_PORTS_WEB'],
  ['ORCH_DB_REPLICA', 'BOTTEGA_ORCHESTRATOR_DB_REPLICA'],
  ['ORCH_ALLOC_CACHE', 'BOTTEGA_ALLOC_CACHE'],
] as const)('maps the dynamic family member %s', (oldName, newName) => {
  expect(environmentFileDecision(`${oldName}=value\n`)).toEqual({
    kind: 'replace',
    text: `${newName}=value\n`,
    names: [newName],
  })
})

test('finds a later residue when the first legacy-looking occurrence is embedded', () => {
  expect(environmentFileDecision('echo XHUB_DB $ORCH_DB_REPLICA\n')).toEqual({
    kind: 'refuse-residue',
    name: 'ORCH_DB_REPLICA',
    line: 1,
  })
})

test('leaves a non-inventoried legacy-looking name untouched', () => {
  expect(environmentFileDecision('HUB_FOO=x\n')).toEqual({ kind: 'unchanged' })
})

test('refuses two old names that converge on one new name', () => {
  expect(environmentFileDecision('ORCH_RECORD_API_URL=a\nHUB_RECORD_API_URL=b\n')).toEqual({
    kind: 'refuse',
    oldName: 'ORCH_RECORD_API_URL',
    oldLine: 1,
    newName: 'BOTTEGA_RECORD_API_URL',
    newLine: 2,
  })
})

test('refuses a mapped-name conflict across files before producing writes', () => {
  expect(
    environmentFilesDecision([
      { path: '/home/.zshrc', text: 'ORCH_RECORD_API_URL=a\n' },
      { path: '/home/.profile', text: 'BOTTEGA_RECORD_API_URL=b\n' },
    ]),
  ).toEqual({
    kind: 'refuse',
    first: { name: 'ORCH_RECORD_API_URL', line: 1, start: 0, end: 19, path: '/home/.zshrc' },
    second: {
      name: 'BOTTEGA_RECORD_API_URL',
      line: 1,
      start: 0,
      end: 22,
      path: '/home/.profile',
    },
    newName: 'BOTTEGA_RECORD_API_URL',
  })
})

test('refuses two old names that converge across separate files', () => {
  const decision = environmentFilesDecision([
    { path: '/home/.zshrc', text: 'ORCH_RECORD_API_URL=a\n' },
    { path: '/home/.profile', text: 'HUB_RECORD_API_URL=b\n' },
  ])
  expect(decision).toEqual({
    kind: 'refuse',
    first: { name: 'ORCH_RECORD_API_URL', line: 1, start: 0, end: 19, path: '/home/.zshrc' },
    second: { name: 'HUB_RECORD_API_URL', line: 1, start: 0, end: 18, path: '/home/.profile' },
    newName: 'BOTTEGA_RECORD_API_URL',
  })
})

test('renames repeated occurrences of the same old names across files', () => {
  expect(
    environmentFilesDecision([
      {
        path: '/home/.zshenv',
        text: 'export ORCH_RECORD_API_URL=a\nexport HUB_HOSTED_URL=b\n',
      },
      {
        path: '/home/.claude/.env',
        text: 'ORCH_RECORD_API_URL=a\nHUB_HOSTED_URL=b\n',
      },
    ]),
  ).toEqual({
    kind: 'replace',
    files: [
      {
        path: '/home/.zshenv',
        decision: {
          kind: 'replace',
          text: 'export BOTTEGA_RECORD_API_URL=a\nexport BOTTEGA_HOSTED_URL=b\n',
          names: ['BOTTEGA_HOSTED_URL', 'BOTTEGA_RECORD_API_URL'],
        },
      },
      {
        path: '/home/.claude/.env',
        decision: {
          kind: 'replace',
          text: 'BOTTEGA_RECORD_API_URL=a\nBOTTEGA_HOSTED_URL=b\n',
          names: ['BOTTEGA_HOSTED_URL', 'BOTTEGA_RECORD_API_URL'],
        },
      },
    ],
  })
})

test('renames repeated occurrences of one old name in one file', () => {
  expect(
    environmentFileDecision('ORCH_RECORD_API_URL=first\nORCH_RECORD_API_URL=second\n'),
  ).toEqual({
    kind: 'replace',
    text: 'BOTTEGA_RECORD_API_URL=first\nBOTTEGA_RECORD_API_URL=second\n',
    names: ['BOTTEGA_RECORD_API_URL'],
  })
})

test('rewrites inventoried and dynamic allocation names in nested register settings on word boundaries', () => {
  expect(
    environmentSettingsDecision({
      notes: 'use $ORCH_PORTS_WEB with ORCH_DB; leave XHUB_DB and HUB_FOO alone',
      worktree: { serve: ['ORCH_PORTS_API', 'ORCH_PORTS_HUB'] },
    }),
  ).toEqual({
    value: {
      notes: 'use $BOTTEGA_PORTS_WEB with BOTTEGA_ORCHESTRATOR_DB; leave XHUB_DB and HUB_FOO alone',
      worktree: { serve: ['BOTTEGA_PORTS_API', 'BOTTEGA_PORTS_HUB'] },
    },
    names: [
      'BOTTEGA_ORCHESTRATOR_DB',
      'BOTTEGA_PORTS_API',
      'BOTTEGA_PORTS_HUB',
      'BOTTEGA_PORTS_WEB',
    ],
  })
})

test('detects an old environment name in an installed plist without matching prose', () => {
  expect(
    staleInstalledPlistEnvironmentNames(
      '<key>EnvironmentVariables</key><dict><key>HUB_HOSTED_URL</key></dict>',
    ),
  ).toEqual(['HUB_HOSTED_URL'])
  expect(staleInstalledPlistEnvironmentNames('HUB_FOO is owned elsewhere')).toEqual([])
})

test('the file adapter preserves restrictive modes and removes a covered backup', async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'setup-environment-')))
  temporary.push(home)
  const path = join(home, '.zshenv')
  writeFileSync(path, 'ORCH_RECORD_URL=secret\n')
  chmodSync(path, 0o600)

  const report = await migrateOperatorEnvironment(home, adapters())

  expect(readFileSync(path, 'utf8')).toBe('BOTTEGA_RECORD_URL=secret\n')
  expect(statSync(path).mode & 0o777).toBe(0o600)
  expect(report.backups).toEqual([
    { path: report.files[0]!.backup, livePath: path, outcome: 'removed' },
  ])
  expect(() => statSync(report.files[0]!.backup)).toThrow()
  expect(environmentMigrationMessage(report)).not.toContain(`(backup: ${report.files[0]!.backup})`)
})

test('inspects and removes a covered settings.env backup', async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'setup-environment-settings-env-backup-')))
  temporary.push(home)
  const path = join(home, '.claude', 'settings.env')
  mkdirSync(join(home, '.claude'), { recursive: true })
  writeFileSync(path, 'BOTTEGA_RECORD_URL=same\n')
  writeFileSync(`${path}.${PLATFORM_SLUG}-env-backup`, 'ORCH_RECORD_URL=same\n')

  const report = await migrateOperatorEnvironment(home, adapters())

  expect(() => statSync(`${path}.${PLATFORM_SLUG}-env-backup`)).toThrow()
  expect(report.backups).toEqual([
    { path: `${path}.${PLATFORM_SLUG}-env-backup`, livePath: path, outcome: 'removed' },
  ])
})

test('removes covered backups and reports uncovered backups without their values', async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'setup-environment-backups-')))
  temporary.push(home)
  const covered = join(home, '.zshenv')
  const uncovered = join(home, '.profile')
  const planted = 'planted-fixture-secret-value'
  writeFileSync(covered, 'BOTTEGA_RECORD_URL=same\n')
  writeFileSync(`${covered}.${PLATFORM_SLUG}-env-backup`, 'ORCH_RECORD_URL=same\n')
  writeFileSync(uncovered, '# current\n')
  writeFileSync(`${uncovered}.${PLATFORM_SLUG}-env-backup`, `PRIVATE_KEY=${planted}\n`)
  const storeRequests: string[][] = []

  const report = await migrateOperatorEnvironment(home, {
    ...adapters(),
    sealedValues: async (names) => {
      storeRequests.push(names)
      return {}
    },
  })
  const message = environmentMigrationMessage(report)!

  expect(() => statSync(`${covered}.${PLATFORM_SLUG}-env-backup`)).toThrow()
  expect(readFileSync(`${uncovered}.${PLATFORM_SLUG}-env-backup`, 'utf8')).toContain(planted)
  expect(report.backups).toEqual([
    {
      path: `${covered}.${PLATFORM_SLUG}-env-backup`,
      livePath: covered,
      outcome: 'removed',
    },
    {
      path: `${uncovered}.${PLATFORM_SLUG}-env-backup`,
      livePath: uncovered,
      outcome: 'kept',
      names: ['PRIVATE_KEY'],
      differingLines: 0,
      storeUnread: false,
    },
  ])
  expect(message).toContain('PRIVATE_KEY')
  expect(message).not.toContain(planted)
  expect(storeRequests).toEqual([['PRIVATE_KEY']])
})

test('migrates a symlink target without replacing the symlink and keeps an existing backup', async () => {
  const root = mkdtempSync(join(tmpdir(), 'setup-environment-link-'))
  temporary.push(root)
  const home = join(root, 'home')
  const target = join(root, 'dotfiles-zshenv')
  mkdirSync(home, { recursive: true })
  writeFileSync(target, 'ORCH_RECORD_URL=first\n')
  symlinkSync(target, join(home, '.zshenv'))
  writeFileSync(`${target}.${PLATFORM_SLUG}-env-backup`, 'earliest\n')

  const report = await migrateOperatorEnvironment(home, adapters())

  expect(readFileSync(target, 'utf8')).toBe('BOTTEGA_RECORD_URL=first\n')
  expect(readFileSync(`${target}.${PLATFORM_SLUG}-env-backup`, 'utf8')).toBe('earliest\n')
  expect(report.files[0]?.path).toBe(realpathSync(target))
  expect(report.files[0]?.backup).toContain('(kept existing)')
  expect(lstatSync(join(home, '.zshenv')).isSymbolicLink()).toBe(true)
})

test('a preflight refusal leaves files and beside backups untouched', async () => {
  const home = mkdtempSync(join(tmpdir(), 'setup-environment-refusal-'))
  temporary.push(home)
  const path = join(home, '.zshenv')
  writeFileSync(path, 'ORCH_RECORD_URL=secret\n')
  const refusing = {
    ...adapters(),
    preflight: async () => Promise.reject(new Error('not writable')),
  }

  await expect(migrateOperatorEnvironment(home, refusing)).rejects.toThrow('not writable')
  expect(readFileSync(path, 'utf8')).toBe('ORCH_RECORD_URL=secret\n')
  expect(() => statSync(`${path}.${PLATFORM_SLUG}-env-backup`)).toThrow()
})

test('a stale installed plist is a follow-up after environment files migrate', async () => {
  const home = mkdtempSync(join(tmpdir(), 'setup-environment-plist-'))
  temporary.push(home)
  writeFileSync(join(home, '.zshenv'), 'HUB_HOSTED_URL=https://example.test\n')
  const root = join(import.meta.dir, '../../..')
  const template = ['hub', 'ops']
    .flatMap((concern) =>
      readdirSync(join(root, concern, 'launchd')).map((name) => ({ concern, name })),
    )
    .find(({ name }) => name.endsWith('.plist.template'))!
  const text = readFileSync(join(root, template.concern, 'launchd', template.name), 'utf8')
  const label = /<key>Label<\/key>\s*<string>([^<]+)<\/string>/.exec(text)![1]!
  const agents = join(home, 'Library', 'LaunchAgents')
  mkdirSync(agents, { recursive: true })
  writeFileSync(
    join(agents, `${label}.plist`),
    '<key>EnvironmentVariables</key><dict><key>HUB_HOSTED_URL</key></dict>',
  )

  const report = await migrateOperatorEnvironment(home, adapters())
  expect(readFileSync(join(home, '.zshenv'), 'utf8')).toContain('BOTTEGA_HOSTED_URL')
  expect(report.followUps).toEqual([
    expect.objectContaining({ path: join(agents, `${label}.plist`) }),
  ])
  expect(report.restoreCommand).toContain('machine setup restore')
})

test('record-less reporting says there is nothing to migrate', async () => {
  const home = mkdtempSync(join(tmpdir(), 'setup-environment-local-'))
  temporary.push(home)
  const report = await migrateOperatorEnvironment(home, {
    ...adapters(),
    notes: () => ['no hosted record: nothing to migrate'],
  })
  expect(environmentMigrationMessage(report)).toContain('no hosted record: nothing to migrate')
})

test('an unreachable configured record refuses resumably after file migration', async () => {
  const home = mkdtempSync(join(tmpdir(), 'setup-environment-unreachable-'))
  temporary.push(home)
  const path = join(home, '.zshenv')
  writeFileSync(path, 'ORCH_RECORD_URL=secret\n')
  await expect(
    migrateOperatorEnvironment(home, {
      ...adapters(),
      migrateSecrets: async () => Promise.reject(new Error('record unreachable')),
    }),
  ).rejects.toThrow(new RegExp(`record unreachable.*re-run ${PLATFORM_SLUG} machine setup apply`))
  expect(readFileSync(path, 'utf8')).toBe('BOTTEGA_RECORD_URL=secret\n')
})

test('apply then restore recovers every rewritten home file byte for byte', async () => {
  const home = mkdtempSync(join(tmpdir(), 'setup-environment-restore-'))
  temporary.push(home)
  const claude = join(home, '.claude')
  mkdirSync(claude, { recursive: true })
  const environment = join(home, '.zshenv')
  const settings = join(claude, 'settings.json')
  writeFileSync(environment, 'ORCH_RECORD_URL=secret\n')
  writeFileSync(settings, '{"hooks":{"old":true}}\n')
  const beforeEnvironment = readFileSync(environment)
  const beforeSettings = readFileSync(settings)
  const report = await migrateOperatorEnvironment(home, {
    ...adapters(),
    rerenderSettings: async () => {
      writeFileSync(settings, '{"hooks":{"new":true}}\n')
      return true
    },
  })

  await restoreOperatorEnvironmentBackup(report.backupDirectory!, {
    restoreRegister: async () => {},
    restoreSecrets: async () => {},
    restoreSettings: async () => {},
  })
  expect(readFileSync(environment)).toEqual(beforeEnvironment)
  expect(readFileSync(settings)).toEqual(beforeSettings)
  expect(() => statSync(`${environment}.${PLATFORM_SLUG}-env-backup`)).toThrow()
})

test('restore reverses the sealed-secret and stored-settings names recorded by migration', async () => {
  const home = mkdtempSync(join(tmpdir(), 'setup-environment-services-'))
  temporary.push(home)
  const secrets = new Set(['ORCH_RECORD_URL'])
  const settings = new Set(['ORCH_RECORD_MIGRATE_URL'])
  const secretMigration = {
    oldName: 'ORCH_RECORD_URL',
    newName: 'BOTTEGA_RECORD_URL',
    scope: 'user' as const,
  }
  const settingMigration = {
    oldName: 'ORCH_RECORD_MIGRATE_URL',
    newName: 'BOTTEGA_RECORD_MIGRATE_URL',
  }
  const report = await migrateOperatorEnvironment(home, {
    ...adapters(),
    migrateSecrets: async () => {
      secrets.delete(secretMigration.oldName)
      secrets.add(secretMigration.newName)
      return [secretMigration]
    },
    migrateSettings: async () => {
      settings.delete(settingMigration.oldName)
      settings.add(settingMigration.newName)
      return [settingMigration]
    },
  })

  await restoreOperatorEnvironmentBackup(report.backupDirectory!, {
    restoreRegister: async () => {},
    restoreSecrets: async (migrations) => {
      expect(migrations).toEqual([secretMigration])
      secrets.delete(secretMigration.newName)
      secrets.add(secretMigration.oldName)
    },
    restoreSettings: async (migrations) => {
      expect(migrations).toEqual([settingMigration])
      settings.delete(settingMigration.newName)
      settings.add(settingMigration.oldName)
    },
  })

  expect([...secrets]).toEqual(['ORCH_RECORD_URL'])
  expect([...settings]).toEqual(['ORCH_RECORD_MIGRATE_URL'])
})

test('a follow-up-only run retains no backup and offers no restore', async () => {
  const home = mkdtempSync(join(tmpdir(), 'setup-environment-follow-up-only-'))
  temporary.push(home)
  const root = join(import.meta.dir, '../../..')
  const template = ['hub', 'ops']
    .flatMap((concern) =>
      readdirSync(join(root, concern, 'launchd')).map((name) => ({ concern, name })),
    )
    .find(({ name }) => name.endsWith('.plist.template'))!
  const text = readFileSync(join(root, template.concern, 'launchd', template.name), 'utf8')
  const label = /<key>Label<\/key>\s*<string>([^<]+)<\/string>/.exec(text)![1]!
  const agents = join(home, 'Library', 'LaunchAgents')
  mkdirSync(agents, { recursive: true })
  writeFileSync(
    join(agents, `${label}.plist`),
    '<key>EnvironmentVariables</key><dict><key>HUB_HOSTED_URL</key></dict>',
  )

  const report = await migrateOperatorEnvironment(home, adapters())

  expect(report.followUps).toHaveLength(1)
  expect(report.backupDirectory).toBeNull()
  expect(report.restoreCommand).toBeNull()
})
