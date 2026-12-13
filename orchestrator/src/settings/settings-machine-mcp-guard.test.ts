import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Project } from '../project/projects.ts'
import { registeredMcpGuardLines } from './settings-machine-mcp-guard.ts'

test('doctor lines present harness findings as warnings without values', () => {
  const root = mkdtempSync(join(tmpdir(), 'mcp-guard-doctor-'))
  const projectPath = join(root, 'project')
  mkdirSync(projectPath)
  writeFileSync(
    join(projectPath, '.mcp.json'),
    JSON.stringify({
      mcpServers: {
        managed: { headers: { Authorization: ['Bearer', 'fixture-value'].join(' ') } },
      },
    }),
  )
  const project = {
    recordId: '01990000-0000-7000-8000-000000000001',
    name: 'project',
    path: projectPath,
    stack: null,
    canon: false,
    retiredAt: null,
    settings: {
      mcp: {
        servers: [
          {
            name: 'managed',
            kind: 'http',
            url: 'project/mcp/url',
            headers: {},
            sessions: 'project',
          },
        ],
      },
    },
  } satisfies Project
  try {
    const lines = registeredMcpGuardLines({ HOME: root, CODEX_HOME: join(root, '.codex') }, [
      project,
    ])
    expect(lines.every((line) => line.startsWith('WARNING mcp.'))).toBe(true)
    expect(lines.some((line) => line.includes('mcp.harness-credential-literal'))).toBe(true)
    expect(lines.some((line) => line.includes('mcp.managed-name-shadowed'))).toBe(true)
    expect(lines.join('\n')).not.toContain('fixture-value')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
