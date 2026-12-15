import { expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { connectLaunchPlan } from './mcp-connect.ts'

const base = {
  registeredOwnerPath: null,
  policyTree: null,
  launchKind: 'stdio' as const,
  projectRelative: false,
  homeDirectory: '/home/fixture',
  ownerName: 'fixture',
  serverName: 'server',
}

test('connect launch plan uses an authorized policy tree', () => {
  expect(
    connectLaunchPlan({ ...base, registeredOwnerPath: '/project', policyTree: '/tree' }),
  ).toEqual({ cwd: '/tree' })
})

test('connect launch plan uses a registered owner checkout', () => {
  expect(connectLaunchPlan({ ...base, registeredOwnerPath: '/project' })).toEqual({
    cwd: '/project',
  })
})

test('connect launch plan gives HTTP launches no cwd', () => {
  expect(connectLaunchPlan({ ...base, launchKind: 'http' })).toEqual({ cwd: undefined })
})

test('connect launch plan refuses an unregistered project-relative launch', () => {
  expect(connectLaunchPlan({ ...base, projectRelative: true })).toEqual({
    refusal: `project fixture is not registered on this machine; its server server runs a project-relative command; cleared by: ${PLATFORM_SLUG} project add <path> --name fixture`,
  })
})

test('connect launch plan uses home for an unregistered PATH launch', () => {
  expect(connectLaunchPlan(base)).toEqual({ cwd: '/home/fixture' })
})
