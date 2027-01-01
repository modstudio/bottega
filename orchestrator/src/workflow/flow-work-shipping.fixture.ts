// concern: shipping evidence for the shared workflow store contract
import type { Database } from 'bun:sqlite'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import type { WorkflowEvidenceInput } from './workflow-evidence-input.ts'
import { gatherReviewOwedFloor } from './workflow-review-owed-floor.ts'

const root = fileURLToPath(new URL('../../..', import.meta.url))

function createShippingCheckout(path: string, branch: string) {
  function git(...args: string[]) {
    const result = Bun.spawnSync(['git', '-C', path, ...args], { stderr: 'pipe' })
    if (result.exitCode !== 0)
      throw new Error(
        `fixture git ${args[0]} failed with exit ${result.exitCode}; check Git and the fixture checkout`,
      )
    return result.stdout.toString().trim()
  }
  git('init', '-b', 'main')
  git('config', 'user.name', 'Workflow Fixture')
  git('config', 'user.email', 'fixture@example.test')
  git('commit', '--allow-empty', '-m', 'Base')
  git('checkout', '-b', branch)
  writeFileSync(join(path, 'example.ts'), 'export const result = 1\n')
  git('add', 'example.ts')
  git('commit', '-m', 'Build the change')
  return git('rev-parse', 'HEAD')
}

function configureShippingProject(database: Database, project: string) {
  database.run('UPDATE project SET settings=json_patch(settings,?) WHERE name=?', [
    JSON.stringify({
      trunk: 'main',
      steps: { 'flag-check': 'on', 'suggest-collaborators': 'on' },
      screenUsers: { server: 'fixture', tool: 'screen-users' },
      release: { rungs: [{ name: 'staging', branch: 'main' }] },
      tracker: {
        states: { review: 'review', waiting: 'review', active: 'active', done: 'done' },
        reviewStages: { waiting: 'waiting', active: 'review' },
      },
      review: { lenses: [{ lens: 'ui', paths: ['web/**'] }] },
    }),
    project,
  ])
}

export type ShippingWork = ReturnType<typeof shippingWork>

export function shippingWork(
  database: Database,
  project: string,
  work: { key: string; context: { taskRecordId: string; session: string } },
  path: string,
) {
  const branch = `${work.key}-work`
  const head = createShippingCheckout(path, branch)
  configureShippingProject(database, project)
  const repository = 'https://github.com/workflow-fixture/example'
  const pullRequestReads: [string | undefined, string | number][] = []
  const commandFor: Record<string, [string[], string]> = {
    'measure-class': [['sh', '-c', 'printf "1\\n"'], '1\n'],
    verify: [['true'], 'The fixed case passes.'],
    'rebase-trunk': [['git', 'rebase', 'main'], 'Rebased.'],
    'apply-findings': [['true'], 'No accepted findings remain.'],
    'record-review': [
      [join(root, 'bin', PLATFORM_SLUG), 'review', 'project-record', branch],
      'Review recorded.',
    ],
    'run-gate': [[join(root, 'bin', PLATFORM_SLUG), 'gate', 'run'], 'Gate passed.'],
    'merge-pr': [[join(root, 'bin', PLATFORM_SLUG), 'pr', 'merge', `${repository}/pull/42`], head],
    'finish-ship-cleanup': [
      [join(root, 'bin', PLATFORM_SLUG), 'tree', 'ship-cleanup', branch],
      'kept: none',
    ],
    'promote-release': [
      [join(root, 'bin', PLATFORM_SLUG), 'release', 'run', project, '--rung', 'staging'],
      `Observed ${head} live on staging.`,
    ],
  }
  function evidence(slug: string): WorkflowEvidenceInput | undefined {
    const at = new Date().toISOString()
    if (slug === 'open-pr') return { artifacts: [`${repository}/pull/42`] }
    if (slug === 'acceptance') return { artifacts: [`${work.key}/1`] }
    if (slug === 'merge-pr')
      database.run(
        `INSERT INTO landing_triage_snapshot
        (record_id,project,project_record_id,branch,tip,tree,pr_number,review_record_ids,patch_id,tier,lens_rounds,finding_count,at)
       VALUES (?,?,(SELECT record_id FROM project WHERE name=?),?,?,?,42,'[]','patch',1,0,0,?)`,
        [newRecordId(), project, project, branch, head, head, at],
      )
    const command = commandFor[slug]
    if (!command) return undefined
    const id = newRecordId()
    database.run(
      `INSERT INTO probe (record_id,command,cwd,head_commit,exit_code,output_tail,created_at,kind,session_id)
       VALUES (?,?,?,?,0,?,?,'exec',?)`,
      [id, JSON.stringify(command[0]), path, head, command[1], at, work.context.session],
    )
    const artifacts = [`exec:${id}`]
    if (slug === 'measure-class') return { artifacts, className: 'Incorrect result' }
    if (slug !== 'run-gate') return { artifacts }
    const gate = newRecordId()
    database.run(
      `INSERT INTO gate_execution (record_id,requested_at,started_at,finished_at,exit_code,cwd,head_commit)
       VALUES (?,?,?,?,0,?,?)`,
      [gate, at, at, at, path, head],
    )
    return { artifacts, gate }
  }
  return {
    path,
    branch,
    pullRequestReads,
    evidence,
    ports(slug: string | undefined) {
      return {
        reviewOwed: (name: string, args: Record<string, string>, runBranch?: string | null) =>
          gatherReviewOwedFloor(name, args, database, runBranch ?? null),
        readTaskDocument: async () => ({
          id: 'acceptance',
          label: `${work.key}/1`,
          task_record_id: work.context.taskRecordId,
          updated_at: new Date().toISOString(),
        }),
        readOriginUrl: () => repository,
        viewPullRequest(_project: string, reference: number | string) {
          pullRequestReads.push([slug, reference])
          return {
            state: slug === 'close-task' ? 'MERGED' : 'OPEN',
            mergedAt: null,
            headRefName: branch,
            baseRefName: 'main',
            url: `${repository}/pull/42`,
          }
        },
      }
    },
  }
}
