import { expect, test } from 'bun:test'
import { PLATFORM_SLUG } from './brand.ts'
import { scheduleInstallerCommand } from './launchd-owners.ts'

test('the schedule installer command follows the running platform', () => {
  expect(scheduleInstallerCommand('linux', 'ops/install.sh')).toBe(
    `${PLATFORM_SLUG} machine setup apply`,
  )
  expect(scheduleInstallerCommand('darwin', 'ops/install.sh')).toBe('ops/install.sh')
})
