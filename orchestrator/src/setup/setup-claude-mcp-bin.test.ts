import { expect, test } from 'bun:test'
import { decideSetupClaudeMcpBin } from './setup-claude-mcp-bin.ts'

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
