import { describe, expect, test } from 'bun:test'
import { Client, InMemoryTransport } from '@modelcontextprotocol/client'
import { Command } from 'commander'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import {
  diffDocRevisions,
  getDoc,
  listDocRevisions,
  readDocRevision,
} from '../../test/fixtures/doc-local-read.ts'
import { consumeDoc, removeDoc as deleteDoc, setDoc } from '../../test/fixtures/docs.ts'
import { addRun } from '../../test/fixtures/store.ts'
import { AGENTS } from '../agent/agent-registry.ts'
import { collectCanonLintInput } from '../canon/canon-files.ts'
import { register as registerReviewCommand } from '../commands/review.ts'
import { db } from '../database/db.ts'
import { JOBS } from '../jobs/jobs.ts'
import { createDocsMcpServer } from '../mcp/mcp.ts'
import { portCommand } from '../porting/port-commands.ts'
import {
  baselineForPair,
  ledgerRef,
  listDoctrineRules,
  listLedgerRefs,
  listSkips,
  type PortPair,
} from '../porting/porting.ts'
import { upsertProject } from '../project/projects.ts'
import { resumeBriefHandoff } from '../session/resume-brief-handoff.ts'
import { readDocHistory } from './doc-authoritative-read.ts'
import {
  docCommand,
  formatDocSearchRefresh,
  userAddressScope,
  validateUserAddress,
} from './doc-commands.ts'
import { parseResumeFrontmatter } from './doc-resume-frontmatter.ts'
import { selectDocWriteTree } from './doc-write-tree.ts'
import { docSubjects, restoreDoc, setDoc as writeDoc, signedInDocOwner } from './docs.ts'

const listPairs = () =>
  db()
    .query(
      'SELECT record_id,source_project_record_id,target_project_record_id,created_at FROM port_pair ORDER BY created_at,record_id',
    )
    .all() as PortPair[]

test('user document addressing refuses a subject', () => {
  expect(() => validateUserAddress(true, true)).toThrow('--user cannot be used with --subject')
  expect(() => validateUserAddress(true, false)).not.toThrow()
})

test('explicit settings user addressing preserves settings while bare user means canon', () => {
  expect(userAddressScope(true, undefined)).toBe('canon')
  expect(userAddressScope(true, 'settings')).toBe('settings')
  expect(userAddressScope(false, 'project')).toBe('project')
})

test(`${PLATFORM_SLUG} doc search human output reports stale refresh work`, () => {
  expect(formatDocSearchRefresh({ embedded: 2, deleted: 1, unchanged: 3, stale: 4 })).toBe(
    'refresh: 2 embedded, 1 deleted, 3 unchanged, 4 stale',
  )
})

test(`${PLATFORM_SLUG} doc search refuses an invalid scope with the store message`, async () => {
  const result = await command(['doc', 'search', 'meaning', '--scope', 'invented'])
  expect(result.code).toBe(1)
  expect(result.err).toContain('unknown doc scope "invented"; valid scopes:')
})

type RevisionHistoryPort = Parameters<typeof docCommand>[4]['revisionHistory']

async function command(
  args: string[],
  stdin = '',
  revisionHistory: RevisionHistoryPort = ({ scope, subject, slug, owner }) =>
    readDocHistory(scope, subject, slug, owner),
) {
  const values = new Map<string, string>()
  const present = new Set<string>()
  for (let i = 0; i < args.length; i++)
    if (args[i]?.startsWith('--')) {
      const name = args[i]!.slice(2)
      present.add(name)
      if (args[i + 1] !== undefined && !args[i + 1]!.startsWith('--')) values.set(name, args[++i]!)
    }
  const out: string[] = []
  const err: string[] = []
  let code = 0
  const flags = {
    has: (name: string) => present.has(name),
    flag: (name: string) => values.get(name),
  }
  const presentation = {
    log: (...parts: unknown[]) => out.push(parts.join(' ')),
    usage: (): never => {
      throw new Error('unexpected usage')
    },
    error: (...parts: unknown[]) => err.push(parts.join(' ')),
    write: (value: string) => out.push(value),
    writeStdout: async (value: string) => {
      out.push(value)
    },
    stdinText: async () => stdin,
    stdinIsTTY: false,
    cwd: () => process.cwd(),
    exitCode: (value: number) => {
      code = value
    },
  }
  try {
    if (args[0] === 'doc')
      await docCommand(args[1] ?? 'list', args, flags, presentation, {
        selectDocWriteTree,
        collectCanonLintInput,
        consumeResumeHandoff: resumeBriefHandoff,
        revisionHistory,
      })
    else if (args[0] === 'port')
      await portCommand(args[1], args[2], args, flags, {
        ...presentation,
        hubTaskLookup: async (project) => ({ key: 'TGT-7', record_id: 'task-TGT-7', project }),
      })
    else if (args[0] === 'review') {
      const program = new Command().exitOverride()
      registerReviewCommand(program, presentation)
      await program.parseAsync(['node', 'orch', ...args])
    }
  } catch (error) {
    code = 1
    err.push((error as Error).message)
  }
  return { code, out: out.join('\n'), err: err.join('\n') }
}

describe('scoped operator docs', () => {
  test(`${PLATFORM_SLUG} doc get keeps the not-found message when an omitted subject has no match`, async () => {
    const result = await command(['doc', 'get', 'absent-brief', '--scope', 'resume'])
    expect(result.code).toBe(1)
    expect(result.err).toBe(
      `no resume doc "absent-brief"; use ${PLATFORM_SLUG} doc list --scope resume`,
    )
  })

  test(`${PLATFORM_SLUG} doc list keyword filters return the union as full documents`, async () => {
    await setDoc({
      scope: 'global',
      subject: null,
      slug: 'keyword-title',
      title: 'Needle title',
      body: 'Title match body.',
    })
    await setDoc({
      scope: 'global',
      subject: null,
      slug: 'keyword-body',
      title: 'Body result',
      body: 'A needle in the body.',
    })
    const listed = await command([
      'doc',
      'list',
      '--scope',
      'global',
      '--match',
      'needle',
      '--body-match',
      'needle',
      '--json',
    ])
    expect(listed.code).toBe(0)
    expect(JSON.parse(listed.out)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ slug: 'keyword-title', body: 'Title match body.' }),
        expect.objectContaining({ slug: 'keyword-body', body: 'A needle in the body.' }),
      ]),
    )
  })

  test('subject-only matches cannot consume the keyword result cap', async () => {
    upsertProject({
      recordId: newRecordId(),
      name: 'needle-cap-project',
      path: '/w/needle-cap-project',
      settings: {},
    })
    for (let index = 0; index < 50; index++) {
      await setDoc({
        scope: 'project',
        subject: 'needle-cap-project',
        slug: `cap-${index}`,
        title: `Cap ${index}`,
        body: 'No body match.',
      })
    }
    await setDoc({
      scope: 'global',
      subject: null,
      slug: 'cap-body-result',
      title: 'Body result',
      body: 'Unique cap needle in this body.',
    })
    const listed = await command([
      'doc',
      'list',
      '--match',
      'needle-cap',
      '--body-match',
      'needle-cap',
      '--json',
    ])
    expect(listed.code).toBe(0)
    expect(JSON.parse(listed.out)).toEqual([])

    const bodyListed = await command([
      'doc',
      'list',
      '--match',
      'needle',
      '--body-match',
      'needle',
      '--json',
    ])
    expect(JSON.parse(bodyListed.out)).toContainEqual(
      expect.objectContaining({ slug: 'cap-body-result' }),
    )
  })

  test('keyword union follows store order regardless of the matching filter', async () => {
    await setDoc({
      scope: 'global',
      subject: null,
      slug: 'order-title-result',
      title: 'Unique order needle title',
      body: 'No body match.',
      position: 20,
    })
    await setDoc({
      scope: 'global',
      subject: null,
      slug: 'order-body-result',
      title: 'Earlier body result',
      body: 'Unique order needle body.',
      position: 10,
    })
    const listed = await command([
      'doc',
      'list',
      '--scope',
      'global',
      '--match',
      'unique order needle',
      '--body-match',
      'unique order needle',
      '--json',
    ])
    expect(JSON.parse(listed.out).map((doc: { slug: string }) => doc.slug)).toEqual([
      'order-body-result',
      'order-title-result',
    ])
  })

  test(`${PLATFORM_SLUG} doc get and list --json expose the latest hosted revision`, async () => {
    const stored = await setDoc({
      scope: 'global',
      subject: null,
      slug: 'revision-read',
      title: 'Revision read',
      body: 'Current.',
    })
    const shown = await command(['doc', 'get', 'revision-read', '--scope', 'global', '--json'])
    expect(shown.code).toBe(0)
    expect(JSON.parse(shown.out).revision).toBe(stored.revision)
    const listed = await command(['doc', 'list', '--scope', 'global', '--json'])
    expect(JSON.parse(listed.out)).toContainEqual(
      expect.objectContaining({ slug: 'revision-read', revision: stored.revision }),
    )
  })

  test(`${PLATFORM_SLUG} doc port exposes baseline, skip, ledger resolution, correction, and doctrine lifecycle`, async () => {
    upsertProject({
      recordId: newRecordId(),
      name: 'source-invented',
      path: '/w/source',
      settings: {},
    })
    upsertProject({
      recordId: newRecordId(),
      name: 'target-invented',
      path: '/w/target',
      settings: { keyPrefixes: ['TGT'] },
    })

    expect(
      (await command(['port', 'baseline', 'set', 'source-invented', 'target-invented', 'abc']))
        .code,
    ).toBe(0)
    const pair = listPairs()[0]!
    expect(baselineForPair(pair.record_id)?.source_commit).toBe('abc')
    expect(
      (
        await command([
          'port',
          'skip',
          'add',
          'source-invented',
          'target-invented',
          'old-feature',
          '--reason',
          'superseded',
        ])
      ).code,
    ).toBe(0)
    expect(listSkips(pair.record_id)).toMatchObject([
      { candidate: 'old-feature', reason: 'superseded' },
    ])

    const sources = JSON.stringify([
      { project: 'source-invented', commits: ['abc'], paths: ['src/a.ts'], note: 'origin' },
    ])
    expect(
      (
        await command([
          'port',
          'ref',
          'set',
          'TGT-7',
          '--project',
          'target-invented',
          '--sources',
          sources,
          '--note',
          'native task',
        ])
      ).code,
    ).toBe(0)
    expect(
      (await command(['port', 'ref', 'resolve', 'TGT-7', '--project', 'target-invented', '--json']))
        .code,
    ).toBe(0)
    expect(ledgerRef(pair.target_project_record_id, 'TGT-7')).toMatchObject({
      task_key: 'TGT-7',
      resolved_at: expect.any(String),
    })
    expect(listLedgerRefs()).toEqual([])
    expect(listLedgerRefs(true)).toHaveLength(1)
    expect(
      (await command(['port', 'ref', 'delete-error', 'TGT-7', '--project', 'target-invented']))
        .code,
    ).toBe(0)
    expect(ledgerRef(pair.target_project_record_id, 'TGT-7')).toBeNull()

    expect(
      (
        await command(
          ['port', 'doctrine', 'add', '4', '--title', 'Native', '--json'],
          'Adapt natively.',
        )
      ).code,
    ).toBe(0)
    expect((await command(['port', 'doctrine', 'retire', '4'])).code).toBe(0)
    expect(listDoctrineRules(false)).toEqual([])
    expect(listDoctrineRules(true)).toMatchObject([{ number: 4, retired_at: expect.any(String) }])
  }, 20_000)

  test(`${PLATFORM_SLUG} doc port refuses unknown registered project names`, async () => {
    upsertProject({
      recordId: newRecordId(),
      name: 'source-invented',
      path: '/w/source',
      settings: {},
    })
    const unknown = await command(['port', 'baseline', 'show', 'source-invented', 'missing'])
    expect(unknown.code).toBe(1)
    expect(unknown.err).toContain('unknown project "missing"')
    const sources = JSON.stringify([
      { project: 'source-invented', commits: [], paths: [], note: '' },
    ])
    const prefix = await command([
      'port',
      'ref',
      'set',
      'NONE-1',
      '--project',
      'missing',
      '--sources',
      sources,
      '--note',
      '',
    ])
    expect(prefix.code).toBe(1)
    expect(prefix.err).toContain('unknown project "missing"')
  })

  test('nested command errors name the recognized group and list its verbs', async () => {
    expect(await command(['port', 'doctrine', 'show', '7'])).toMatchObject({
      code: 1,
      err: expect.stringContaining(
        `unknown: ${PLATFORM_SLUG} doc port doctrine show. Try list | add | retire`,
      ),
    })
    expect(await command(['port', 'ref'])).toMatchObject({
      code: 1,
      err: expect.stringContaining(
        `unknown: ${PLATFORM_SLUG} doc port ref. Try list | show | set | resolve | delete-error`,
      ),
    })
    expect(await command(['review', 'inspect'])).toMatchObject({
      code: 1,
      err: expect.stringContaining(`unknown: ${PLATFORM_SLUG} review inspect. Try `),
    })
    expect(await command(['review'])).toMatchObject({
      code: 1,
      err: expect.stringContaining(`unknown: ${PLATFORM_SLUG} review. Try `),
    })
  }, 20_000)

  test('MCP port tools use registered names and preserve resolved provenance', async () => {
    let taskLookups = 0
    upsertProject({
      recordId: newRecordId(),
      name: 'source-invented',
      path: '/w/source',
      settings: {},
    })
    upsertProject({
      recordId: newRecordId(),
      name: 'target-invented',
      path: '/w/target',
      settings: { keyPrefixes: ['TGT'] },
    })
    const server = createDocsMcpServer({
      hubTaskLookup: async (project) => {
        taskLookups++
        return { key: 'TGT-8', record_id: 'task-TGT-8', project }
      },
    })
    const client = new Client({ name: 'orch-port-test', version: '1.0.0' })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await server.connect(serverTransport)
    await client.connect(clientTransport)
    const value = (result: unknown) => {
      if (!result || typeof result !== 'object' || !('content' in result)) {
        throw new Error('tool result has no content')
      }
      const content = result.content
      if (!Array.isArray(content) || !content[0] || typeof content[0].text !== 'string') {
        throw new Error('tool result has no text content')
      }
      return JSON.parse(content[0].text)
    }
    try {
      const mcpDoc = await setDoc({
        scope: 'global',
        subject: null,
        slug: 'mcp-revision-read',
        title: 'MCP revision read',
        body: 'Current.',
      })
      const mcpRead = await client.callTool({
        name: 'get_doc',
        arguments: { scope: 'global', slug: mcpDoc.slug },
      })
      expect(value(mcpRead)).toMatchObject({ slug: mcpDoc.slug, revision: mcpDoc.revision })
      await client.callTool({
        name: 'set_port_baseline',
        arguments: {
          source: 'source-invented',
          target: 'target-invented',
          source_commit: 'abc',
        },
      })
      await client.callTool({
        name: 'record_port_skip',
        arguments: {
          source: 'source-invented',
          target: 'target-invented',
          candidate: 'old',
          reason: 'done elsewhere',
        },
      })
      await client.callTool({
        name: 'set_port_ledger_ref',
        arguments: {
          task_key: 'TGT-8',
          project: 'target-invented',
          note: 'native',
          sources: [
            { project: 'source-invented', commits: ['abc'], paths: ['src/a.ts'], note: 'origin' },
          ],
        },
      })
      const resolved = await client.callTool({
        name: 'resolve_port_ledger_ref',
        arguments: { project: 'target-invented', task_key: 'TGT-8' },
      })
      expect(taskLookups).toBe(1)
      expect(value(resolved)).toMatchObject({ task_key: 'TGT-8', resolved_at: expect.any(String) })
      const active = await client.callTool({ name: 'list_port_ledger_refs', arguments: {} })
      const all = await client.callTool({
        name: 'list_port_ledger_refs',
        arguments: { include_resolved: true },
      })
      expect(value(active)).toEqual([])
      expect(value(all)).toMatchObject([{ task_key: 'TGT-8', sources: [{ commits: ['abc'] }] }])
      await client.callTool({
        name: 'add_port_doctrine_rule',
        arguments: { number: 5, title: 'Native', body: 'Adapt natively.' },
      })
      await client.callTool({ name: 'retire_port_doctrine_rule', arguments: { number: 5 } })
      const doctrine = await client.callTool({
        name: 'list_port_doctrine',
        arguments: { include_retired: true },
      })
      expect(value(doctrine)).toMatchObject([{ number: 5, retired_at: expect.any(String) }])
    } finally {
      await client.close()
      await server.close()
    }
  })

  test(`${PLATFORM_SLUG} doc subjects --json lists project, agent and job names`, async () => {
    upsertProject({
      recordId: newRecordId(),
      name: 'known',
      path: '/w/known',
      stack: null,
      canon: true,
      settings: {},
    })
    expect(docSubjects()).toEqual({
      project: ['known'],
      stack: [],
      agent: Object.keys(AGENTS).sort(),
      job: Object.keys(JOBS).sort(),
    })
  })

  test(`${PLATFORM_SLUG} doc rm refuses when no row was removed`, async () => {
    await setDoc({ scope: 'global', subject: null, slug: 'gone', title: 'T', body: 'B' })
    const args = ['doc', 'rm', 'gone', '--scope', 'global', '--reason', 'remove fixture', '--json']
    const removed = await command(args)
    expect(removed.code).toBe(0)
    expect(JSON.parse(removed.out)).toMatchObject({ removed: true })
    const missing = await command(args)
    expect(missing.code).toBe(1)
    expect(missing.err).toContain(
      `no global/_ doc "gone" in every readable space; use ${PLATFORM_SLUG} doc list --scope global to see what exists`,
    )
  })

  test(`${PLATFORM_SLUG} doc set --json round-trips a body with quote, backtick and newline`, async () => {
    const body = "quote' backtick` newline\n"
    await setDoc({ scope: 'global', subject: null, slug: 'round-trip', title: 'T', body })
    expect(getDoc('global', null, 'round-trip')?.body).toBe(body)
  })

  test(`${PLATFORM_SLUG} doc set reports title and audience together for an article create`, async () => {
    const result = await command([
      'doc',
      'set',
      'missing-article-fields',
      '--scope',
      'global',
      '--kind',
      'article',
      '--reason',
      'create article',
    ])
    expect(result.code).toBe(1)
    expect(result.err).toContain('missing required arguments: --title, --audience')
    expect(result.err).toContain('--title T [--audience A] --reason TEXT')
  })

  test(`${PLATFORM_SLUG} doc set prints document lint warnings in the existing warning shape`, async () => {
    const result = await command(
      [
        'doc',
        'set',
        'warning-shape',
        '--scope',
        'global',
        '--title',
        'Warning shape',
        '--reason',
        'exercise warning output',
        '--delivery',
        'demand',
      ],
      'This is no longer required.',
    )
    expect(result.code).toBe(0)
    expect(result.err).toContain('warning: line 1: matches banned history pattern')
  })

  test(`${PLATFORM_SLUG} doc lint prints findings as JSON and exits one`, async () => {
    const stored = await setDoc({
      scope: 'global',
      subject: null,
      slug: 'lint-me',
      title: 'Lint me',
      body: 'Current.',
    })
    db()
      .query('UPDATE doc SET body=? WHERE record_id=?')
      .run('This was called legacy.', stored.record_id)
    const result = await command(['doc', 'lint', '--scope', 'global', '--json'])
    expect(result.code).toBe(1)
    expect(JSON.parse(result.out)).toEqual({
      findings: [
        expect.objectContaining({
          slug: 'lint-me',
          rule: 'doc/history',
          level: 'error',
          remedy: expect.any(String),
        }),
      ],
      summary: expect.arrayContaining([
        {
          kind: 'working',
          status: 'current',
          documents: 1,
          errors: 1,
          staleReferenceErrors: 0,
          unverifiableReferenceErrors: 0,
        },
      ]),
    })
  })

  test(`${PLATFORM_SLUG} doc lint prints warning findings without failing`, async () => {
    const stored = await setDoc({
      scope: 'global',
      subject: null,
      slug: 'lint-warning',
      title: 'Lint warning',
      body: 'Current.',
    })
    db()
      .query('UPDATE doc SET body=? WHERE record_id=?')
      .run('This is no longer required.', stored.record_id)
    const result = await command(['doc', 'lint', '--scope', 'global'])
    expect(result.code).toBe(0)
    expect(result.out).toContain('doc/history warning')
    expect(result.out.indexOf('summary:')).toBeGreaterThan(
      result.out.indexOf('doc/history warning'),
    )
    expect(result.out).toContain(
      'working/current documents=1 errors=0 stale-reference-errors=0 unverifiable-reference-errors=0',
    )
  })

  test(`${PLATFORM_SLUG} doc warnings lists standing warnings and says so when none`, async () => {
    const empty = await command(['doc', 'warnings', '--scope', 'global'])
    expect(empty.code).toBe(0)
    expect(empty.out).toBe('warnings: none')
    expect(
      JSON.parse((await command(['doc', 'warnings', '--scope', 'global', '--json'])).out),
    ).toEqual([])
    await setDoc({
      scope: 'global',
      subject: null,
      slug: 'standing-warning',
      title: 'Standing warning',
      body: 'This is no longer required.',
      delivery: 'demand',
    })
    const listed = await command(['doc', 'warnings', '--scope', 'global'])
    expect(listed.code).toBe(0)
    expect(listed.out).toContain('global/_/standing-warning:1 matches banned history pattern')
    expect(listed.out).toContain('state only the current rule, constraint, behavior, or reason')
    expect(
      JSON.parse((await command(['doc', 'warnings', '--scope', 'global', '--json'])).out),
    ).toEqual([
      expect.objectContaining({
        address: 'global/_/standing-warning',
        line: 1,
        message: expect.stringContaining('matches banned history pattern'),
        remedy: 'state only the current rule, constraint, behavior, or reason',
      }),
    ])
    expect((await command(['doc', 'warnings', '--scope', 'machine'])).out).toBe('warnings: none')
  })

  test(`${PLATFORM_SLUG} doc warnings --user uses the resolved owner address`, async () => {
    const owner = await signedInDocOwner()
    await writeDoc({
      scope: 'settings',
      subject: null,
      owner,
      slug: 'settings',
      title: 'User warning',
      body: '{"permissions":{"allow":[]},"hooks":{},"envKeys":[]}\n',
      reason: 'seed owned warning fixture',
      kind: 'article',
      audiences: ['technical'],
    })

    const result = await command(['doc', 'warnings', '--user', '--scope', 'settings'])
    expect(result.code).toBe(0)
    expect(result.out).toContain('settings/_/settings:1 article has no written summary')
  })

  test(`${PLATFORM_SLUG} doc history, diff, and restore operate on revisions without rewinding`, async () => {
    await writeDoc({
      scope: 'global',
      subject: null,
      slug: 'cli-history',
      title: 'T',
      body: 'one\n',
      delivery: 'demand',
      reason: 'first',
    })
    await writeDoc({
      scope: 'global',
      subject: null,
      slug: 'cli-history',
      title: 'T',
      body: 'two\n',
      delivery: 'demand',
      reason: 'second',
    })
    const rows = listDocRevisions('global', null, 'cli-history')
    const newerId = rows[0]!.record_id
    const originalId = rows[1]!.record_id
    expect(rows.map((row) => row.reason)).toEqual(['second', 'first'])
    expect(rows[0]).toMatchObject({
      number: expect.any(Number),
      record_id: expect.any(String),
      op: 'set',
      author: expect.any(String),
      reason: 'second',
      at: expect.any(String),
      bytes: 4,
    })
    expect(diffDocRevisions(originalId, newerId)).toContain('-one\n+two')
    await deleteDoc('global', null, 'cli-history', { reason: 'gone' })
    await restoreDoc('global', null, 'cli-history', originalId, { reason: 'undo delete' })
    expect(getDoc('global', null, 'cli-history')?.body).toBe('one\n')
    expect(listDocRevisions('global', null, 'cli-history')[0]?.op).toBe('restore')
  }, 20_000)

  test(`${PLATFORM_SLUG} doc history and diff print the injected revision history`, async () => {
    await writeDoc({
      scope: 'global',
      subject: null,
      slug: 'injected-history',
      title: 'Injected',
      body: 'local\n',
      delivery: 'demand',
      reason: 'local revision',
    })
    const local = listDocRevisions('global', null, 'injected-history')[0]!
    const localRevision = readDocRevision('global', null, 'injected-history', local.record_id)
    const revisionHistory: RevisionHistoryPort = async (input) => {
      expect(input).toEqual({
        scope: 'global',
        subject: null,
        slug: 'injected-history',
        owner: null,
      })
      return {
        revisions: [{ ...local, number: 7, reason: 'hosted revision', authorName: 'Hosted User' }],
        resolve: (identifier) => (identifier === '7' ? local.record_id : identifier),
        revision: () => ({
          ...localRevision,
          number: 7,
          reason: 'hosted revision',
          authorName: 'Hosted User',
        }),
        diff: (a, b) => `hosted diff ${a} ${b}\n`,
      }
    }
    const history = await command(
      ['doc', 'history', 'global', '-', 'injected-history', '--json'],
      '',
      revisionHistory,
    )
    expect(JSON.parse(history.out)).toEqual([
      expect.objectContaining({ number: 7, reason: 'hosted revision', authorName: 'Hosted User' }),
    ])
    expect(
      (
        await command(
          ['doc', 'diff', 'global', '-', 'injected-history', '2', '7'],
          '',
          revisionHistory,
        )
      ).out,
    ).toBe('hosted diff 2 7\n')
  })

  test(`${PLATFORM_SLUG} doc revision projects the selected audience and refuses an absent audience`, async () => {
    await writeDoc({
      scope: 'global',
      subject: null,
      slug: 'revision-audience-command',
      title: 'Audience revision',
      body: 'Shared.\n\n:::section{audience="technical"}\nTechnical.\n:::\n',
      delivery: 'demand',
      audiences: ['technical'],
      reason: 'create audience revision',
    })
    const revision = listDocRevisions('global', null, 'revision-audience-command')[0]!
    const shown = await command([
      'doc',
      'revision',
      'global',
      '-',
      'revision-audience-command',
      revision.record_id,
      '--audience',
      'technical',
    ])
    expect(shown.out).toBe('Shared.\n\nTechnical.\n')
    const refused = await command([
      'doc',
      'revision',
      'global',
      '-',
      'revision-audience-command',
      revision.record_id,
      '--audience',
      'internal',
    ])
    expect(refused.code).toBe(1)
    expect(refused.err).toContain('does not list audience "internal"')
  })

  test(`${PLATFORM_SLUG} doc history and diff use local revisions when hosted history is unavailable`, async () => {
    await writeDoc({
      scope: 'global',
      subject: null,
      slug: 'local-fallback-history',
      title: 'Local fallback',
      body: 'first\n',
      delivery: 'demand',
      reason: 'first local revision',
    })
    await writeDoc({
      scope: 'global',
      subject: null,
      slug: 'local-fallback-history',
      title: 'Local fallback',
      body: 'second\n',
      delivery: 'demand',
      reason: 'second local revision',
    })
    const history = await command([
      'doc',
      'history',
      'global',
      '-',
      'local-fallback-history',
      '--json',
    ])
    expect(JSON.parse(history.out).map(({ reason }: { reason: string }) => reason)).toEqual([
      'second local revision',
      'first local revision',
    ])
    const diff = await command(['doc', 'diff', 'global', '-', 'local-fallback-history'])
    expect(diff.out).toContain('-first\n+second')
  })

  test(`${PLATFORM_SLUG} doc revision resolves a hosted-derived number`, async () => {
    const doc = await writeDoc({
      scope: 'global',
      subject: null,
      slug: 'hosted-numbered-revision',
      title: 'Hosted number',
      body: 'local body\n',
      delivery: 'demand',
      reason: 'local revision',
    })
    const local = readDocRevision('global', null, 'hosted-numbered-revision', doc.revision!)
    const result = await command(
      ['doc', 'revision', 'global', '-', 'hosted-numbered-revision', '7'],
      '',
      async () => ({
        revisions: [],
        resolve: () => doc.revision!,
        revision: (identifier) => ({
          ...local,
          number: Number(identifier),
          body: 'hosted body\n',
        }),
        diff: () => '',
      }),
    )
    expect(result.out).toBe('hosted body\n')
  })

  test(`${PLATFORM_SLUG} doc restore accepts a hosted-only revision without local fallback`, async () => {
    const doc = await writeDoc({
      scope: 'global',
      subject: null,
      slug: 'hosted-only-restore',
      title: 'Hosted only',
      body: 'local body\n',
      delivery: 'demand',
      reason: 'local revision',
    })
    const local = readDocRevision('global', null, 'hosted-only-restore', doc.revision!)
    const hostedId = newRecordId()
    const result = await command(
      ['doc', 'restore', 'global', '-', 'hosted-only-restore', '7', '--reason', 'restore'],
      '',
      async () => ({
        revisions: [],
        resolve: (identifier) => (identifier === '7' ? hostedId : identifier),
        revision: () => ({ ...local, record_id: hostedId, number: 7, body: 'hosted body\n' }),
        diff: () => '',
      }),
    )
    expect(result.code).toBe(0)
    expect(getDoc('global', null, 'hosted-only-restore')?.body).toBe('hosted body\n')
  })

  test(`${PLATFORM_SLUG} doc restore resolves hosted target and expectation numbers to local record ids`, async () => {
    const first = await writeDoc({
      scope: 'global',
      subject: null,
      slug: 'hosted-local-restore',
      title: 'Hosted local',
      body: 'first\n',
      delivery: 'demand',
      reason: 'first revision',
    })
    const second = await writeDoc({
      scope: 'global',
      subject: null,
      slug: 'hosted-local-restore',
      title: 'Hosted local',
      body: 'second\n',
      delivery: 'demand',
      reason: 'second revision',
    })
    const local = readDocRevision('global', null, 'hosted-local-restore', first.revision!)
    const result = await command(
      [
        'doc',
        'restore',
        'global',
        '-',
        'hosted-local-restore',
        '41',
        '--expect',
        '42',
        '--reason',
        'restore first',
      ],
      '',
      async () => ({
        revisions: [],
        resolve: (identifier) => {
          if (identifier === '41') return first.revision!
          if (identifier === '42') return second.revision!
          return identifier
        },
        revision: () => local,
        diff: () => '',
      }),
    )
    expect(result.code).toBe(0)
    expect(getDoc('global', null, 'hosted-local-restore')?.body).toBe('first\n')
  })

  test(`${PLATFORM_SLUG} doc history refuses when the injected authoritative read fails`, async () => {
    await writeDoc({
      scope: 'global',
      subject: null,
      slug: 'failed-history',
      title: 'Failed',
      body: 'local\n',
      delivery: 'demand',
      reason: 'local revision',
    })
    const result = await command(
      ['doc', 'history', 'global', '-', 'failed-history'],
      '',
      async () => {
        throw new Error(`hosted read failed; run ${PLATFORM_SLUG} record whoami, or retry`)
      },
    )
    expect(result.code).toBe(1)
    expect(result.out).toBe('')
    expect(result.err).toContain(`hosted read failed; run ${PLATFORM_SLUG} record whoami, or retry`)
  })

  test(`${PLATFORM_SLUG} doc consume stamps the session and preserves the document outside its fields`, async () => {
    const body =
      '---\r\nstatus: open\r\nepic: demo\r\nproject: known\r\nwritten: 2026-09-03T00:00:00.000Z\r\n---\r\n\r\nNEXT ACTION  \r\n'
    await setDoc({ scope: 'global', subject: null, slug: 'take-it', title: 'Take it', body })
    const priorSession = process.env.CLAUDE_CODE_SESSION_ID
    process.env.CLAUDE_CODE_SESSION_ID = 'consume-test-session'
    try {
      const result = await consumeDoc('global', null, 'take-it')
      expect(result.already_consumed).toBe(false)
      const consumed = getDoc('global', null, 'take-it')!.body
      expect(consumed).toMatch(
        /^---\r\nstatus: consumed\r\nconsumed: \d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z\r\nconsumed_by: consume-test-session\r\nepic:/,
      )
      expect(consumed.slice(consumed.indexOf('epic:'))).toBe(body.slice(body.indexOf('epic:')))
      expect(parseResumeFrontmatter(consumed)).toMatchObject({
        status: 'consumed',
        consumed_by: 'consume-test-session',
      })
    } finally {
      if (priorSession === undefined) delete process.env.CLAUDE_CODE_SESSION_ID
      else process.env.CLAUDE_CODE_SESSION_ID = priorSession
    }
  })

  test('CLI and MCP consume resolve an omitted subject from the only stored match', async () => {
    const project = 'consume-subject-project'
    const body = `---\nstatus: open\nepic: DEV-2897\nproject: ${project}\nwritten: 2026-12-15T00:00:00.000Z\n---\n\nNEXT ACTION: continue\n`
    upsertProject({
      recordId: newRecordId(),
      name: project,
      path: '/w/consume-subject-project',
      settings: {},
    })
    for (const slug of ['cli-subjectless', 'mcp-subjectless']) {
      await setDoc({ scope: 'resume', subject: project, slug, title: slug, body })
    }

    const cli = await command(['doc', 'consume', 'cli-subjectless', '--scope', 'resume'])
    expect(cli.code).toBe(0)
    expect(cli.out).toContain(`consumed resume/${project}/cli-subjectless`)

    const server = createDocsMcpServer()
    const client = new Client({ name: 'doc-consume-test', version: '1.0.0' })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await server.connect(serverTransport)
    await client.connect(clientTransport)
    try {
      const result = await client.callTool({
        name: 'consume_doc',
        arguments: { scope: 'resume', slug: 'mcp-subjectless' },
      })
      const content =
        'content' in result && Array.isArray(result.content) ? result.content[0] : null
      expect(content).toMatchObject({ type: 'text' })
      expect(JSON.parse(content && 'text' in content ? content.text : '{}')).toMatchObject({
        subject: project,
        slug: 'mcp-subjectless',
      })
    } finally {
      await client.close()
      await server.close()
    }
  })

  test(`${PLATFORM_SLUG} doc consume reports an already-consumed document without rewriting it`, async () => {
    const body =
      '---\nstatus: consumed\nconsumed: 2026-09-03T01:02:03.000Z\nconsumed_by: first-session\nepic: demo\n---\n\nBODY\n'
    await setDoc({ scope: 'global', subject: null, slug: 'taken', title: 'Taken', body })
    const before = getDoc('global', null, 'taken')!
    expect((await consumeDoc('global', null, 'taken')).already_consumed).toBe(true)
    expect(getDoc('global', null, 'taken')).toEqual(before)
  })

  test(`${PLATFORM_SLUG} doc consume hands a resume author's run to the successor and prints the move`, async () => {
    const project = 'consume-handoff-project'
    upsertProject({
      recordId: newRecordId(),
      name: project,
      path: '/w/consume-handoff-project',
      settings: {},
    })
    const priorSession = process.env.CLAUDE_CODE_SESSION_ID
    process.env.CLAUDE_CODE_SESSION_ID = 'command-brief-author'
    try {
      await setDoc({
        scope: 'resume',
        subject: project,
        slug: 'command-handoff',
        title: 'Command handoff',
        body: `---\nstatus: open\nepic: DEV-1722\nproject: ${project}\nwritten: 2026-10-24T00:00:00.000Z\n---\n\nNEXT ACTION: continue\n`,
      })
      const root = addRun({
        agent: 'codex',
        job: 'implement',
        status: 'running',
        session: 'command-brief-author',
      })
      process.env.CLAUDE_CODE_SESSION_ID = 'command-brief-consumer'

      const result = await command([
        'doc',
        'consume',
        'command-handoff',
        '--scope',
        'resume',
        '--subject',
        project,
      ])

      expect(result.code).toBe(0)
      expect(result.out).toContain('1 moved (owed), 0 left with the author (finished)')
      expect(db().query('SELECT session_id FROM run WHERE record_id=?').get(root)).toEqual({
        session_id: 'command-brief-consumer',
      })
    } finally {
      if (priorSession === undefined) delete process.env.CLAUDE_CODE_SESSION_ID
      else process.env.CLAUDE_CODE_SESSION_ID = priorSession
    }
  })
})
