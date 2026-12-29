import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { withRequestedSpace } from '../../../shared/command-space.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import { getDoc, listDocRevisions, listDocs } from '../../test/fixtures/doc-local-read.ts'
import { setDoc } from '../../test/fixtures/docs.ts'
import {
  createMemoryRecordApiClient,
  installRecordApiClient,
} from '../../test/fixtures/record-api.ts'
import { db } from '../database/db.ts'
import { projects, upsertProject } from '../project/projects.ts'
import { rememberProjectSpace } from '../project-space-cache.ts'
import { portCommand } from './port-commands.ts'
import {
  baselineForPair,
  ledgerRef,
  listDoctrineRules,
  listSkips,
  type PortPair,
} from './porting.ts'
import { buildHostedPortImports } from './porting-hosted-import.ts'
import { applyImport, planImport, sourceCoverage } from './porting-import.ts'
import { ImportRefusalError } from './porting-import-contract.ts'

const listPairs = () =>
  db()
    .query(
      'SELECT record_id,source_project_record_id,target_project_record_id,created_at FROM port_pair ORDER BY created_at,record_id',
    )
    .all() as PortPair[]

describe('port importer', () => {
  const registered = (space?: string) => {
    upsertProject({
      recordId: newRecordId(),
      name: 'alpha-invented',
      path: '/w/alpha-invented',
      settings: { keyPrefixes: ['ALP'], space },
    })
    upsertProject({
      recordId: newRecordId(),
      name: 'beta-invented',
      path: '/w/beta-invented',
      settings: { keyPrefixes: ['BET'], space },
    })
    return projects()
  }
  const fixture = (
    overrides: Partial<
      Record<'doctrine' | 'differences' | 'backports' | 'refs' | 'state' | 'projects', string>
    > = {},
  ) => ({
    doctrine:
      '# Doctrine\n\nPreface text.\n\n1. **Keep the whole rule** Opening sentence.\nContinuation line.\nA known final item at the end of the rule.\n',
    differences:
      '# Differences\n\n## Stack mapping (how to translate, not a reason to skip)\nMap body.\n\n## Per-project uniques\n\n### alpha-invented\nAlpha body.\n\n### Shared deployment constraint\nUnassigned body.\n\n### beta-invented\nBeta body.\n\n## Process differences\nProcess body.\n',
    backports:
      '# Backports\n\n## -> alpha-invented\n' +
      'A long backport body. '.repeat(20) +
      '\nKnown final checkbox.\n\n## -> beta-invented\nBeta backport.\n',
    refs: JSON.stringify({
      'BET-7': {
        source: 'alpha-invented',
        commits: ['abc'],
        paths: ['src/a.ts'],
        notes: 'Native notes.',
      },
    }),
    state: JSON.stringify({
      pairs: {
        'alpha-invented->beta-invented': {
          lastPortedSha: 'abc',
          scannedAt: '2026-01-01',
          skipped: [{ feature: 'old feature', reason: 'superseded', raiseAgain: false }],
        },
      },
    }),
    projects:
      '# Projects\n\n## Category map\nCategories.\n\n## Reference implementations (deepest instance = default port source)\nReferences.\n',
    ...overrides,
  })
  test('plans complete long sections and classifies an unmatched differences heading globally', () => {
    const plan = planImport(fixture(), registered())
    expect(plan.refusals).toEqual([])
    const backport = plan.docs.find(
      (doc) => doc.subject === 'alpha-invented' && doc.slug === 'port-backports',
    )!
    expect(backport.body.length).toBeGreaterThan(backport.body.indexOf('\n') + 300)
    expect(backport.body).toContain('Known final checkbox.')
    expect(plan.doctrine[0]!.body).toContain('A known final item at the end of the rule.')
    expect(plan.docs.find((doc) => doc.slug === 'port-differences-unassigned')?.body).toContain(
      'Shared deployment constraint',
    )
    expect(
      plan.docs.find((doc) => doc.subject === 'beta-invented' && doc.slug === 'port-differences')
        ?.body,
    ).not.toContain('Process body.')
  })
  test('excludes incompatible baselines and unmapped fields while preserving bare skips losslessly', () => {
    const state = JSON.stringify({
      pairs: {
        'alpha-invented->beta-invented': {
          lastPortedSha: null,
          scannedAt: '2026-01-01',
          skipped: ['bare candidate'],
          note: 'one',
          notes: 'two',
          scope: ['src'],
          staged: ['ALP-1'],
        },
      },
    })
    const plan = planImport(fixture({ state }), registered())
    expect(
      plan.exclusions.filter((r) => r.what.startsWith('pair field')).map((r) => r.what),
    ).toEqual([
      'pair field "note"',
      'pair field "notes"',
      'pair field "scope"',
      'pair field "staged"',
    ])
    expect(plan.exclusions.find((r) => r.what === 'baseline')?.where).toBe(
      'state.json pairs["alpha-invented->beta-invented"]',
    )
    expect(plan.skips).toEqual([
      expect.objectContaining({
        candidate: 'bare candidate',
        reason:
          'recorded in the source with no separate reason; the candidate text is the entire record',
      }),
    ])
    expect(plan.docs.find((doc) => doc.slug === 'port-import-exclusions')?.body).toContain(
      'Original value:\none',
    )

    const missingSha = planImport(
      fixture({
        state: JSON.stringify({
          pairs: {
            'alpha-invented->beta-invented': { scannedAt: null, skipped: [] },
          },
        }),
      }),
      projects(),
    )
    expect(missingSha.exclusions.find((issue) => issue.what === 'baseline')?.why).toBe(
      'lastPortedSha is missing',
    )
  })
  test('splits declared multi-sources, preserves qualifiers, and resolves targets from port pairs', () => {
    upsertProject({
      recordId: newRecordId(),
      name: 'alpha-invented',
      path: '/w/a',
      settings: { keyPrefixes: ['ALP'] },
    })
    upsertProject({
      recordId: newRecordId(),
      name: 'beta-invented',
      path: '/w/b',
      settings: { keyPrefixes: ['DUP'] },
    })
    upsertProject({
      recordId: newRecordId(),
      name: 'gamma-invented',
      path: '/w/c',
      settings: { keyPrefixes: ['DUP'] },
    })
    upsertProject({
      recordId: newRecordId(),
      name: 'target-invented',
      path: '/w/target',
      settings: {},
    })
    const refs = JSON.stringify({
      'ALP-1': {
        source: 'alpha-invented + beta-invented',
        commits: [],
        paths: [],
        notes: '',
      },
      'ALP-2': {
        source: 'alpha-invented (concept); new mechanism',
        commits: [],
        paths: [],
        notes: '',
      },
      'ALP-3': {
        source: 'missing-invented (unknown)',
        commits: [],
        paths: [],
        notes: '',
      },
      'NONE-2': { source: 'alpha-invented', commits: [], paths: [], notes: '' },
      'DUP-3': { source: 'alpha-invented', commits: [], paths: [], notes: '' },
    })
    const plan = planImport(
      fixture({
        refs,
        state: JSON.stringify({
          pairs: {
            'alpha-invented->target-invented': {
              lastPortedSha: 'a',
              skipped: [],
            },
            'beta-invented->target-invented': {
              lastPortedSha: 'b',
              skipped: [],
            },
          },
        }),
      }),
      projects(),
    )
    expect(
      plan.refs
        .find((ref) => ref.taskKey === 'ALP-1')
        ?.sources.map((source) => source.source_project_record_id),
    ).toEqual([
      projects().find((p) => p.name === 'alpha-invented')!.recordId,
      projects().find((p) => p.name === 'beta-invented')!.recordId,
    ])
    expect(plan.refs.find((ref) => ref.taskKey === 'ALP-2')?.sources[0]?.note).toBe(
      ' (concept); new mechanism',
    )
    expect(plan.refusals).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          where: 'refs.json ALP-3',
          what: 'project "missing-invented (unknown)"',
        }),
      ]),
    )
    expect(plan.refs.map((ref) => ref.taskKey)).toEqual(expect.arrayContaining(['NONE-2', 'DUP-3']))

    const nonStringSource = planImport(
      fixture({
        refs: JSON.stringify({
          'ALP-4': {
            source: ['alpha-invented'],
            commits: [],
            paths: [],
            notes: '',
          },
        }),
      }),
      projects(),
    )
    expect(nonStringSource.refusals.find((issue) => issue.where === 'refs.json ALP-4')?.why).toBe(
      'source must name registered projects',
    )
  })
  test('hosted planning emits cross-space port items into the target space', () => {
    const registeredProjects = registered()
    const alpha = registeredProjects.find((project) => project.name === 'alpha-invented')!
    const beta = registeredProjects.find((project) => project.name === 'beta-invented')!
    rememberProjectSpace(db(), alpha.name, 'space-alpha')
    rememberProjectSpace(db(), beta.name, 'space-beta')
    const plan = planImport(fixture(), registeredProjects)
    const imports = buildHostedPortImports(db(), registeredProjects, plan, 'space-beta')
    const target = imports.get('space-beta')!
    expect(target.port_pair).toHaveLength(1)
    expect(target.port_baseline).toHaveLength(1)
    expect(target.port_baseline[0]!.scannedAt).toBe('2026-01-01T00:00:00.000Z')
    expect(target.port_skip).toHaveLength(1)
    expect(target.port_ref).toHaveLength(1)
    expect(target.port_ref_source).toEqual([
      expect.objectContaining({
        sourceProjectId: alpha.recordId,
        spaceId: 'space-beta',
      }),
    ])
    expect(imports.get('space-alpha')).toBeUndefined()
    expect(plan.exclusions).toEqual([])
  })
  test('doc port import uses the typed space for doctrine and the target project space for the ledger', async () => {
    const doctrineSpace = newRecordId()
    const projectSpace = newRecordId()
    const payloads: { space: string; doctrine: number; pairs: number }[] = []
    installRecordApiClient({
      ...createMemoryRecordApiClient(),
      whoami: async () => ({
        user: { id: newRecordId() },
        activeSpaceId: projectSpace,
        personalSpaceId: projectSpace,
        memberships: [
          { space_id: doctrineSpace, slug: 'doctrine-import', permission: 'write' },
          { space_id: projectSpace, slug: 'project-import', permission: 'write' },
        ],
      }),
      importPortCatalogue: async (input, destination) => {
        payloads.push({
          space: destination.destinationSpaceId,
          doctrine: input.port_doctrine.length,
          pairs: input.port_pair.length,
        })
        return { inserted: 0, alreadyPresent: 0, skipped: [] }
      },
    })
    const registeredProjects = registered('project-import')
    for (const project of registeredProjects) rememberProjectSpace(db(), project.name, projectSpace)
    const source = fixture()
    const dir = mkdtempSync(join(tmpdir(), 'port-command-import-'))
    const priorUrl = process.env.BOTTEGA_RECORD_API_URL
    process.env.BOTTEGA_RECORD_API_URL = 'https://record.example.test'
    const run = () =>
      portCommand(
        'import',
        undefined,
        ['port', 'import', dir],
        { has: () => false, flag: () => undefined },
        {
          log: () => {},
          writeStdout: async () => {},
          exitCode: (code) => {
            throw new Error(`port import exited with ${code}`)
          },
        },
      )
    try {
      for (const [key, body] of Object.entries(source)) {
        const extension = key === 'refs' || key === 'state' ? 'json' : 'md'
        writeFileSync(join(dir, `${key}.${extension}`), body)
      }
      await expect(run()).rejects.toThrow(
        'port import writes to a record space and names none; pass --space <slug>',
      )
      await withRequestedSpace('doctrine-import', run)
      expect(payloads).toEqual([
        { space: doctrineSpace, doctrine: 1, pairs: 0 },
        { space: projectSpace, doctrine: 0, pairs: 1 },
      ])
    } finally {
      if (priorUrl === undefined) delete process.env.BOTTEGA_RECORD_API_URL
      else process.env.BOTTEGA_RECORD_API_URL = priorUrl
      installRecordApiClient(createMemoryRecordApiClient())
      rmSync(dir, { recursive: true, force: true })
    }
  })
  test('records the deliberately unimported register-derived sections as one exclusion', () => {
    const source = fixture({
      projects:
        '# Projects\n\n## Resolving the workspace\nOld paths.\n\n## Stacks\nOld stacks.\n\n## Category map\nCategories.\n\n## Reference implementations (deepest instance = default port source)\nReferences.\n',
    })
    const plan = planImport(source, registered())
    expect(plan.exclusions.filter((r) => r.where === 'projects.md')).toEqual([
      expect.objectContaining({ what: 'workspace and stack sections' }),
    ])
  })
  test('a refusal makes apply all-or-nothing', async () => {
    const plan = planImport(fixture(), registered())
    plan.refusals.push({
      kind: 'refusal',
      what: 'bad row',
      where: 'fixture row',
      why: 'cannot resolve it',
    })
    await expect(applyImport(plan)).rejects.toThrow(ImportRefusalError)
    expect(listPairs()).toEqual([])
    expect(listDoctrineRules()).toEqual([])
    expect(getDoc('global', null, 'port-category-map')).toBeNull()
    const uncovered = sourceCoverage(plan, fixture())
    expect(uncovered).toHaveLength(6)
    expect(uncovered.map((gap) => gap.text)).toEqual(
      expect.arrayContaining(Object.values(fixture())),
    )
  })
  test('a destination refusal makes the plan report its whole input uncovered', async () => {
    const files = fixture()
    await applyImport(planImport(files, registered()))
    const refused = planImport(files, projects())
    await expect(applyImport(refused)).rejects.toThrow(ImportRefusalError)
    expect(refused.refusals).toEqual([
      expect.objectContaining({ what: 'existing port data', kind: 'refusal' }),
    ])
    expect(sourceCoverage(refused, files)).toHaveLength(6)
  })
  test('persists every exclusion and its original value inside the import transaction', async () => {
    const state = JSON.stringify({
      pairs: {
        'alpha-invented->beta-invented': {
          lastPortedSha: 'abc',
          scannedAt: '2026-01-01',
          skipped: [],
          note: 'Original text that must survive verbatim.',
        },
      },
    })
    const plan = planImport(fixture({ state }), registered())
    expect(plan.refusals).toEqual([])
    await applyImport(plan)
    expect(getDoc('global', null, 'port-import-exclusions')).toMatchObject({
      title: 'Port import exclusions',
      body: expect.stringContaining('Original value:\nOriginal text that must survive verbatim.'),
    })
    expect(listDocRevisions('global', null, 'port-import-exclusions')[0]).toMatchObject({
      op: 'import',
      author: 'port-import',
      reason: 'port import from source corpus',
    })
  })
  test('a second import refuses existing data and replace atomically rewrites it', async () => {
    const plan = planImport(fixture(), registered())
    await applyImport(plan)
    await expect(applyImport(plan)).rejects.toThrow(ImportRefusalError)
    const replacement = planImport(
      fixture({
        doctrine: '# Doctrine\n\nNew preface.\n\n2. **Replacement rule** Replacement body.\n',
      }),
      projects(),
    )
    await applyImport(replacement, { replace: true })
    expect(listDoctrineRules().map((row) => row.number)).toEqual([2])
    expect(listPairs()).toHaveLength(1)
    expect(getDoc('global', null, 'port-doctrine-preface')?.body).toContain('New preface.')
    expect(
      listDocRevisions('global', null, 'port-doctrine-preface').map((revision) => revision.op),
    ).toEqual(['import', 'delete', 'import'])
  })
  test('an importer-owned doc alone makes the destination non-empty', async () => {
    const plan = planImport(fixture(), registered())
    await setDoc({
      scope: 'global',
      subject: null,
      slug: 'port-category-map',
      title: 'Existing',
      body: 'Keep me.',
    })
    await expect(applyImport(plan)).rejects.toThrow(ImportRefusalError)
    expect(getDoc('global', null, 'port-category-map')).toMatchObject({
      title: 'Existing',
      body: 'Keep me.',
    })
    expect(listPairs()).toEqual([])
  })
  test('a late doctrine constraint failure rolls back every preceding write', async () => {
    const plan = planImport(fixture(), registered())
    plan.doctrine.push({ ...plan.doctrine[0]!, title: 'Duplicate' })
    await expect(applyImport(plan)).rejects.toThrow()
    expect(listPairs()).toEqual([])
    expect(db().query('SELECT COUNT(*) n FROM port_baseline').get()).toEqual({
      n: 0,
    })
    expect(db().query('SELECT COUNT(*) n FROM port_skip').get()).toEqual({
      n: 0,
    })
    expect(db().query('SELECT COUNT(*) n FROM port_ref').get()).toEqual({
      n: 0,
    })
    expect(db().query('SELECT COUNT(*) n FROM port_ref_source').get()).toEqual({
      n: 0,
    })
    expect(listDoctrineRules()).toEqual([])
    expect(listDocs().filter((doc) => doc.slug.startsWith('port-'))).toEqual([])
  })
  test('a late replacement failure restores all deleted prior data and docs', async () => {
    const original = planImport(fixture(), registered())
    await applyImport(original)
    const priorPair = listPairs()
    const priorBaseline = baselineForPair(priorPair[0]!.record_id)
    const priorSkips = listSkips(priorPair[0]!.record_id)
    const targetProjectId = priorPair[0]!.target_project_record_id
    const priorRef = ledgerRef(targetProjectId, 'BET-7')
    const priorDoc = getDoc('global', null, 'port-category-map')
    const replacement = planImport(fixture(), projects())
    replacement.doctrine.push({
      ...replacement.doctrine[0]!,
      title: 'Duplicate',
    })
    await expect(applyImport(replacement, { replace: true })).rejects.toThrow()
    expect(listPairs()).toEqual(priorPair)
    expect(baselineForPair(priorPair[0]!.record_id)).toEqual(priorBaseline)
    expect(listSkips(priorPair[0]!.record_id)).toEqual(priorSkips)
    expect(ledgerRef(targetProjectId, 'BET-7')).toEqual(priorRef)
    expect(getDoc('global', null, 'port-category-map')).toEqual(priorDoc)
    expect(listDoctrineRules()).toHaveLength(1)
  })
  test('a removal refusal leaves the existing port tables intact', async () => {
    const original = planImport(fixture(), registered())
    await applyImport(original)
    const priorPairs = listPairs()
    await setDoc({
      scope: 'global',
      subject: null,
      slug: 'port-child-guard',
      title: 'Removal guard',
      body: 'Keeps the importer-owned parent from being removed.',
      parentSlug: 'port-category-map',
    })

    await expect(applyImport(planImport(fixture(), projects()), { replace: true })).rejects.toThrow(
      'has children',
    )
    expect(listPairs()).toEqual(priorPairs)
  })
})

describe('worker port import refusal', () => {
  let priorRunId: string | undefined

  beforeEach(() => {
    priorRunId = process.env.BOTTEGA_RUN_ID
    process.env.BOTTEGA_RUN_ID = 'port-import-worker'
  })

  afterEach(() => {
    if (priorRunId === undefined) delete process.env.BOTTEGA_RUN_ID
    else process.env.BOTTEGA_RUN_ID = priorRunId
  })

  test('port import and replacement allow an architect caller and refuse a worker caller', async () => {
    upsertProject({
      recordId: newRecordId(),
      name: 'worker-source-invented',
      path: '/w/worker-source-invented',
      settings: { keyPrefixes: ['WRS'] },
    })
    upsertProject({
      recordId: newRecordId(),
      name: 'worker-target-invented',
      path: '/w/worker-target-invented',
      settings: { keyPrefixes: ['WRT'] },
    })
    const source = {
      doctrine: '# Doctrine\n\n1. **Worker rule** Keep it.\n',
      differences:
        '# Differences\n\n## Stack mapping (how to translate, not a reason to skip)\nMap.\n\n## Per-project uniques\n\n### worker-source-invented\nSource.\n\n### worker-target-invented\nTarget.\n\n## Process differences\nProcess.\n',
      backports: '# Backports\n',
      refs: '{}',
      state: JSON.stringify({
        pairs: {
          'worker-source-invented->worker-target-invented': {
            lastPortedSha: 'abc',
            scannedAt: '2026-01-01',
            skipped: [],
          },
        },
      }),
      projects:
        '# Projects\n\n## Category map\nCategories.\n\n## Reference implementations (deepest instance = default port source)\nReferences.\n',
    }
    const plan = planImport(source, projects())
    expect(plan.refusals).toEqual([])
    plan.pairs = []
    plan.baselines = []
    plan.skips = []
    plan.refs = []
    plan.doctrine = []
    await expect(applyImport(plan)).rejects.toThrow(
      'refusing document store write from an orchestrator worker run',
    )
    expect(getDoc('global', null, 'port-category-map')).toBeNull()

    delete process.env.BOTTEGA_RUN_ID
    await applyImport(plan)
    expect(getDoc('global', null, 'port-category-map')).not.toBeNull()

    process.env.BOTTEGA_RUN_ID = 'port-import-worker'
    await expect(applyImport(planImport(source, projects()), { replace: true })).rejects.toThrow(
      'refusing document store write from an orchestrator worker run',
    )
  })
})
