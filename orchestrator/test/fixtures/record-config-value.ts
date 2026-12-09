import type { RecordConfigRouteDeps } from '../../src/record/record-api-config-contract.ts'

export function idleConfigValueDeps(): Pick<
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
