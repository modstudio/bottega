import { describe, expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { RecordProject } from '../../../shared/record-project-contract.ts'
import { projectCommand } from './project-commands.ts'
import {
  formatHostedProjectLines,
  hostedProjectListOutput,
  listHostedProjects,
} from './project-hosted-list.ts'

const memberships = [
  { space_id: 'sp-b', slug: 'beta', permission: 'write' },
  { space_id: 'sp-a', slug: 'alpha', permission: 'write' },
]

const project = (spaceId: string, name: string): RecordProject => ({
  id: `id-${name}`,
  spaceId,
  spaceName: spaceId,
  name,
  keyPrefixes: ['DEV'],
  stack: null,
  managedContext: false,
  landingBranch: null,
  color: null,
  colorDark: null,
  retiredAt: null,
})

const hosted: Record<string, RecordProject[]> = {
  'sp-a': [project('sp-a', 'zeta'), project('sp-a', 'apex')],
  'sp-b': [project('sp-b', 'bolt')],
}

const client = (failing?: string) => ({
  whoami: async () => ({ memberships }) as never,
  listProjects: async ({ destinationSpaceId }: { destinationSpaceId: string }) => {
    if (destinationSpaceId === failing) throw new Error('503 from the record')
    return hosted[destinationSpaceId] ?? []
  },
})

describe('project list --hosted', () => {
  test('one space lists only its projects with the space on each row', async () => {
    const lines = await hostedProjectListOutput({ space: 'alpha', json: false }, client())
    expect(lines).toHaveLength(2)
    expect(lines.every((line) => line.startsWith('alpha'))).toBe(true)
    expect(lines[0]).toContain('apex')
    expect(lines[1]).toContain('zeta')
  })

  test('every membership lists sorted by space then name', async () => {
    const rows = await listHostedProjects({}, client())
    expect(rows.map((row) => `${row.space}/${row.project.name}`)).toEqual([
      'alpha/apex',
      'alpha/zeta',
      'beta/bolt',
    ])
  })

  test('json rows carry the space', async () => {
    const [line] = await hostedProjectListOutput({ space: 'beta', json: true }, client())
    expect(JSON.parse(line!)).toEqual([expect.objectContaining({ space: 'beta', name: 'bolt' })])
  })

  test('an unreadable space refuses naming it and never prints empty', async () => {
    const attempt = hostedProjectListOutput({ json: false }, client('sp-b'))
    await expect(attempt).rejects.toThrow(/space beta could not be read/)
    await expect(attempt).rejects.toThrow(`${PLATFORM_SLUG} record sign-in`)
  })

  test('a space the account is not in refuses with its spaces', async () => {
    await expect(
      hostedProjectListOutput({ space: 'gamma', json: false }, client()),
    ).rejects.toThrow(/not a member of space gamma.*alpha, beta/)
  })

  test('retired projects are listed only with --retired, tagged retired', async () => {
    const withRetired = {
      ...client(),
      listProjects: async () => [
        project('sp-b', 'live'),
        { ...project('sp-b', 'gone'), retiredAt: '2026-01-01T00:00:00Z' },
      ],
    }
    const hidden = await hostedProjectListOutput({ space: 'beta', json: false }, withRetired)
    expect(hidden.join('\n')).not.toContain('gone')
    const shown = await hostedProjectListOutput(
      { space: 'beta', json: false, retired: true },
      withRetired,
    )
    expect(shown.find((line) => line.includes('gone'))).toContain('retired')
  })

  test('--space without --hosted refuses and names the hosted form', async () => {
    const attempt = projectCommand(
      'list',
      ['project', 'list'],
      { has: (name: string) => name === 'space', flag: () => 'alpha' },
      { log: () => {}, cwd: () => '/' },
      { requireSpaceMembership: async () => {} },
    )
    await expect(attempt).rejects.toThrow(`project list --hosted --space alpha`)
  })

  test('local project list without --hosted never reads the record', async () => {
    const lines: string[] = []
    let touched = false
    await projectCommand(
      'list',
      ['project', 'list'],
      { has: () => false, flag: () => undefined },
      { log: (...values) => lines.push(values.join(' ')), cwd: () => '/' },
      {
        requireSpaceMembership: async () => {
          touched = true
        },
      },
    )
    expect(touched).toBe(false)
    expect(lines.join('\n')).not.toContain('hosted')
  })

  test('an empty listing says so instead of printing nothing', () => {
    expect(formatHostedProjectLines([])).toEqual(['no hosted projects in the listed spaces.'])
  })
})
