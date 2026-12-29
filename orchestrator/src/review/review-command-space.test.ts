import { expect, test } from 'bun:test'
import { join } from 'node:path'
import { Command } from 'commander'
import { commandSpaces, withRequestedSpace } from '../../../shared/command-space.ts'
import { gitAt, gitToplevel } from '../../../shared/git.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import {
  createMemoryRecordApiClient,
  installRecordApiClient,
} from '../../test/fixtures/record-api.ts'
import { addRun } from '../../test/fixtures/store.ts'
import { register } from '../commands/review.ts'
import { db } from '../database/db.ts'
import { upsertProject } from '../project/projects.ts'

test('review space cases check owners before writing and scope reports to selected evidence', async () => {
  const database = db()
  const cwd = gitToplevel(process.cwd())!
  const home = newRecordId()
  const team = newRecordId()
  const at = new Date().toISOString()
  const base = gitAt(cwd, ['rev-parse', 'HEAD']).stdout.trim()
  const tree = gitAt(cwd, ['rev-parse', 'HEAD^{tree}']).stdout.trim()
  function fixture(project: string, space: string, path: string, number: number) {
    const projectId = newRecordId()
    const review = newRecordId()
    const lens = newRecordId()
    const decision = newRecordId()
    upsertProject({ recordId: projectId, name: project, path, settings: { space, trunk: 'main' } })
    const run = addRun({
      agent: 'codex',
      job: 'review-lens',
      repo: project,
      projectRecordId: projectId,
    })
    database
      .query('UPDATE run SET base_commit=?,branch=?,launch_key=? WHERE record_id=?')
      .run(base, 'fixture', 'DEV-1', run)
    database
      .query(`INSERT INTO review (record_id,number,recorded_at,completed_at,project_record_id,tier,round,patch_id,path_set)
      VALUES (?,?,?,?,?,1,1,'patch','["change.ts"]')`)
      .run(review, number, at, at, projectId)
    database
      .query(`INSERT INTO review_lens
      (record_id,review_record_id,run_record_id,lens,agent,standards_read,files_covered,commands_run,could_not_verify,reviewed_tree)
      VALUES (?,?,?,'correctness','codex','[]','[]','[]','[]',?)`)
      .run(lens, review, run, tree)
    database
      .query(`INSERT INTO review_funnel_decision
      (record_id,project_record_id,surface,branch,head_commit,patch_id,path_set,policy_version,mode,facts_digest,facts,verdict,outcome,recorded_at)
      VALUES (?,?,'review-tier','fixture',?,'patch','[]','builtin','evaluate','fixture',?,?,'advice',?)`)
      .run(
        decision,
        projectId,
        base,
        JSON.stringify({ change: { project, head: base }, postFix: { completed: null } }),
        JSON.stringify({
          change: { project },
          tier: { tier: 1 },
          budget: { roundsUsed: 1 },
          lenses: [{ lens: 'correctness', reason: 'rebase-changed-file' }],
        }),
        at,
      )
    return { run, review, decision }
  }
  const owned = fixture('review-space-home', 'home', cwd, 71)
  const selected = fixture('review-space-team', 'team', join(cwd, 'orchestrator'), 72)
  const personal = newRecordId()
  database
    .query('INSERT INTO review(record_id,number,recorded_at) VALUES (?,73,?)')
    .run(personal, at)
  const client = createMemoryRecordApiClient()
  const identity = await client.whoami()
  let requireNoMembershipRead = false
  installRecordApiClient({
    ...client,
    async whoami() {
      if (requireNoMembershipRead) throw new Error('unexpected membership read')
      return {
        ...identity,
        activeSpaceId: home,
        personalSpaceId: home,
        memberships: [
          { slug: 'home', space_id: home, permission: 'write' },
          { slug: 'team', space_id: team, permission: 'write' },
        ],
      }
    },
  })
  const cli = async (argv: string[], space: string | null = 'team') => {
    const program = new Command().exitOverride()
    const output: string[] = []
    register(program, { log: (...parts) => output.push(parts.join(' ')) })
    await withRequestedSpace(space ?? undefined, () => program.parseAsync(argv, { from: 'user' }))
    return output.join('\n')
  }
  const targets: Record<string, string[]> = {
    'review show': ['review', 'show', owned.review],
    'review record': ['review', 'record', selected.run, owned.run],
    'review triage': ['review', 'triage', owned.review, '1', 'accepted'],
    'review complete': ['review', 'complete', owned.review],
    'review amend': ['review', 'amend', owned.review, '1', 'accepted'],
    'review tier': ['review', 'tier', owned.run],
    'review read': ['review', 'read', '--cwd', cwd, '--note', 'read'],
    'review project-record': [
      'review',
      'project-record',
      'fixture',
      '--cwd',
      cwd,
      '--reason',
      'read',
    ],
    'review confinement clear': [
      'confinement',
      'clear',
      owned.run,
      '--writer',
      'fixture',
      '--note',
      'read',
    ],
  }
  const lists = {
    'review list': async () => {
      const rows = JSON.parse(await cli(['review', 'list', '--json']))
      expect(rows.map((row: { record_id: string }) => row.record_id)).toEqual([selected.review])
      await expect(cli(['review', 'list', '--project', 'review-space-home'])).rejects.toThrow(
        'retry with --space home',
      )
    },
    'review yield': async () => {
      const report = JSON.parse(await cli(['review', 'yield', '--json']))
      expect(report.lenses.map((row: { runs: number }) => row.runs)).toEqual([1])
      await expect(cli(['review', 'yield', '--project', 'review-space-home'])).rejects.toThrow(
        'retry with --space home',
      )
    },
    'review budget': async () => {
      const report = JSON.parse(await cli(['review', 'budget', '--json']))
      expect(report.denominators.eligibleReviewBranches).toBe(1)
    },
    'review coverage-audit': async () => {
      const report = JSON.parse(await cli(['review', 'coverage-audit', '--json']))
      expect(report.review_record_ids).toEqual([selected.review])
    },
    'review scope-proposal': async () => {
      const report = JSON.parse(await cli(['review', 'scope-proposal', '--json']))
      expect(report.projects).toEqual([{ project: 'review-space-team', lenses: [] }])
    },
    'review funnel report': async () => {
      const report = JSON.parse(await cli(['review', 'funnel', 'report', '--json']))
      expect(report.map((row: { project: string }) => row.project)).toEqual(['review-space-team'])
    },
    'review funnel rebase-carry': async () => {
      const report = JSON.parse(await cli(['review', 'funnel', 'rebase-carry', '--json']))
      expect(report.entries.map((row: { recordId: string }) => row.recordId)).toEqual([
        selected.decision,
      ])
    },
  }
  try {
    expect(
      Object.entries(commandSpaces)
        .filter(
          ([path, use]) =>
            path.startsWith('review ') && !path.startsWith('review lens ') && use === 'owner',
        )
        .map(([path]) => path)
        .toSorted(),
    ).toEqual([...Object.keys(targets), ...Object.keys(lists)].toSorted())
    const before = database.query('SELECT * FROM review ORDER BY number').all()
    for (const [name, argv] of Object.entries(targets)) {
      await expect(cli(argv), name).rejects.toThrow('retry with --space home')
      expect(database.query('SELECT * FROM review ORDER BY number').all(), name).toEqual(before)
    }
    const decisionsBefore = database
      .query('SELECT * FROM review_funnel_decision ORDER BY record_id')
      .all()
    const branch = gitAt(cwd, ['branch', '--show-current']).stdout.trim() || 'HEAD'
    await expect(cli(['review', 'tier', branch, '--cwd', cwd])).rejects.toThrow(
      'retry with --space home',
    )
    expect(database.query('SELECT * FROM review ORDER BY number').all()).toEqual(before)
    expect(database.query('SELECT * FROM review_funnel_decision ORDER BY record_id').all()).toEqual(
      decisionsBefore,
    )
    for (const run of Object.values(lists)) await run()
    await expect(cli(['review', 'show', personal])).rejects.toThrow('retry with --space home')
    expect(await cli(['review', 'show', personal, '--json'], 'home')).toContain(personal)
    requireNoMembershipRead = true
    expect(await cli(['review', 'show', owned.review, '--json'], null)).toContain(owned.review)
  } finally {
    installRecordApiClient(null)
  }
})
