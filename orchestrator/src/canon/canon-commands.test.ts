import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { withRequestedSpace } from '../../../shared/command-space.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import { getDoc } from '../../test/fixtures/doc-local-read.ts'
import {
  createMemoryRecordApiClient,
  installRecordApiClient,
} from '../../test/fixtures/record-api.ts'
import { hostedStoredDoc } from '../../test/fixtures/record-api-docs.ts'
import {
  installRecordSessionRunner,
  memoryRecordSession,
} from '../../test/fixtures/record-session.ts'
import { spawnFixtureGitSync } from '../../test/fixtures/spawn.ts'
import { addAgent, refreshAgents, removeAgent } from '../agent/agent-registry.ts'
import { setDoc } from '../doc/docs.ts'
import { upsertProject } from '../project/projects.ts'
import { canonLintCommand, dispatchCanonCommand } from './canon-commands.ts'
import { userCanonHydrateCommand } from './user-canon-commands.ts'

test('user canon list and lint read the hosted row when the local mirror is empty', async () => {
  const priorRecordApiUrl = process.env.BOTTEGA_RECORD_API_URL
  const owner = newRecordId()
  const session = memoryRecordSession()
  const row = hostedStoredDoc({
    id: newRecordId(),
    scope: 'canon',
    subject: null,
    owner,
    slug: '.agents/reference/large.md',
    title: 'Large user reference',
    body: 'x'.repeat(16 * 1024 + 1),
    delivery: 'inject',
    status: 'current',
    kind: 'working',
    projectName: null,
    createdAt: '2026-11-22T00:00:00.000Z',
    updatedAt: '2026-11-22T00:00:00.000Z',
    deletedAt: null,
    latestRevisionId: newRecordId(),
  })
  try {
    process.env.BOTTEGA_RECORD_API_URL = 'https://record.example.test'
    session.setToken('fixture-session')
    installRecordSessionRunner(session.runner)
    installRecordApiClient({
      ...createMemoryRecordApiClient(),
      whoami: async () => ({
        user: { id: owner },
        activeSpaceId: 'personal-space',
        personalSpaceId: 'personal-space',
        memberships: [{ space_id: 'personal-space', slug: 'personal-space', permission: 'write' }],
      }),
      listDocs: async () => ({
        items: [row],
        nextCursor: null,
      }),
    })
    const output: string[] = []
    await dispatchCanonCommand(
      ['canon', 'list'],
      { has: (name) => name === 'user', flag: () => undefined },
      { log: (...parts) => output.push(parts.join(' ')), exitCode: () => {}, cwd: process.cwd },
    )
    expect(output.filter((line) => line.includes('.agents/reference/large.md'))).toHaveLength(1)

    const lintOutput: string[] = []
    await canonLintCommand(
      { has: (name) => name === 'user' || name === 'json', flag: () => undefined },
      { log: (...parts) => lintOutput.push(parts.join(' ')), exitCode: () => {}, cwd: process.cwd },
    )
    expect(JSON.parse(lintOutput[0]!).findings).toContainEqual(
      expect.objectContaining({ rule: 'canon/size-reference' }),
    )
  } finally {
    installRecordSessionRunner(null)
    installRecordApiClient(createMemoryRecordApiClient())
    if (priorRecordApiUrl === undefined) delete process.env.BOTTEGA_RECORD_API_URL
    else process.env.BOTTEGA_RECORD_API_URL = priorRecordApiUrl
  }
})

test('user canon hydrate refuses writes from a worker process', async () => {
  await expect(
    userCanonHydrateCommand(
      { has: () => false },
      { log: () => {}, exitCode: () => {} },
      () => true,
      [],
    ),
  ).rejects.toThrow(
    `refusing doc canon hydrate --user from an orchestrator worker run\nrefusal: canon.user-hydrate-from-worker\ncleared by: ask the user to run ${PLATFORM_SLUG} doc canon hydrate --user`,
  )
})

test('user canon hydrate with zero rows and no installed home names the empty-store remedy', async () => {
  const root = mkdtempSync(join(tmpdir(), 'canon-empty-home-'))
  const priorHome = process.env.HOME
  const priorCodexHome = process.env.CODEX_HOME
  const priorGrokHome = process.env.GROK_HOME
  try {
    process.env.HOME = root
    process.env.CODEX_HOME = join(root, 'codex-not-installed')
    process.env.GROK_HOME = join(root, 'grok-not-installed')
    await expect(
      userCanonHydrateCommand(
        { has: (name) => name === 'check' },
        { log: () => {}, exitCode: () => {} },
        () => false,
        [],
      ),
    ).rejects.toThrow(
      `refusing user canon hydration: no user canon rows have arrived in this store; run \`${PLATFORM_SLUG} record push\``,
    )
  } finally {
    if (priorHome === undefined) delete process.env.HOME
    else process.env.HOME = priorHome
    if (priorCodexHome === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = priorCodexHome
    if (priorGrokHome === undefined) delete process.env.GROK_HOME
    else process.env.GROK_HOME = priorGrokHome
    rmSync(root, { recursive: true, force: true })
  }
})

test('user canon hydrate refuses real harness homes outside the registered main checkout', async () => {
  const priorHome = process.env.HOME
  const priorCodexHome = process.env.CODEX_HOME
  const priorGrokHome = process.env.GROK_HOME
  try {
    process.env.HOME = '/operator'
    process.env.CODEX_HOME = '/operator/.codex'
    process.env.GROK_HOME = '/operator/.grok'
    await expect(
      dispatchCanonCommand(
        ['canon', 'hydrate'],
        { has: (name) => name === 'user', flag: () => undefined },
        { log: () => {}, exitCode: () => {}, cwd: () => '/operator' },
      ),
    ).rejects.toThrow('refusing doc canon hydrate --user from installation')
  } finally {
    if (priorHome === undefined) delete process.env.HOME
    else process.env.HOME = priorHome
    if (priorCodexHome === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = priorCodexHome
    if (priorGrokHome === undefined) delete process.env.GROK_HOME
    else process.env.GROK_HOME = priorGrokHome
  }
})

test('worker load measurement resolves a registered agent name to its harness', async () => {
  const root = mkdtempSync(join(tmpdir(), 'canon-load-command-'))
  const home = join(root, 'home')
  const priorHome = process.env.HOME
  try {
    spawnFixtureGitSync(['init'], { cwd: root })
    mkdirSync(join(home, '.claude'), { recursive: true })
    writeFileSync(join(home, '.claude', 'CLAUDE.md'), 'Architect instructions.')
    writeFileSync(join(root, 'CLAUDE.md'), 'Project instructions.')
    addAgent('grok-variant', { harness: 'grok', backend: 'vendor', model: 'grok-variant' })
    refreshAgents()
    process.env.HOME = home

    const output: string[] = []
    const values = new Map([
      ['cwd', root],
      ['role', 'worker'],
      ['agent', 'grok-variant'],
    ])
    await dispatchCanonCommand(
      ['canon', 'load'],
      {
        has: (name) => values.has(name),
        flag: (name) => values.get(name),
      },
      {
        log: (...parts) => output.push(parts.join(' ')),
        exitCode: () => {},
        cwd: () => root,
      },
    )

    expect(output.join('\n')).toContain(`${root}/CLAUDE.md`)
    expect(output.join('\n')).not.toContain(`${home}/.claude/CLAUDE.md`)
    expect(output[0]).toBe('grok')
  } finally {
    if (priorHome === undefined) delete process.env.HOME
    else process.env.HOME = priorHome
    removeAgent('grok-variant')
    refreshAgents()
    rmSync(root, { recursive: true, force: true })
  }
})

test('canon import can drop a citer and its target after deciding the complete next set', async () => {
  const root = mkdtempSync(join(tmpdir(), 'canon-import-removal-'))
  try {
    const client = createMemoryRecordApiClient()
    const imports: unknown[] = []
    installRecordApiClient({
      ...client,
      importCanon: async (input, destination) => {
        imports.push(input)
        return client.importCanon(input, destination)
      },
    })
    spawnFixtureGitSync(['init'], { cwd: root })
    writeFileSync(join(root, 'AGENTS.md'), 'Current guidance.\n')
    writeFileSync(join(root, 'AGENTS.override.md'), 'Generated output must not become a row.\n')
    spawnFixtureGitSync(['add', 'AGENTS.md', 'AGENTS.override.md'], { cwd: root })
    upsertProject({
      recordId: newRecordId(),
      name: 'canon-import-removal',
      path: root,
      canon: true,
      settings: {},
    })
    const target = '.agents/reference/old-target.md'
    await setDoc({
      scope: 'canon',
      subject: 'canon-import-removal',
      slug: target,
      title: target,
      body: '---\ndescription: Old target\n---\n\n# Old target\n',
      reason: 'seed target',
      allowCanonBootstrap: true,
    })
    await setDoc({
      scope: 'canon',
      subject: 'canon-import-removal',
      slug: '.agents/reference/old-citer.md',
      title: 'Old reference',
      body: `---\ndescription: Old reference\n---\n\nRead [the target](${target}).\n`,
      reason: 'seed citer',
      allowCanonBootstrap: true,
    })
    const output: string[] = []
    const values = new Map([
      ['project', 'canon-import-removal'],
      ['cwd', root],
      ['reason', 'import complete next set'],
    ])

    await dispatchCanonCommand(
      ['canon', 'import'],
      { has: (name) => values.has(name), flag: (name) => values.get(name) },
      { log: (...parts) => output.push(parts.join(' ')), exitCode: () => {}, cwd: () => root },
    )

    expect(getDoc('canon', 'canon-import-removal', target)).toBeNull()
    expect(getDoc('canon', 'canon-import-removal', '.agents/reference/old-citer.md')).toBeNull()
    expect(imports).toHaveLength(0)
    expect(getDoc('canon', 'canon-import-removal', 'AGENTS.override.md')).toBeNull()
    expect(output).toContain('delete .agents/reference/old-target.md')
    expect(output).toContain('delete .agents/reference/old-citer.md')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('project canon import bootstraps findings and refuses findings on the next import', async () => {
  const root = mkdtempSync(join(tmpdir(), 'canon-import-bootstrap-'))
  try {
    installRecordApiClient(createMemoryRecordApiClient())
    spawnFixtureGitSync(['init'], { cwd: root })
    writeFileSync(join(root, 'AGENTS.md'), 'Keep 123 rules.\n')
    spawnFixtureGitSync(['add', 'AGENTS.md'], { cwd: root })
    upsertProject({
      recordId: newRecordId(),
      name: 'canon-import-bootstrap',
      path: root,
      canon: true,
      settings: {},
    })
    const values = new Map([
      ['project', 'canon-import-bootstrap'],
      ['cwd', root],
      ['reason', 'test bootstrap'],
    ])
    const output: string[] = []
    const presentation = {
      log: (...parts: unknown[]) => output.push(parts.join(' ')),
      exitCode: () => {},
      cwd: () => root,
    }

    await dispatchCanonCommand(
      ['canon', 'import'],
      { has: (name) => values.has(name), flag: (name) => values.get(name) },
      presentation,
    )
    expect(getDoc('canon', 'canon-import-bootstrap', 'AGENTS.md')?.body).toContain('123')
    expect(output).toContainEqual(expect.stringMatching(/^warning: AGENTS\.md:1 canon\/numeral/))

    writeFileSync(join(root, 'AGENTS.md'), 'Keep 123 rules.\nIt used to differ.\n')
    await expect(
      dispatchCanonCommand(
        ['canon', 'import'],
        { has: (name) => values.has(name), flag: (name) => values.get(name) },
        presentation,
      ),
    ).rejects.toThrow('refusing canon write')
    expect(getDoc('canon', 'canon-import-bootstrap', 'AGENTS.md')?.body).not.toContain('used to')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('project canon import dry-run prints the plan and writes neither store', async () => {
  const root = mkdtempSync(join(tmpdir(), 'canon-import-dry-run-'))
  try {
    const client = createMemoryRecordApiClient()
    let hostedWrites = 0
    installRecordApiClient({
      ...client,
      importCanon: async (input, destination) => {
        hostedWrites++
        return client.importCanon(input, destination)
      },
    })
    spawnFixtureGitSync(['init'], { cwd: root })
    writeFileSync(join(root, 'AGENTS.md'), 'Keep 123 rules.\n')
    spawnFixtureGitSync(['add', 'AGENTS.md'], { cwd: root })
    upsertProject({
      recordId: newRecordId(),
      name: 'canon-import-dry-run',
      path: root,
      canon: true,
      settings: {},
    })
    const output: string[] = []
    const values = new Map<string, string | true>([
      ['project', 'canon-import-dry-run'],
      ['cwd', root],
      ['reason', 'test dry run'],
      ['dry-run', true],
    ])

    await dispatchCanonCommand(
      ['canon', 'import'],
      {
        has: (name) => values.has(name),
        flag: (name) =>
          typeof values.get(name) === 'string' ? String(values.get(name)) : undefined,
      },
      { log: (...parts) => output.push(parts.join(' ')), exitCode: () => {}, cwd: () => root },
    )

    expect(hostedWrites).toBe(0)
    expect(getDoc('canon', 'canon-import-dry-run', 'AGENTS.md')).toBeNull()
    expect(output).toContain('write AGENTS.md')
    expect(output).toContain('bootstrap: yes')
    expect(output).toContain('would import 1 canon rows, remove 0')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('project canon hydrate dry-run prints the plan and leaves the tree unchanged', async () => {
  const root = mkdtempSync(join(tmpdir(), 'canon-hydrate-dry-run-'))
  try {
    spawnFixtureGitSync(['init'], { cwd: root })
    writeFileSync(join(root, 'AGENTS.md'), 'Keep the tree.\n')
    spawnFixtureGitSync(['add', 'AGENTS.md'], { cwd: root })
    upsertProject({
      recordId: newRecordId(),
      name: 'canon-hydrate-dry-run',
      path: root,
      canon: true,
      settings: {},
    })
    const output: string[] = []
    const values = new Map<string, string | true>([
      ['project', 'canon-hydrate-dry-run'],
      ['cwd', root],
      ['dry-run', true],
    ])

    await dispatchCanonCommand(
      ['canon', 'hydrate'],
      {
        has: (name) => values.has(name),
        flag: (name) =>
          typeof values.get(name) === 'string' ? String(values.get(name)) : undefined,
      },
      { log: (...parts) => output.push(parts.join(' ')), exitCode: () => {}, cwd: () => root },
    )

    expect(existsSync(join(root, 'AGENTS.md'))).toBe(true)
    expect(output).toContain('delete AGENTS.md')
    expect(output).toContain('would hydrate 1 paths')
    expect(output.some((line) => line.startsWith('hydrated '))).toBe(false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('project canon hydrate refuses when only global canon rows exist and the tree would be deleted', async () => {
  const root = mkdtempSync(join(tmpdir(), 'canon-hydrate-global-only-'))
  const main = mkdtempSync(join(tmpdir(), 'canon-hydrate-global-only-main-'))
  try {
    spawnFixtureGitSync(['init'], { cwd: main })
    spawnFixtureGitSync(['init'], { cwd: root })
    writeFileSync(join(root, 'AGENTS.md'), 'Keep the tree.\n')
    spawnFixtureGitSync(['add', 'AGENTS.md'], { cwd: root })
    upsertProject({
      recordId: newRecordId(),
      name: 'canon-hydrate-global-only',
      path: main,
      canon: true,
      settings: {},
    })
    await setDoc({
      scope: 'canon',
      subject: null,
      slug: '.agents/rules/global.md',
      title: '.agents/rules/global.md',
      body: '---\ndescription: Global\nalways: true\n---\n\nGlobal rule.\n',
      reason: 'seed a global row',
      allowCanonBootstrap: true,
    })
    const output: string[] = []

    await expect(
      dispatchCanonCommand(
        ['canon', 'hydrate'],
        {
          has: (name) => name === 'project' || name === 'cwd',
          flag: (name) =>
            name === 'project' ? 'canon-hydrate-global-only' : name === 'cwd' ? root : undefined,
        },
        { log: (...parts) => output.push(parts.join(' ')), exitCode: () => {}, cwd: () => root },
      ),
    ).rejects.toThrow('refusing canon hydrate: this store holds no project canon')
    expect(existsSync(join(root, 'AGENTS.md'))).toBe(true)
    expect(output).toContain('delete AGENTS.md')
  } finally {
    rmSync(root, { recursive: true, force: true })
    rmSync(main, { recursive: true, force: true })
  }
})

test('project canon hydrate refuses an empty store that would delete managed tree files', async () => {
  const root = mkdtempSync(join(tmpdir(), 'canon-hydrate-empty-store-'))
  const main = mkdtempSync(join(tmpdir(), 'canon-hydrate-empty-main-'))
  try {
    spawnFixtureGitSync(['init'], { cwd: main })
    spawnFixtureGitSync(['init'], { cwd: root })
    writeFileSync(join(root, 'AGENTS.md'), 'Keep the tree.\n')
    spawnFixtureGitSync(['add', 'AGENTS.md'], { cwd: root })
    upsertProject({
      recordId: newRecordId(),
      name: 'canon-hydrate-empty-store',
      path: main,
      canon: true,
      settings: {},
    })
    const output: string[] = []

    await expect(
      dispatchCanonCommand(
        ['canon', 'hydrate'],
        {
          has: (name) => name === 'project' || name === 'cwd',
          flag: (name) =>
            name === 'project' ? 'canon-hydrate-empty-store' : name === 'cwd' ? root : undefined,
        },
        { log: (...parts) => output.push(parts.join(' ')), exitCode: () => {}, cwd: () => root },
      ),
    ).rejects.toThrow('refusing canon hydrate: this store holds no project canon')
    expect(existsSync(join(root, 'AGENTS.md'))).toBe(true)
    expect(output).toContain('delete AGENTS.md')
  } finally {
    rmSync(root, { recursive: true, force: true })
    rmSync(main, { recursive: true, force: true })
  }
})

test('matching typed hydrate retains the global and project layers', async () => {
  const root = mkdtempSync(join(tmpdir(), 'canon-hydrate-typed-space-'))
  const project = 'hydrate-selected-project'
  const client = createMemoryRecordApiClient()
  const backupUrl = process.env.BOTTEGA_RECORD_API_URL
  try {
    spawnFixtureGitSync(['init'], { cwd: root })
    process.env.BOTTEGA_RECORD_API_URL = 'https://record.example.test'
    upsertProject({
      name: project,
      path: root,
      canon: true,
      recordId: newRecordId(),
      settings: { space: 'project-home' },
    })
    installRecordApiClient({
      ...client,
      whoami: async () => ({
        user: { id: 'fixture' },
        activeSpaceId: 'workspace-id',
        personalSpaceId: 'workspace-id',
        memberships: [
          { space_id: 'workspace-id', slug: 'workspace', permission: 'write' },
          { space_id: 'project-space-id', slug: 'project-home', permission: 'write' },
        ],
      }),
      listDocs: async (query, destination) => ({
        items: [
          hostedStoredDoc({
            id: newRecordId(),
            scope: 'canon',
            subject: query.subject ?? null,
            owner: null,
            slug: query.subject ? 'AGENTS.md' : '.agents/rules/global.md',
            title: 'Fixture canon',
            body: query.subject ? 'Project canon.\n' : 'Global canon.\n',
            delivery: 'inject',
            status: 'current',
            kind: 'working',
            projectName: query.subject ?? null,
            createdAt: '2026-12-01T00:00:00.000Z',
            updatedAt: '2026-12-01T00:00:00.000Z',
            deletedAt: null,
            latestRevisionId: newRecordId(),
          }),
        ].filter(
          () =>
            !destination?.destinationSpaceId ||
            destination.destinationSpaceId ===
              (query.subject ? 'project-space-id' : 'workspace-id'),
        ),
        nextCursor: null,
      }),
    })
    const values = new Map([
      ['project', project],
      ['cwd', root],
    ])
    const invoke = (output: string[]) =>
      dispatchCanonCommand(
        ['canon', 'hydrate'],
        { has: (key) => key === 'dry-run' || values.has(key), flag: (key) => values.get(key) },
        { log: (value) => output.push(String(value)), exitCode: () => {}, cwd: () => root },
      )
    const plain: string[] = []
    const typed: string[] = []
    await invoke(plain)
    await withRequestedSpace('project-home', () => invoke(typed))
    expect(typed).toEqual(plain)
    expect(typed).toContain('write AGENTS.md')
    expect(typed).toContain('write .agents/rules/global.md')
  } finally {
    if (backupUrl === undefined) delete process.env.BOTTEGA_RECORD_API_URL
    else process.env.BOTTEGA_RECORD_API_URL = backupUrl
    installRecordApiClient(client)
    rmSync(root, { recursive: true, force: true })
  }
})
