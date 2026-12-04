import { expect, test } from 'bun:test'
import { assertForgeVisibility, githubForgeVisibilityLookup } from './project-visibility.ts'

test('a mismatched forge visibility is refused through the injected lookup', () => {
  const lookedUp: string[] = []
  expect(() =>
    assertForgeVisibility({
      project: 'example',
      repository: 'owner/example',
      declared: 'public',
      lookup: (repository) => {
        lookedUp.push(repository)
        return { exitCode: 0, stdout: '{"visibility":"PRIVATE"}', stderr: '' }
      },
    }),
  ).toThrow(
    'example: declared repository visibility public does not match forge visibility private for owner/example',
  )
  expect(lookedUp).toEqual(['owner/example'])
})

test('a missing gh binary becomes the ordinary remedy-carrying visibility refusal', () => {
  let receivedEnvironment: unknown
  expect(() =>
    assertForgeVisibility({
      project: 'example',
      repository: 'owner/example',
      declared: 'public',
      lookup: (repository) =>
        githubForgeVisibilityLookup(
          repository,
          (_argv, environment) => {
            receivedEnvironment = environment
            throw new Error('Executable not found in $PATH: gh')
          },
          { GH_TOKEN: 'fixture-token' },
        ),
    }),
  ).toThrow('cleared by: restore gh access')
  expect(receivedEnvironment).toEqual({ GH_TOKEN: 'fixture-token' })
})
