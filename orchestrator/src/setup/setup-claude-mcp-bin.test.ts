import { expect, test } from 'bun:test'
import { MCP_SERVER_NAME } from '../../../shared/brand.ts'
import { machineWithMcp, orchServer } from '../../test/fixtures/setup-engine.ts'
import { resolveWorktreeLifecycle } from '../worktree/worktree-lifecycle.ts'
import { decideSetupClaudeMcpBin } from './setup-claude-mcp-bin.ts'
import { proposeSetup } from './setup-engine.ts'
import { planSetupActions, recommendedAnswers } from './setup-planner.ts'

test('keeps a resolved Claude executable that is not the sign-in wrapper', () => {
  expect(
    decideSetupClaudeMcpBin({
      resolvedBin: '/opt/claude/bin/claude',
      resolvedDirectory: '/opt/claude/bin',
      wrapperDirectory: '/state/claude-signin/bin',
      pathDirectories: [
        { realDirectory: '/state/claude-signin/bin', executable: true },
        { realDirectory: '/other/claude/bin', executable: true },
      ],
    }),
  ).toBe('/opt/claude/bin/claude')
})

test('bypasses the sign-in wrapper with the first executable Claude in a different real directory', () => {
  expect(
    decideSetupClaudeMcpBin({
      resolvedBin: '/state/claude-signin/bin/claude',
      resolvedDirectory: '/state/claude-signin/bin',
      wrapperDirectory: '/state/claude-signin/bin',
      pathDirectories: [
        { realDirectory: '/state/claude-signin/bin', executable: true },
        { realDirectory: '/not-executable/bin', executable: false },
        { realDirectory: '/real/claude/bin', executable: true },
        { realDirectory: '/later/claude/bin', executable: true },
      ],
    }),
  ).toBe('/real/claude/bin/claude')
})

test('keeps the wrapper when PATH has no other executable Claude', () => {
  expect(
    decideSetupClaudeMcpBin({
      resolvedBin: '/state/claude-signin/bin/claude',
      resolvedDirectory: '/state/claude-signin/bin',
      wrapperDirectory: '/state/claude-signin/bin',
      pathDirectories: [
        { realDirectory: '/state/claude-signin/bin', executable: true },
        { realDirectory: '/missing/bin', executable: false },
      ],
    }),
  ).toBe('/state/claude-signin/bin/claude')
})

test('plans Claude MCP mutations with the separately resolved setup binary', () => {
  const facts = machineWithMcp('claude', {
    support: 'automatic',
    registrations: { [MCP_SERVER_NAME]: { status: 'absent' } },
  })
  facts.harnesses.claude.mcpPath = '/real/claude'
  const plan = proposeSetup(resolveWorktreeLifecycle, facts, [], [], [], [], [orchServer])
  const action = planSetupActions(plan, recommendedAnswers(plan)).find(
    ({ kind }) => kind === 'register-mcp',
  )

  expect(action).toMatchObject({ kind: 'register-mcp', bin: '/real/claude' })
  expect(plan.facts.machine.harnesses.claude.path).toBe('/bin/claude')
})
