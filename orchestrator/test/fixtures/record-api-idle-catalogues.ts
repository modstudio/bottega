function idlePortDeps() {
  const unused = async () => {
    throw new Error('hosted port catalogue is unused in this fixture')
  }
  return { listPortCatalogue: async () => [], writePort: unused }
}

function idleCredentialDeps() {
  const unused = async () => {
    throw new Error('hosted credential preferences are unused in this fixture')
  }
  return {
    listCredentialPreferences: async () => [],
    readCredentialPreferences: async () => [],
    putCredentialPreference: unused,
    deleteCredentialPreference: async () => undefined,
  }
}

import type { RecordConfigRouteDeps } from '../../src/record/record-api-config-contract.ts'

function idleConfigValueDeps(): Pick<
  RecordConfigRouteDeps,
  'listConfigValues' | 'getConfigValue' | 'putConfigValue' | 'deleteConfigValue'
> {
  const unused = async (): Promise<never> =>
    Promise.reject(new Error('hosted config values are unused in this fixture'))
  return {
    listConfigValues: async () => [],
    getConfigValue: async () => null,
    putConfigValue: unused,
    deleteConfigValue: unused,
  }
}

export function idleCatalogueDeps() {
  return { ...idlePortDeps(), ...idleCredentialDeps(), ...idleConfigValueDeps() }
}
