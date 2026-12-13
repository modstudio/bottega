import { expect, test } from 'bun:test'
import { startBoundedSync } from './bounded-process.ts'
import { PLATFORM_SLUG } from './brand.ts'
import { replacementConfigPath } from './config-path-replacements.ts'
import * as operatorCredentials from './operator-credentials.ts'
import {
  type OperatorCredentialDefinition,
  operatorCredentialPath,
  operatorCredentialRevealArgv,
  operatorCredentialRevealCommand,
  operatorCredentialSetCommand,
  RECORD_MIGRATE_OPERATOR_CREDENTIAL,
} from './operator-credentials.ts'

function isOperatorCredentialDefinition(value: unknown): value is OperatorCredentialDefinition {
  if (!value || typeof value !== 'object') return false
  const candidate = value as Partial<OperatorCredentialDefinition>
  return (
    typeof candidate.overrideVariable === 'string' &&
    typeof candidate.identity?.provider === 'string' &&
    typeof candidate.identity.name === 'string' &&
    typeof candidate.identity.type === 'string'
  )
}

test('operator credentials use current display paths in their commands', () => {
  const definitions = (Object.values(operatorCredentials) as unknown[]).filter(
    isOperatorCredentialDefinition,
  )

  expect(definitions.length).toBeGreaterThan(0)
  for (const definition of definitions) {
    const path = operatorCredentialPath(definition)
    expect(replacementConfigPath(path)).toBe(path)
    expect(operatorCredentialSetCommand(definition)).toContain(path)
  }
})

test('the rendered reveal command preserves every argument through bash', () => {
  const argv = [PLATFORM_SLUG, 'release', 'run', PLATFORM_SLUG, '--rung', 'hosted-api']
  const command = operatorCredentialRevealCommand(RECORD_MIGRATE_OPERATOR_CREDENTIAL, argv)
  const result = startBoundedSync(
    ['bash', '-c', `${PLATFORM_SLUG}() { printf '%s\\n' "$@"; }; ${command}`],
    { budget: 'setup-command' },
  )

  expect(result.exitCode).toBe(0)
  expect(result.stderr).toBe('')
  expect(result.stdout.trimEnd().split('\n')).toEqual(
    operatorCredentialRevealArgv(RECORD_MIGRATE_OPERATOR_CREDENTIAL, argv),
  )
})
