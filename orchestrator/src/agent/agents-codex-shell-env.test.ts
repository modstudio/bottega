import { describe, expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { workerDenyReadPaths } from '../sandbox/worker-deny-read-paths.ts'
import { BUILTIN_AGENTS } from './agents.ts'

const shellSets = (argv: string[]) =>
  argv.flatMap((arg, index) =>
    argv[index - 1] === '-c' && arg.startsWith('shell_environment_policy.set.') ? [arg] : [],
  )

const launch = { prompt: 'p', out: '/tmp/out', denyReadPaths: ['/fixture/private'] }

describe('codex worker shell environment', () => {
  test('first turns and resumes disable native project docs', () => {
    const first = BUILTIN_AGENTS.codex!.argv(launch)
    const resumed = BUILTIN_AGENTS.codex!.resumeArgv!({
      ...launch,
      prompt: 'ruling',
      session: 'thread',
    })
    expect(first).toContain('project_doc_max_bytes=0')
    expect(resumed).toContain('project_doc_max_bytes=0')
    expect(resumed.indexOf('project_doc_max_bytes=0')).toBeLessThan(resumed.indexOf('resume'))
  })

  test('first turns and resumes carry all filesystem and network permissions', () => {
    const privatePath = '/fixture/café "token"'
    const mandatoryPaths = workerDenyReadPaths(null, { HOME: '/fixture/operator' })
    const options = {
      ...launch,
      sandbox: 'workspace-write' as const,
      networkEnabled: true,
      write: true,
      denyReadPaths: [...mandatoryPaths, privatePath],
      writableRoots: ['/fixture/scratch', privatePath],
    }
    const codex = BUILTIN_AGENTS.codex!
    for (const argv of [
      codex.argv(options),
      codex.resumeArgv!({ ...options, session: 'thread' }),
    ]) {
      const profile = `permissions.${PLATFORM_SLUG}`
      expect(argv).toContain(`default_permissions="${PLATFORM_SLUG}"`)
      expect(argv).toContain(`${profile}.extends=":workspace"`)
      expect(argv).toContain(`${profile}.network={enabled=true}`)
      const filesystem = argv.find((arg) => arg.startsWith(`${profile}.filesystem=`))
      for (const path of mandatoryPaths) {
        expect(filesystem).toContain(`${JSON.stringify(path)}="deny"`)
      }
      expect(filesystem).toContain('"/fixture/scratch"="write"')
      expect(filesystem).toContain('"/fixture/café \\"token\\""="deny"')
      expect(filesystem).not.toContain('"/fixture/café \\"token\\""="write"')
      expect(argv.some((arg) => arg.startsWith('sandbox_workspace_write.'))).toBe(false)
      expect(argv).toContain('--approve-for-me')
      expect(argv).not.toContain('-s')
    }
  })

  test('first turns and resumes require denyReadPaths for a Codex permission profile', () => {
    const codex = BUILTIN_AGENTS.codex!
    const { prompt, out } = launch
    expect(() => codex.argv({ prompt, out })).toThrow('requires denyReadPaths')
    expect(() => codex.resumeArgv!({ prompt, out, session: 'thread' })).toThrow(
      'requires denyReadPaths',
    )
  })

  test('read-only and full-access launches use their respective sandbox settings', () => {
    const codex = BUILTIN_AGENTS.codex!
    const readOnly = codex.argv({ ...launch, sandbox: 'read-only', writableRoots: ['/granted'] })
    expect(readOnly.join(' ')).not.toContain('/granted')
    expect(readOnly).toContain(`permissions.${PLATFORM_SLUG}.extends=":read-only"`)
    expect(readOnly).not.toContain('-s')
    const fullAccess = codex.argv({ prompt: launch.prompt, out: launch.out, sandbox: 'exec' })
    expect(fullAccess).toContain('-s')
    expect(fullAccess).toContain('danger-full-access')
    expect(fullAccess.some((arg) => arg.startsWith('default_permissions='))).toBe(false)
  })

  test('no-repository jobs limit workspace-write to the isolate and scratch', () => {
    const repositoryReader = BUILTIN_AGENTS.codex!.argv({
      ...launch,
      sandbox: 'workspace-write',
      write: true,
    })
    const noRepositoryJob = BUILTIN_AGENTS.codex!.argv({
      ...launch,
      sandbox: 'workspace-write',
      writableRoots: ['/runs/42/scratch'],
      recipeEnvironment: {
        TMPDIR: '/runs/42/scratch/tmp',
        TMP: '/runs/42/scratch/tmp',
        TEMP: '/runs/42/scratch/tmp',
      },
    })
    expect(repositoryReader).toContain('--approve-for-me')
    expect(repositoryReader).not.toContain('-s')
    expect(noRepositoryJob).not.toContain('--approve-for-me')
    expect(noRepositoryJob).not.toContain('-s')
    const filesystem = (argv: string[]) =>
      argv.find((arg) => arg.startsWith(`permissions.${PLATFORM_SLUG}.filesystem=`))
    expect(filesystem(noRepositoryJob)).toContain('"/runs/42/scratch"="write"')
    expect(filesystem(noRepositoryJob)).toContain('":slash_tmp"="read"')
    expect(filesystem(noRepositoryJob)).toContain('":tmpdir"="read"')
    expect(shellSets(noRepositoryJob)).toEqual([
      'shell_environment_policy.set.TMPDIR="/runs/42/scratch/tmp"',
      'shell_environment_policy.set.TMP="/runs/42/scratch/tmp"',
      'shell_environment_policy.set.TEMP="/runs/42/scratch/tmp"',
    ])
    expect(noRepositoryJob).toContain(`permissions.${PLATFORM_SLUG}.network={enabled=false}`)
    expect(filesystem(repositoryReader)).not.toContain('":slash_tmp"="read"')
    expect(shellSets(repositoryReader)).not.toContainEqual(
      expect.stringMatching(/^shell_environment_policy\.set\.(?:TMPDIR|TMP|TEMP)=/),
    )
  })

  test('MCP writers continue to use approval without an explicit sandbox', () => {
    const argv = BUILTIN_AGENTS.codex!.argv({
      ...launch,
      mcp: true,
      sandbox: 'workspace-write',
      write: true,
    })
    expect(argv).toContain('--approve-for-me')
    expect(argv).not.toContain('-s')
  })

  test('recipe allocation values are set in the tool shell, not only the process environment', () => {
    const argv = BUILTIN_AGENTS.codex!.argv({
      ...launch,
      recipeEnvironment: { BOTTEGA_INDEX: '1', BOTTEGA_PORTS_HUB: '21003' },
    })
    expect(shellSets(argv)).toEqual([
      'shell_environment_policy.set.BOTTEGA_INDEX="1"',
      'shell_environment_policy.set.BOTTEGA_PORTS_HUB="21003"',
    ])
  })

  test('the registered main checkout is pinned in the tool shell', () => {
    const argv = BUILTIN_AGENTS.codex!.argv({
      ...launch,
      recipeEnvironment: { BOTTEGA_MAIN_CHECKOUT: '/projects/app' },
    })
    expect(shellSets(argv)).toEqual([
      'shell_environment_policy.set.BOTTEGA_MAIN_CHECKOUT="/projects/app"',
    ])
  })

  test('a run with no recipe allocations sets nothing', () => {
    const argv = BUILTIN_AGENTS.codex!.argv(launch)
    expect(shellSets(argv)).toEqual([])
  })

  test('a read-only repository run does not override Git object storage', () => {
    const argv = BUILTIN_AGENTS.codex!.argv({
      ...launch,
      sandbox: 'workspace-write',
      write: true,
      writableRoots: ['/repo/.git/objects'],
      ...{
        gitObjectEnvironment: {
          GIT_OBJECT_DIRECTORY: '/repo/.git/worktrees/reader/objects',
          GIT_ALTERNATE_OBJECT_DIRECTORIES: '/repo/.git/objects',
        },
      },
    })
    expect(shellSets(argv)).not.toContainEqual(expect.stringContaining('GIT_OBJECT_DIRECTORY'))
    expect(shellSets(argv)).not.toContainEqual(
      expect.stringContaining('GIT_ALTERNATE_OBJECT_DIRECTORIES'),
    )
  })
})
