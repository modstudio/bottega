import { expect, test } from 'bun:test'
import {
  declaredSettingsKeys,
  type HostedAcceptedKeys,
  hostedSettingsKeyViolations,
  realTreeViolations,
} from './check-hosted-settings-keys.ts'

const accepted: HostedAcceptedKeys = {
  top: ['trunk', 'mcp'],
  mcp: ['probe_tool', 'servers'],
}

const fixture = (extraTop: string, extraMcp: string) => `
export type ProjectSettings = {
  trunk?: string
  ${extraTop}
  mcp?: {
    probe_tool?: string
    servers?: string[]
    ${extraMcp}
  }
}
`

test('a declared key the hosted reader accepts passes', () => {
  const declared = declaredSettingsKeys('fixture.ts', fixture('', ''))
  expect(declared).toEqual({ top: ['trunk', 'mcp'], mcp: ['probe_tool', 'servers'] })
  expect(hostedSettingsKeyViolations(declared!, accepted)).toEqual([])
})

test('an unmapped top-level key fails naming the key and the file to edit', () => {
  const declared = declaredSettingsKeys('fixture.ts', fixture('extra?: string', ''))
  const violations = hostedSettingsKeyViolations(declared!, accepted)
  expect(violations).toHaveLength(1)
  expect(violations[0]).toContain("declares 'extra'")
  expect(violations[0]).toContain('orchestrator/src/record/record-project-columns.ts')
})

test('an unmapped mcp key fails naming the key and the file to edit', () => {
  const declared = declaredSettingsKeys('fixture.ts', fixture('', 'extra_tools?: string'))
  const violations = hostedSettingsKeyViolations(declared!, accepted)
  expect(violations).toHaveLength(1)
  expect(violations[0]).toContain("declares 'extra_tools'")
  expect(violations[0]).toContain('HOSTED_MCP_SETTING_KEYS')
})

test('the real tree passes', () => {
  expect(realTreeViolations()?.violations).toEqual([])
})

test('a file without a ProjectSettings object type yields no declaration', () => {
  expect(declaredSettingsKeys('fixture.ts', 'export type Other = { a?: string }')).toBeNull()
})
