import { expect, test } from 'bun:test'
import { Command } from 'commander'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { parseSpaceFlags } from '../../../cli/space-flags.ts'
import { registerCredentialCommands } from './credential.ts'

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

test('retired credential verbs reach their remedy without former required arguments', async () => {
  for (const [verb, remedy] of [
    ['set', 'config set <path>'],
    ['delete', 'config delete <path>'],
    ['prefer', 'config set <path>'],
    ['reach', 'config set <path>'],
    ['resolve', 'config get <path>'],
  ] as const) {
    await expect(runCredential([verb]), verb).rejects.toThrow(remedy)
  }
})

test('the entry preserves the retired credential remedy with a typed space', async () => {
  const result = parseSpaceFlags(['credential', 'list', '--space', 'non-active'])
  if ('refusal' in result) throw new Error(result.refusal)
  await expect(runCredential(result.argv.slice(1))).rejects.toThrow(
    `${PLATFORM_SLUG} credential list is retired; use ${PLATFORM_SLUG} config list`,
  )
})
