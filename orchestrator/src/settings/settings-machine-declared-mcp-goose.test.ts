import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parse } from 'yaml'
import { PLATFORM_NAME, PLATFORM_SLUG } from '../../../shared/brand.ts'
import { renderGooseDeclaredMcp } from './settings-machine-declared-mcp-goose.ts'

test('merges managed Goose extensions, preserves user entries, and is idempotent', () => {
  const home = mkdtempSync(join(tmpdir(), 'declared-mcp-goose-'))
  const path = join(home, '.config', 'goose', 'config.yaml')
  mkdirSync(join(home, '.config', 'goose'), { recursive: true })
  writeFileSync(
    path,
    'extensions:\n  user:\n    type: builtin\n  stale:\n    cmd: old\nother: kept\n',
  )
  try {
    const input = {
      store: { path, names: ['current'] },
      declared: [
        {
          owner: {
            recordId: 'fixture-id',
            spaceId: 'fixture-space',
            name: 'fixture',
            policy: {},
            declarations: [],
          },
          server: {
            name: 'current',
            kind: 'stdio' as const,
            command: 'ignored',
            args: [],
            headers: {},
            sessions: 'project' as const,
          },
        },
      ],
      managedNames: ['stale', 'current'],
      check: false,
    }
    expect(renderGooseDeclaredMcp(input).changed).toBe(true)
    const first = readFileSync(path, 'utf8')
    const config = parse(first)
    expect(config.extensions.user).toEqual({ type: 'builtin' })
    expect(config.extensions.stale).toBeUndefined()
    expect(config.extensions.current.args).toEqual([
      'mcp',
      'connect',
      'current',
      '--policy',
      'reader',
      '--project',
      'fixture',
    ])
    expect(renderGooseDeclaredMcp(input).changed).toBe(false)
    expect(readFileSync(path, 'utf8')).toBe(first)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('compares parsed managed entries while preserving Goose YAML formatting', () => {
  const home = mkdtempSync(join(tmpdir(), 'declared-mcp-goose-format-'))
  const path = join(home, '.config', 'goose', 'config.yaml')
  mkdirSync(join(home, '.config', 'goose'), { recursive: true })
  const gooseFormatted = `extensions:
  current:
    type: stdio
    name: current
    cmd: ${PLATFORM_SLUG}
    args:
    - mcp
    - connect
    - current
    - --policy
    - reader
    - --project
    - fixture
    enabled: true
    timeout: 300
    description: Managed by ${PLATFORM_NAME}
`
  writeFileSync(path, gooseFormatted)
  const input = {
    store: { path, names: ['current'] },
    declared: [
      {
        owner: {
          recordId: 'fixture-id',
          spaceId: 'fixture-space',
          name: 'fixture',
          policy: {},
          declarations: [],
        },
        server: {
          name: 'current',
          kind: 'stdio' as const,
          command: 'ignored',
          args: [],
          headers: {},
          sessions: 'project' as const,
        },
      },
    ],
    managedNames: ['current'],
    check: false,
  }
  try {
    expect(renderGooseDeclaredMcp(input).changed).toBe(false)
    expect(readFileSync(path, 'utf8')).toBe(gooseFormatted)

    writeFileSync(path, gooseFormatted.replace('timeout: 300', 'timeout: 301'))
    expect(renderGooseDeclaredMcp(input).changed).toBe(true)
    expect(parse(readFileSync(path, 'utf8')).extensions.current.timeout).toBe(300)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('refuses unparseable Goose YAML with its path and preserves it', () => {
  const home = mkdtempSync(join(tmpdir(), 'declared-mcp-goose-invalid-'))
  const path = join(home, '.config', 'goose', 'config.yaml')
  mkdirSync(join(home, '.config', 'goose'), { recursive: true })
  writeFileSync(path, 'extensions: [')
  try {
    const result = renderGooseDeclaredMcp({
      store: { path, names: [] },
      declared: [],
      managedNames: [],
      check: false,
    })
    expect(result).toMatchObject({ refused: true, detail: expect.stringContaining(path) })
    expect(readFileSync(path, 'utf8')).toBe('extensions: [')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
