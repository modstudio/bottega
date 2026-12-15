import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import { missingTaskLine, missingTaskMessage } from '../../../shared/task-missing.ts'
import { resolveDeclaredMcpConfig } from '../mcp/mcp-declared-config.ts'
import { type Project, upsertProject } from '../project/projects.ts'
import {
  classifyHubTaskLookup,
  lookupProjectTaskKey,
  readTaskText,
  trackerLookupFailureCondition,
} from './task-key-lookup.ts'

const remoteProject = (path: string, declared = true): Project =>
  ({
    recordId: 'project-id',
    name: 'remote-project',
    path,
    stack: null,
    canon: false,
    retiredAt: null,
    settings: {
      mcpServer: 'remote-server',
      tracker: { protocol: 'array-mcp', envPrefix: 'REMOTE', openStatuses: [] },
      ...(declared
        ? {
            mcp: {
              servers: [
                {
                  name: 'remote-server',
                  kind: 'http',
                  url: 'fixture/url',
                  headers: {},
                  sessions: 'project',
                },
              ],
            },
          }
        : {}),
    },
  }) as Project

describe('built-in task-key lookup output', () => {
  test('classifies hub exact not-found output as established absence', () => {
    expect(classifyHubTaskLookup('DEV-99999', 1, '', missingTaskMessage('DEV-99999'))).toEqual({
      state: 'not-found',
    })
  })

  test("does not classify another task's missing line as this task's absence", () => {
    expect(classifyHubTaskLookup('DEV-12', 1, '', missingTaskMessage('DEV-1'))).toEqual({
      state: 'unreachable',
      condition: missingTaskLine('DEV-1'),
    })
  })

  test('does not infer absence from other failed output', () => {
    expect(classifyHubTaskLookup('DEV-99999', 1, '', 'tracker database is unavailable\n')).toEqual({
      state: 'unreachable',
      condition: 'tracker database is unavailable',
    })
  })

  test('redacts an MCP environment credential from a thrown lookup error', () => {
    const credential = 'sentinel-environment-credential'
    const condition = trackerLookupFailureCondition(new Error(`remote rejected ${credential}`), {
      name: 'fixture',
      env: { TRACKER_TOKEN: credential },
    })

    expect(condition).toBe('tracker lookup failed: remote rejected [redacted]')
    expect(condition).not.toContain(credential)
  })
})

test('reads external task text and resolves its project-scoped mirror record', async () => {
  let taskLookups = 0
  const project = {
    recordId: 'project-id',
    name: 'remote-project',
    path: '/remote-project',
    stack: null,
    canon: false,
    retiredAt: null,
    settings: { tracker: { protocol: 'array-mcp', envPrefix: 'REMOTE', openStatuses: [] } },
  } as Project
  const result = await readTaskText(project, 'SHARED-7', {
    withRecordId: true,
    toolCaller: {
      callTool: async () => [
        {
          id: 'external-id',
          key: 'SHARED-7',
          title: 'Remote title',
          description: 'Remote body',
        },
      ],
    },
    hubTaskLookup: async (projectName) => {
      taskLookups++
      return { key: 'SHARED-7', record_id: 'mirror-id', project: projectName }
    },
  })
  expect(result).toEqual({
    available: true,
    recordId: 'mirror-id',
    key: 'SHARED-7',
    title: 'Remote title',
    body: 'Remote body',
    comments: [],
  })
  expect(taskLookups).toBe(1)
})

test('carries external task text when the requested mirror read fails', async () => {
  const project = {
    recordId: 'project-id',
    name: 'remote-project',
    path: '/remote-project',
    stack: null,
    canon: false,
    retiredAt: null,
    settings: { tracker: { protocol: 'array-mcp', envPrefix: 'REMOTE', openStatuses: [] } },
  } as Project
  const result = await readTaskText(project, 'SHARED-8', {
    withRecordId: true,
    toolCaller: {
      callTool: async () => [
        { id: 'external-id', key: 'SHARED-8', title: 'Remote title', description: 'Body' },
      ],
    },
    hubTaskLookup: async () => {
      throw new Error('hub unavailable')
    },
  })

  expect(result).toEqual({
    available: true,
    recordId: null,
    key: 'SHARED-8',
    title: 'Remote title',
    body: 'Body',
    comments: [],
    mirrorUnread: `could not read task data for project remote-project: hub unavailable; retry: ${PLATFORM_SLUG} task list --project remote-project --json`,
  })
})

test('does not read the mirror when no record id is requested', async () => {
  const project = {
    recordId: 'project-id',
    name: 'remote-project',
    path: '/remote-project',
    stack: null,
    canon: false,
    retiredAt: null,
    settings: { tracker: { protocol: 'array-mcp', envPrefix: 'REMOTE', openStatuses: [] } },
  } as Project
  let mirrorReads = 0
  const result = await readTaskText(project, 'SHARED-9', {
    toolCaller: {
      callTool: async () => [
        { id: 'external-id', key: 'SHARED-9', title: 'Remote title', description: 'Body' },
      ],
    },
    hubTaskLookup: async () => {
      mirrorReads += 1
      return null
    },
  })

  expect(result.available && result.recordId).toBeNull()
  expect(mirrorReads).toBe(0)
})

test('reads task text through a declared HTTP server with resolved headers', async () => {
  let calledUrl: string | undefined
  let calledWithResolvedHeader = false
  const result = await readTaskText(remoteProject('/fixture-project'), 'REMOTE-10', {
    resolveDeclaredConfig: async () => ({
      kind: 'declared',
      config: {
        name: 'remote-server',
        url: 'https://fixture.invalid/mcp',
        headers: { 'X-Fixture': 'fixture-value' },
      },
    }),
    callMcpTool: async (launch) => {
      calledUrl = launch.url
      calledWithResolvedHeader = launch.headers?.['X-Fixture'] === 'fixture-value'
      return [
        {
          id: 'external-id',
          key: 'REMOTE-10',
          title: 'Remote title',
          description: 'Remote body',
        },
      ]
    },
  })

  expect(result.available).toBe(true)
  expect(calledUrl).toBe('https://fixture.invalid/mcp')
  expect(calledWithResolvedHeader).toBe(true)
})

test("resolves another project's all-sessions tracker declaration without reading .mcp.json", async () => {
  const root = mkdtempSync(join(tmpdir(), 'orch-shared-tracker-'))
  try {
    writeFileSync(join(root, '.mcp.json'), '{invalid json')
    const project = remoteProject(root)
    project.name = 'shared-tracker-client-fixture'
    project.settings.mcpServer = 'shared-tracker'
    const owner = {
      ...remoteProject('/fixture-owner'),
      name: 'shared-tracker-owner-fixture',
      settings: {
        mcp: {
          servers: [
            {
              name: 'shared-tracker',
              kind: 'http',
              url: 'fixture/shared-url',
              headers: {},
              sessions: 'all',
            },
          ],
        },
      },
    } as Project
    upsertProject({
      recordId: newRecordId(),
      name: project.name,
      path: project.path,
      settings: project.settings,
    })
    upsertProject({
      recordId: newRecordId(),
      name: owner.name,
      path: owner.path,
      settings: owner.settings,
    })
    let calledUrl: string | undefined

    const result = await readTaskText(project, 'REMOTE-14', {
      resolveDeclaredConfig: (candidate, server) =>
        resolveDeclaredMcpConfig(candidate, server, async () => ({
          kind: 'resolved',
          project: owner.name,
          launch: {
            kind: 'http',
            url: 'https://shared.invalid/mcp',
            headers: {},
            secretPaths: [],
          },
        })),
      callMcpTool: async (launch) => {
        calledUrl = launch.url
        return [{ id: 'external-id', key: 'REMOTE-14', title: 'Remote title', description: '' }]
      },
    })

    expect(result.available).toBe(true)
    expect(calledUrl).toBe('https://shared.invalid/mcp')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('looks up a task through a declared stdio server with resolved environment', async () => {
  let calledCommand: string | undefined
  let calledWithResolvedEnvironment = false
  const result = await lookupProjectTaskKey(remoteProject('/fixture-project'), 'REMOTE-11', {
    resolveDeclaredConfig: async () => ({
      kind: 'declared',
      config: {
        name: 'remote-server',
        command: 'fixture-command',
        args: ['serve'],
        env: { FIXTURE_KEY: 'fixture-value' },
      },
    }),
    callTool: async (launch) => {
      calledCommand = launch.command
      calledWithResolvedEnvironment = launch.env?.FIXTURE_KEY === 'fixture-value'
      return [{ id: 'external-id', key: 'REMOTE-11', title: 'Remote title' }]
    },
  })

  expect(result).toEqual({ state: 'found' })
  expect(calledCommand).toBe('fixture-command')
  expect(calledWithResolvedEnvironment).toBe(true)
})

test('reports a declared server refusal for text reads and key lookups', async () => {
  const refusal = async () =>
    ({ kind: 'refused', message: 'config fixture/url is missing' }) as const
  const text = await readTaskText(remoteProject('/fixture-project'), 'REMOTE-12', {
    resolveDeclaredConfig: refusal,
  })
  const lookup = await lookupProjectTaskKey(remoteProject('/fixture-project'), 'REMOTE-12', {
    resolveDeclaredConfig: refusal,
  })

  expect(text).toEqual({ available: false, reason: 'config fixture/url is missing' })
  expect(lookup).toEqual({ state: 'unreachable', condition: 'config fixture/url is missing' })
})

test('uses .mcp.json for an undeclared tracker server', async () => {
  const root = mkdtempSync(join(tmpdir(), 'orch-task-lookup-'))
  try {
    writeFileSync(
      join(root, '.mcp.json'),
      JSON.stringify({
        mcpServers: { 'remote-server': { url: 'https://fallback.invalid/mcp' } },
      }),
    )
    let calledUrl: string | undefined
    const result = await readTaskText(remoteProject(root, false), 'REMOTE-13', {
      resolveDeclaredConfig: async () => ({ kind: 'undeclared' }),
      callMcpTool: async (launch) => {
        calledUrl = launch.url
        return [{ id: 'external-id', key: 'REMOTE-13', title: 'Remote title', description: '' }]
      },
    })

    expect(result.available).toBe(true)
    expect(calledUrl).toBe('https://fallback.invalid/mcp')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
