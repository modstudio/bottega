import { expect, test } from 'bun:test'
import { replacementConfigPath } from './config-path-replacements.ts'
import * as operatorCredentials from './operator-credentials.ts'
import {
  type OperatorCredentialDefinition,
  operatorCredentialPath,
  operatorCredentialResolveCommand,
  operatorCredentialSetCommand,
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
    expect(operatorCredentialResolveCommand(definition)).toContain(path)
  }
})
