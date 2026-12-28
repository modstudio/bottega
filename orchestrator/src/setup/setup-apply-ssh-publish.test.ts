import { expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import {
  applySetupActions,
  type SetupEnvironmentService,
  setupResultsRequireAttention,
} from './setup-apply.ts'

const service = { add: async () => {}, fillAbsent: async () => {} }

test('SSH publication waiting for sign-in does not require attention or make a network call', async () => {
  let publishCalls = 0
  const results = await applySetupActions([{ kind: 'publish-ssh-host' }], service, {
    recordSessionPresent: () => false,
    migrateEnvironment: async () => ({ status: 'unchanged', message: null }),
    publishSshHost: async () => {
      publishCalls += 1
      throw new Error('must not publish before sign-in')
    },
  })

  expect(publishCalls).toBe(0)
  expect(results[0]).toMatchObject({
    status: 'follow-up',
    condition: 'waiting-for-sign-in',
    message: `SSH host publish waits for record sign-in; retry ${PLATFORM_SLUG} machine setup apply`,
  })
  expect(setupResultsRequireAttention(results)).toBe(false)
})

test('SSH publication reports dropped unverified logins and other skips require attention', async () => {
  const environment = (outcome: {
    status: 'published' | 'skipped'
    message: string
  }): SetupEnvironmentService => ({
    recordSessionPresent: () => true,
    migrateEnvironment: async () => ({ status: 'unchanged', message: null }),
    publishSshHost: async () => outcome,
  })
  const published = await applySetupActions(
    [{ kind: 'publish-ssh-host' }],
    service,
    environment({
      status: 'published',
      message: 'SSH host machine-new: published; unverified logins were dropped',
    }),
  )
  expect(published[0]).toMatchObject({
    status: 'applied',
    message: 'SSH host machine-new: published; unverified logins were dropped',
  })

  const skipped = await applySetupActions(
    [{ kind: 'publish-ssh-host' }],
    service,
    environment({ status: 'skipped', message: 'SSH host publish skipped: trust log unverified' }),
  )
  expect(skipped[0]).toMatchObject({ status: 'follow-up' })
  expect(setupResultsRequireAttention(skipped)).toBe(true)
})
