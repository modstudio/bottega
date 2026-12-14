import { expect, test } from 'bun:test'
import { retiredEnvironmentLaunchEntries } from './settings-machine-mcp-retirement.ts'

test('retires only entries launched through mcp-run', () => {
  expect(
    retiredEnvironmentLaunchEntries({
      retired: { command: '/home/test/.claude/mcp/mcp-run', args: ['starship'] },
      path: { command: '/opt/mcp/run', args: [] },
      url: { url: 'https://mcp-run.example.test/mcp' },
    }),
  ).toEqual(['retired'])
})
