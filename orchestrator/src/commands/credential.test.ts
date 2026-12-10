import { expect, test } from 'bun:test'
import { Command } from 'commander'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import {
  registerCredentialCommands,
  typedCredentialPathsForSpaces,
  validateBindingExclusivity,
} from './credential.ts'

async function runCredential(argv: string[]): Promise<void> {
  const program = new Command().enablePositionalOptions().exitOverride()
  registerCredentialCommands(program)
  await program.parseAsync(['credential', ...argv], { from: 'user' })
}

test('credential set exits non-zero with its config set remedy', async () => {
  await expect(
    runCredential(['set', 'openrouter/api-key', '--project', PLATFORM_SLUG]),
  ).rejects.toThrow(
    `${PLATFORM_SLUG} credential set is retired; use ${PLATFORM_SLUG} config set <path>`,
  )
})

test('credential delete exits non-zero with its config delete remedy', async () => {
  await expect(runCredential(['delete', 'openrouter/api-key'])).rejects.toThrow(
    `${PLATFORM_SLUG} credential delete is retired; use ${PLATFORM_SLUG} config delete <path>`,
  )
})

test('credential list exits non-zero with its config list remedy', async () => {
  await expect(runCredential(['list'])).rejects.toThrow(
    `${PLATFORM_SLUG} credential list is retired; use ${PLATFORM_SLUG} config list`,
  )
})

test('credential prefer exits non-zero and explains config scope precedence', async () => {
  await expect(
    runCredential([
      'prefer',
      'openrouter/api-key',
      '--project',
      PLATFORM_SLUG,
      '--use',
      'personal',
    ]),
  ).rejects.toThrow(
    `${PLATFORM_SLUG} config set <path> --mode live|test|default; the preference is now expressed by which row exists at the narrower personal-over-shared scope`,
  )
})

test('credential reach exits non-zero with its config set reach remedy', async () => {
  await expect(
    runCredential(['reach', 'openrouter/api-key', '--account', '--spaces', 'all']),
  ).rejects.toThrow(
    `${PLATFORM_SLUG} credential reach is retired; use ${PLATFORM_SLUG} config set <path> --account --reach <spaces>`,
  )
})

test('credential resolve exits non-zero with config get or config run according to its form', async () => {
  await expect(runCredential(['resolve', 'openrouter/api-key'])).rejects.toThrow(
    `${PLATFORM_SLUG} credential resolve is retired; use ${PLATFORM_SLUG} config get <path>`,
  )
  await expect(
    runCredential([
      'resolve',
      'openrouter/api-key',
      '--project',
      PLATFORM_SLUG,
      '--reveal-to-env',
      'KEY',
      '--',
      'example-command',
    ]),
  ).rejects.toThrow(
    `${PLATFORM_SLUG} credential resolve is retired; use ${PLATFORM_SLUG} config run --path <path> -- <command>`,
  )
})

test('binding exclusivity refuses --project combined with --account or --space', () => {
  for (const options of [
    { project: 'project-one', account: true },
    { project: 'project-one', space: 'space-one' },
  ]) {
    expect(() => validateBindingExclusivity(options), JSON.stringify(options)).toThrow(
      '--account, --project, and --space are mutually exclusive',
    )
  }
})

test('typed credential paths include the active space and account in parallel', async () => {
  await expect(
    typedCredentialPathsForSpaces('active-space', 'personal-space', async (spaceId) => [
      {
        provider: spaceId === 'active-space' ? 'openrouter' : 'vercel',
        name: null,
        type: 'api-key',
        mode: 'default',
      },
    ]),
  ).resolves.toEqual([
    { path: 'openrouter/api-key', mode: 'default' },
    { path: 'vercel/api-key', mode: 'default' },
  ])
})

test('typed credential paths reject the whole lookup when either space read fails', async () => {
  await expect(
    typedCredentialPathsForSpaces('active-space', 'personal-space', async (spaceId) => {
      if (spaceId === 'personal-space') throw new Error('fixture account listing unavailable')
      return [{ provider: 'openrouter', name: null, type: 'api-key', mode: 'default' }]
    }),
  ).rejects.toThrow('fixture account listing unavailable')
})

test('typed credential paths list once when the active space is personal', async () => {
  let read = 0
  await expect(
    typedCredentialPathsForSpaces('personal-space', 'personal-space', async () => [
      {
        provider: ++read === 1 ? 'openrouter' : 'vercel',
        name: null,
        type: 'api-key',
        mode: 'default',
      },
    ]),
  ).resolves.toEqual([{ path: 'openrouter/api-key', mode: 'default' }])
})
