import { expect, test } from 'bun:test'
import { retiredConfigPaths } from './config-path-replacements.ts'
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
  const retired = new Set(retiredConfigPaths())
  const definitions = Object.values(operatorCredentials).filter(isOperatorCredentialDefinition)

  expect(definitions.length).toBeGreaterThan(0)
  for (const definition of definitions) {
    const path = operatorCredentialPath(definition)
    expect(retired.has(path)).toBeFalse()
    expect(operatorCredentialSetCommand(definition)).toContain(path)
    expect(operatorCredentialResolveCommand(definition)).toContain(path)
  }
})
