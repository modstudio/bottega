import { expect, spyOn, test } from 'bun:test'
import { rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { getDoc } from '../../test/fixtures/doc-local-read.ts'
import { git } from '../../test/fixtures/offline-branch-landing.ts'
import { setDoc } from '../doc/docs.ts'
import type { PullRequestCheck } from '../pull-request/merge-decision.ts'
import { canonMirrorPortFor, mirrorRepositoryCanon } from './canon-mirror.ts'
import {
  mirrorFixturePort,
  mirrorRepository,
  registerManagedMirror,
} from './canon-mirror-ownership.fixture.ts'

const branch = 'DEV-1002-canon-mirror'
const url = 'https://example.test/pull/7'

async function runMirrorFixture(
  name: string,
  mergeQueue: boolean,
  exercise: (fixture: {
    advanceLanding: () => void
    run: (dryRun?: boolean) => ReturnType<typeof mirrorRepositoryCanon>
    actions: string[][]
    setChecks: (value: PullRequestCheck[]) => void
    replaceHead: () => void
  }) => Promise<void>,
) {
  const root = mirrorRepository(name)
  let remoteHead: string | null = null
  let opened = false
  let checks: PullRequestCheck[] = []
  const actions: string[][] = []
  const spawn = Bun.spawnSync.bind(Bun)
  const commands = spyOn(Bun, 'spawnSync').mockImplementation(((argv: string[], options) => {
    if (argv[0] !== 'gh') return spawn(argv, options)
    const args = argv.slice(1)
    if (args[1] !== 'list') actions.push(args)
    let output = ''
    switch (args[1]) {
      case 'list':
        output = JSON.stringify(
          opened
            ? [
                {
                  number: 7,
                  url,
                  headRefOid: remoteHead,
                  headRefName: branch,
                  baseRefName: 'main',
                },
              ]
            : [],
        )
        break
      case 'create':
        opened = true
        output = url
        break
      case 'checks':
        output = JSON.stringify(checks)
        break
    }
    return { exitCode: 0, stdout: Buffer.from(output), stderr: Buffer.alloc(0) }
  }) as typeof Bun.spawnSync)
  try {
    await registerManagedMirror(root, name, {
      autonomy: { stages: { ship: 'auto' } },
      release: { rungs: [], mergeMethod: 'rebase', requiredChecks: ['ci'], mergeQueue },
    })
    const forge = mirrorFixturePort(root)
    const forgeAdapter = canonMirrorPortFor({})
    const port = {
      ...forge,
      refTip: forgeAdapter.refTip,
      pullRequest: forgeAdapter.pullRequest,
      openPullRequest: forgeAdapter.openPullRequest,
      refreshPullRequest: forgeAdapter.refreshPullRequest,
      remoteBranchTip: () => remoteHead,
      push: (cwd: string) => {
        remoteHead = git(cwd, 'rev-parse', 'HEAD')
        actions.push(['push', remoteHead])
      },
    }
    await exercise({
      advanceLanding: () => {
        writeFileSync(join(root, 'unrelated.txt'), 'Unrelated landing change.\n')
        git(root, 'add', 'unrelated.txt')
        git(root, 'commit', '-m', 'unrelated landing change')
        git(root, 'update-ref', 'refs/remotes/origin/main', 'HEAD')
      },
      run: (dryRun = false) =>
        mirrorRepositoryCanon({
          project: name,
          dryRun,
          port,
          noteFailure: async () => {},
        }),
      actions,
      setChecks: (value) => {
        checks = value
      },
      replaceHead: () => {
        const parent = git(root, 'rev-parse', `${remoteHead}^`)
        remoteHead = git(root, 'commit-tree', `${remoteHead}^{tree}`, '-p', parent, '-m', 'foreign')
      },
    })
  } finally {
    commands.mockRestore()
    rmSync(root, { recursive: true, force: true })
  }
}

test('the scheduled exact copy opens without review and arms the queue before checks', async () => {
  await runMirrorFixture('canon-mirror-queue', true, async ({ run, actions }) => {
    const [result] = await run()
    expect(result).toMatchObject({ failed: false, text: expect.stringContaining('queued') })
    expect(actions).toEqual([
      ['push', expect.any(String)],
      [
        'pr',
        'create',
        '--title',
        expect.any(String),
        '--body-file',
        expect.any(String),
        '--base',
        'main',
        '--head',
        branch,
      ],
      ['pr', 'merge', '7', '--auto', '--match-head-commit', actions[0]![1]],
    ])
  })
}, 20_000)

const check = (
  name: string,
  bucket: PullRequestCheck['bucket'],
  state: string,
): PullRequestCheck => ({ name, bucket, state, link: '' })

test('pending and failed required checks retain the exact open PR until it passes', async () => {
  await runMirrorFixture(
    'canon-mirror-deferred-merge',
    false,
    async ({ run, actions, setChecks, advanceLanding }) => {
      setChecks([check('ci', 'pending', 'IN_PROGRESS')])
      expect((await run())[0]?.text).toContain('required checks do not prove')
      actions.length = 0
      expect((await run(true))[0]?.text).toContain('dry-run: exact PR retained')
      expect(actions).toEqual([])
      setChecks([check('ci', 'fail', 'FAILURE')])
      expect((await run())[0]?.text).toContain('ci: FAILURE')
      expect(actions.map((args) => args[1])).toEqual(['checks'])

      actions.length = 0
      advanceLanding()
      setChecks([check('ci', 'pass', 'SUCCESS'), check('undeclared', 'skipping', 'SKIPPED')])
      expect((await run())[0]?.text).toContain('; merged')
      expect(actions).toEqual([
        ['pr', 'checks', '7', '--json', 'name,bucket,state,link'],
        ['pr', 'merge', '7', '--rebase', '--match-head-commit', expect.any(String)],
      ])
    },
  )
}, 20_000)

test('a stale open PR is republished against the new store revision', async () => {
  const name = 'canon-mirror-republish'
  await runMirrorFixture(name, false, async ({ run, actions }) => {
    expect((await run())[0]?.text).toContain('PR opened')
    const previous = actions[0]![1]
    actions.length = 0
    await setDoc({
      scope: 'canon',
      subject: name,
      slug: 'AGENTS.md',
      title: 'AGENTS.md',
      body: 'Updated managed context.\n',
      reason: 'update fixture',
      expectedRevision: getDoc('canon', name, 'AGENTS.md')!.revision!,
    })
    expect((await run())[0]?.text).toContain('PR updated')
    expect(actions[0]).toEqual(['push', expect.any(String)])
    expect(actions[0]?.[1]).not.toBe(previous)
  })
}, 20_000)

test('an open PR at a head the job never recorded is not merged', async () => {
  await runMirrorFixture(
    'canon-mirror-unrecorded-head',
    false,
    async ({ run, actions, setChecks, replaceHead }) => {
      await run()
      actions.length = 0
      replaceHead()
      setChecks([check('ci', 'pass', 'SUCCESS')])
      await run()
      expect(actions.filter((args) => args[1] === 'merge')).toEqual([])
    },
  )
}, 20_000)
