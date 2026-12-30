import { expect, spyOn, test } from 'bun:test'
import { Command } from 'commander'
import { commandSpaces, withRequestedSpace } from '../../../shared/command-space.ts'
import { gitToplevel } from '../../../shared/git.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import {
  createMemoryRecordApiClient,
  installRecordApiClient,
} from '../../test/fixtures/record-api.ts'
import { currentProjectRepository, projectAt, upsertProject } from '../project/projects.ts'
import { POST_LANDING_REPORTED_EXIT_CODE } from '../pull-request/pr-landed-exit-codes.ts'
import postLandingFixture from '../pull-request/pr-post-landing-payload.fixture.json'
import { createPullRequestCommand, mergePullRequestCommand, register } from './pull-request.ts'
import { drainStdout } from './support.ts'

test('pr checks the registered checkout, explicit project, and post-landing project owner', async () => {
  const home = newRecordId()
  const team = newRecordId()
  const cwd = gitToplevel(process.cwd())!
  const projectId = newRecordId()
  upsertProject({ recordId: projectId, name: 'pr-team', path: cwd, settings: { space: 'team' } })
  upsertProject({
    recordId: newRecordId(),
    name: 'pr-home',
    path: '/fixture/pr-home',
    settings: { space: 'home', repository: 'example/other' },
  })
  expect(projectAt(cwd)?.recordId).toBe(projectId)

  const fixture = createMemoryRecordApiClient()
  const identity = await fixture.whoami()
  let membershipReads = 0
  installRecordApiClient({
    ...fixture,
    async whoami() {
      membershipReads++
      return {
        ...identity,
        activeSpaceId: home,
        memberships: [
          { space_id: home, slug: 'home', permission: 'write' },
          { space_id: team, slug: 'team', permission: 'write' },
        ],
      }
    },
  })
  const run = (space: string | undefined, ...args: string[]) => {
    const program = new Command().exitOverride()
    register(program)
    return withRequestedSpace(space, () => program.parseAsync(['pr', ...args], { from: 'user' }))
  }
  const cases = {
    'pr create': ['create', '--cwd', cwd],
    'pr merge': ['merge', '42', '--cwd', cwd],
    'pr check': [
      'check',
      '--local-ref',
      'refs/heads/sample',
      '--remote-ref',
      'refs/heads/sample',
      '--sha',
      'head',
    ],
    'pr ci-record': ['ci-record', '42', '--project', 'pr-team'],
  }
  const exitCode = process.exitCode
  try {
    expect(
      Object.keys(commandSpaces)
        .filter((path) => path.startsWith('pr ') && commandSpaces[path] === 'owner')
        .toSorted(),
    ).toEqual(Object.keys(cases).toSorted())
    for (const [path, args] of Object.entries(cases))
      await expect(run('home', ...args), path).rejects.toThrow('retry with --space team')

    const url = 'https://github.com/example/other/pull/42'
    await expect(run('team', 'merge', url, '--cwd', cwd)).rejects.toThrow('retry with --space home')
    await expect(run('home', 'merge', url, '--cwd', cwd)).rejects.toThrow(
      'pull request belongs to project pr-home',
    )

    const own = currentProjectRepository(projectAt(cwd)!)
    expect(own).not.toBeNull()
    await expect(
      run('home', 'merge', `https://github.com/${own}/pull/999999999`, '--cwd', cwd),
    ).rejects.toThrow('retry with --space team')

    let created = false
    await withRequestedSpace('team', () =>
      createPullRequestCommand([], { cwd }, undefined, async () => {
        created = true
        return { output: '', overrideId: null }
      }),
    )
    expect(created).toBe(true)
    const membershipBefore = membershipReads
    await run(undefined, ...cases['pr check'])
    expect(membershipReads).toBe(membershipBefore)

    const stdin = spyOn(Bun.stdin, 'text').mockResolvedValue(
      JSON.stringify({
        ...postLandingFixture,
        project: 'pr-home',
      }),
    )
    const output: string[] = []
    const stdout = spyOn(process.stdout, 'write').mockImplementation(((
      value: unknown,
      ...rest: unknown[]
    ) => {
      output.push(String(value))
      const done = rest.find((argument) => typeof argument === 'function') as
        | (() => void)
        | undefined
      done?.()
      return true
    }) as typeof process.stdout.write)
    try {
      await withRequestedSpace('team', () => mergePullRequestCommand('42', { postLanding: true }))
      await drainStdout()
      expect(process.exitCode).toBe(POST_LANDING_REPORTED_EXIT_CODE)
      expect(output.join('')).toContain('retry with --space home')
    } finally {
      stdin.mockRestore()
      stdout.mockRestore()
    }
  } finally {
    await drainStdout()
    process.exitCode = exitCode ?? 0
    installRecordApiClient(null)
  }
})
