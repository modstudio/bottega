import { expect, test } from 'bun:test'
import { runPullRequestCommand } from './pr-merge-command.ts'

test('the resolved GitHub token reaches only the child environment', () => {
  const token = 'fixture-owner-token'
  let observed: unknown
  const result = runPullRequestCommand(
    '/fixture',
    ['gh', 'pr', 'view', '42'],
    { GH_TOKEN: token },
    (argv, options) => {
      observed = { argv, env: options.env }
      return { exitCode: 0, stdout: Buffer.from('{}'), stderr: Buffer.from('') } as never
    },
  )
  expect(result.exitCode).toBe(0)
  expect(observed).toMatchObject({
    argv: ['gh', 'pr', 'view', '42'],
    env: { GH_TOKEN: token },
  })
  expect(JSON.stringify((observed as { argv: string[] }).argv)).not.toContain(token)
})
