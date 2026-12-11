import { expect, test } from 'bun:test'
import { Command } from 'commander'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { addRemovedPrCommands } from './removed-pr-commands.ts'

test('pr override refuses, names the entry form and stays out of help', async () => {
  const pr = addRemovedPrCommands(new Command('pr'))
  expect(pr.helpInformation()).not.toContain('override')
  let message = ''
  try {
    await pr.parseAsync(['override', '--reason', 'x', '--from-operator'], { from: 'user' })
  } catch (error) {
    message = error instanceof Error ? error.message : String(error)
  }
  expect(message).toContain('refusal: pull-request.override-removed')
  expect(message).toContain(`${PLATFORM_SLUG} --override pull-request.triage-incomplete`)
})
