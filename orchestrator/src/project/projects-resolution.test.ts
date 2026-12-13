import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import { addRun } from '../../test/fixtures/store.ts'
import { codeSearchCommand } from '../code/code-commands.ts'
import { db, writableDb } from '../database/db.ts'
import { removeProjectCommand } from './project-commands.ts'
import { PROJECT_REFERENCE_REPORT } from './project-reference-counts.ts'
import {
  type Project,
  type ProjectReferenceCounts,
  projectAmong,
  projectAt,
  projectByName,
  projectRemovalRefusal,
  projectRepositoryRefusal,
  projects,
  recordedReviewBranch,
  removeProject,
  retiredProjectAt,
  retiredProjectByName,
  retiredProjectRefusal,
  retireProject,
  reviewBranchForCommit,
  stackAt,
  suppliedUnknownKeyProblems,
  unretireProject,
  upsertProject,
  validateProjectSettings,
  validateRegisterWrite,
} from './projects.ts'

const resolutionCandidate = (name: string, path: string): Project => ({ name, path }) as Project

test('project probes only containing candidates from longest path to shortest', () => {
  const outer = resolutionCandidate('outer', '/work/project')
  const inner = resolutionCandidate('inner', '/work/project/packages/inner')
  const outside = resolutionCandidate('outside', '/work/elsewhere')
  const calls: string[] = []
  const repository = (project: Pick<Project, 'path'>) => {
    calls.push(project.path)
    return project.path !== inner.path
  }

  expect(projectAmong('/work/project/src', [outside, outer], repository)).toBe(outer)
  expect(calls).toEqual([outer.path])

  calls.length = 0
  expect(
    projectAmong('/work/project/packages/inner/src', [outside, outer, inner], repository),
  ).toBe(outer)
  expect(calls).toEqual([inner.path, outer.path])

  calls.length = 0
  expect(projectAmong('/unregistered', [outside, outer, inner], repository)).toBeNull()
  expect(calls).toEqual([])
})

test('project resolution keeps candidate order when containing paths have equal lengths', () => {
  const first = resolutionCandidate('first', '/work/project')
  const second = resolutionCandidate('second', '/work/project')
  const calls: string[] = []

  expect(
    projectAmong('/work/project/src', [first, second], (project) => {
      calls.push(project.path)
      return true
    }),
  ).toBe(first)
  expect(calls).toEqual([first.path])
})

test('a review sha takes the most recent same-task run branch', () => {
  expect(
    reviewBranchForCommit('reviewed-tip', 'dev-1852', [
      { branch: 'newest', headCommit: 'reviewed-tip', launchKey: 'DEV-1852' },
      { branch: 'other-task', headCommit: 'reviewed-tip', launchKey: 'DEV-OTHER' },
      { branch: 'older', headCommit: 'reviewed-tip', launchKey: 'DEV-1852' },
    ]),
  ).toBe('newest')
  expect(
    reviewBranchForCommit('reviewed-tip', 'DEV-1852', [
      { branch: 'other-task', headCommit: 'reviewed-tip', launchKey: 'DEV-OTHER' },
    ]),
  ).toBeNull()
})

test('the review branch adapter selects the newest same-task run at a tip', () => {
  const database = db()
  const projectId = newRecordId()
  database
    .query(
      "INSERT INTO project (record_id,name,path,settings) VALUES (?,'review-tip-fixture','/fixture','{}')",
    )
    .run(projectId)
  const addTipRun = (branch: string, launchKey: string, headCommit = 'reviewed-tip') => {
    const run = addRun({
      agent: 'codex',
      job: 'review-lens',
      repo: 'review-tip-fixture',
      projectRecordId: projectId,
      headCommit,
    })
    database
      .query('UPDATE run SET branch=?,launch_key=? WHERE record_id=?')
      .run(branch, launchKey, run)
  }
  addTipRun('older', 'DEV-1852')
  addTipRun('newer', ' dev-1852 ')
  addTipRun('other-task', 'DEV-OTHER')

  expect(recordedReviewBranch(projectId, 'reviewed-tip', 'DEV-1852', database)).toBe('newer')
  expect(recordedReviewBranch(projectId, 'absent-tip', 'DEV-1852', database)).toBeNull()
})

const none = Object.fromEntries(
  PROJECT_REFERENCE_REPORT.map(([key]) => [key, 0]),
) as ProjectReferenceCounts

let projectDirectory: string | null = null

function repository(name = 'repository'): string {
  if (!projectDirectory) projectDirectory = mkdtempSync(join(tmpdir(), 'orch-project-resolution-'))
  const path = join(projectDirectory, name)
  mkdirSync(path, { recursive: true })
  const initialized = Bun.spawnSync(['git', 'init', '-b', 'main'], {
    cwd: path,
    stdout: 'pipe',
    stderr: 'pipe',
  })
  if (initialized.exitCode !== 0) throw new Error(initialized.stderr.toString())
  return path
}

afterEach(() => {
  if (projectDirectory) rmSync(projectDirectory, { recursive: true, force: true })
  projectDirectory = null
})

describe('projects are data, not code', () => {
  test('project agent key mappings contain only trimmed non-empty secret names', () => {
    expect(
      validateProjectSettings(
        {
          agentKeys: { BOTTEGA_OPENROUTER: 'OPENROUTER_STARSHIP' },
        },
        'strict',
      ),
    ).toEqual([])
    for (const agentKeys of [
      null,
      [],
      { '': 'PROJECT_KEY' },
      { AGENT_KEY: ' ' },
      { ' AGENT': 'KEY' },
    ]) {
      expect(
        validateProjectSettings(
          { agentKeys } as unknown as Parameters<typeof validateProjectSettings>[0],
          'strict',
        ),
      ).toContain(
        'agentKeys must be an object mapping non-empty trimmed agent secret names to non-empty trimmed project secret names',
      )
    }
  })

  test('focused test runners have a fixed executable and argv prefix', () => {
    expect(
      validateProjectSettings(
        {
          focusedTests: { command: 'scripts/test-focused', args: ['--ci'] },
        },
        'strict',
      ),
    ).toEqual([])
    expect(
      validateProjectSettings(
        {
          focusedTests: { command: '', args: ['ok', 1] },
        } as unknown as Parameters<typeof validateProjectSettings>[0],
        'strict',
      ),
    ).toEqual([
      'focusedTests.command must be a non-empty string',
      'focusedTests.args must be an array of strings',
    ])
  })

  test('workerCheck is a non-empty command string when declared', () => {
    expect(validateProjectSettings({ workerCheck: 'bun run lint' }, 'strict')).toEqual([])
    expect(
      validateProjectSettings(
        { workerCheck: '   ' } as unknown as Parameters<typeof validateProjectSettings>[0],
        'strict',
      ),
    ).toContain('workerCheck must be a non-empty string')
  })

  test('gateTooling is a non-empty list of relative globs when declared', () => {
    expect(
      validateProjectSettings({ gateTooling: ['scripts/check.ts', 'scripts/checks/**'] }, 'strict'),
    ).toEqual([])
    expect(validateProjectSettings({ gateTooling: [] }, 'strict')).toContain(
      'gateTooling must not be empty; an empty list would mean nothing is gate tooling',
    )
    for (const pattern of ['/scripts/check.ts', 'scripts/../check.ts']) {
      expect(validateProjectSettings({ gateTooling: [pattern] }, 'strict').join('\n')).toContain(
        'must be a relative glob without .. segments',
      )
    }
    for (const pattern of ['./scripts/**', 'scripts/', 'scripts\\check.ts']) {
      expect(validateProjectSettings({ gateTooling: [pattern] }, 'strict').join('\n')).toContain(
        'would match no file',
      )
    }
  })

  test('reader MCP tool maps are strict, named, and duplicate-free', () => {
    expect(
      validateProjectSettings(
        {
          mcp: {
            reader_tools: { starship: ['get-task', 'search_tasks'], absent: [] },
            writer_tools: { starship: ['update-task'] },
          },
        },
        'strict',
      ),
    ).toEqual([])
    expect(
      validateProjectSettings(
        { mcp: { reader_tools: [] } } as unknown as Parameters<typeof validateProjectSettings>[0],
        'strict',
      ),
    ).toContain('mcp.reader_tools must be a map from server names to tool-name lists')
    expect(
      validateProjectSettings(
        { mcp: { writer_tools: [] } } as unknown as Parameters<typeof validateProjectSettings>[0],
        'strict',
      ).join('\n'),
    ).toContain('mcp.writer_tools must be a map from server names to tool-name lists')
    expect(
      validateProjectSettings({ mcp: { reader_tools: { server: [''] } } }, 'strict').join('\n'),
    ).toContain('plain non-empty tool names')
    expect(
      validateProjectSettings(
        { mcp: { reader_tools: { server: ['same', 'same'] } } },
        'strict',
      ).join('\n'),
    ).toContain('duplicate tool name "same"')
  })

  test('MCP server declarations validate their transport and config paths', () => {
    expect(
      validateProjectSettings(
        {
          mcp: {
            servers: [
              {
                name: 'fixture',
                kind: 'http',
                url: 'fixture/mcp/url',
                headers: {
                  Authorization: { path: 'fixture/mcp/token', scheme: 'Bearer' },
                },
                sessions: 'project',
              },
            ],
          },
        },
        'strict',
      ),
    ).toEqual([])
    expect(
      validateProjectSettings(
        {
          mcp: {
            servers: [
              {
                name: 'fixture',
                kind: 'http',
                url: 'not-a-path',
                headers: {},
                sessions: 'project',
              },
            ],
          },
        },
        'strict',
      ).join('\n'),
    ).toContain('mcp.servers.0.url must have two or three lower-case slug segments')
  })

  test('project set validation refuses an MCP server name declared by another project', () => {
    const server = {
      name: 'shared-server',
      kind: 'http' as const,
      url: 'fixture/mcp/url',
      headers: {},
      sessions: 'project' as const,
    }
    expect(
      validateRegisterWrite({
        merged: { mcp: { servers: [server] } },
        supplied: { mcp: { servers: [server] } },
        context: {
          currentProjectName: 'candidate',
          register: [{ name: 'owner', settings: { mcp: { servers: [server] } } }],
        },
      }).join('\n'),
    ).toContain(
      `mcp.servers.0.name "shared-server" is already declared by project owner; run \`${PLATFORM_SLUG} project set owner\``,
    )
  })

  test('code search opt-in is a boolean-only project setting', () => {
    expect(validateProjectSettings({ search: { code: true } }, 'strict')).toEqual([])
    expect(
      validateProjectSettings(
        { search: { code: 'yes' } } as unknown as Parameters<typeof validateProjectSettings>[0],
        'strict',
      ),
    ).toContain('search.code must be a boolean')
  })

  test('main stack consumers are explicit and validated', () => {
    const prefixRefusal =
      'mainStack.worktreeComposeProjectPrefix must be a lowercase Compose project prefix ending in "_" or "-", so it cannot also match this project\'s own main-stack Compose project, which the settings do not name'
    expect(
      validateProjectSettings({ mainStack: { consumers: ['gate', 'worktree-create'] } }, 'strict'),
    ).toEqual([])
    expect(
      validateProjectSettings(
        {
          mainStack: {
            consumers: ['mcp'],
            requiredServices: ['db', 'cache'],
            worktreeComposeProjectPrefix: 'starship_wt_',
          },
        },
        'strict',
      ),
    ).toEqual([])
    expect(
      validateProjectSettings(
        { mainStack: { consumers: ['unknown'] } } as unknown as Parameters<
          typeof validateProjectSettings
        >[0],
        'strict',
      ),
    ).toEqual(['mainStack.consumers entries must be gate, mcp, or worktree-create'])
    expect(
      validateProjectSettings(
        { mainStack: { consumers: [], worktreeComposeProjectPrefix: 'Starship worktree' } },
        'strict',
      ),
    ).toEqual([prefixRefusal])
    // A prefix without a separator also matches this project's own main-stack Compose
    // project, which would keep the shared stack forever.
    expect(
      validateProjectSettings(
        { mainStack: { consumers: [], worktreeComposeProjectPrefix: 'starship' } },
        'strict',
      ),
    ).toEqual([prefixRefusal])
    expect(
      validateProjectSettings(
        { mainStack: { consumers: [], worktreeComposeProjectPrefix: 'starship-' } },
        'strict',
      ),
    ).toEqual([])
  })

  test('checks accept the optional policy shapes', () => {
    expect(
      validateProjectSettings(
        {
          checks: {
            spelling: true,
            attribution: false,
            commentTaskKeys: true,
            commentHistory: { phrases: ['used to'] },
          },
        },
        'strict',
      ),
    ).toEqual([])
    expect(
      validateProjectSettings(
        { checks: { spelling: 'yes' } as unknown as { spelling: boolean } },
        'strict',
      ),
    ).toContain('checks.spelling must be a boolean')
    expect(
      validateProjectSettings(
        { checks: { unknown: true } as unknown as { spelling: boolean } },
        'strict',
      ),
    ).toContain('checks.unknown is not a recognized check')
    expect(
      validateProjectSettings(
        {
          checks: { commentTaskKeys: 'yes' },
        } as unknown as Parameters<typeof validateProjectSettings>[0],
        'strict',
      ),
    ).toContain('checks.commentTaskKeys must be a boolean')
    expect(
      validateProjectSettings(
        {
          checks: { commentHistory: { phrases: [''] } },
        },
        'strict',
      ),
    ).toContain('checks.commentHistory.phrases must be an array of non-empty strings')
    expect(
      validateProjectSettings(
        { checks: null } as unknown as Parameters<typeof validateProjectSettings>[0],
        'strict',
      ),
    ).toContain('checks must be an object')
  })

  test('readonly_docker is refused with its brokered replacement', () => {
    expect(
      validateProjectSettings(
        {
          worktree: { readonly_docker: true } as unknown as Parameters<
            typeof validateProjectSettings
          >[0]['worktree'],
        },
        'strict',
      ),
    ).toContain(
      'worktree.readonly_docker is retired; remove it and read the recorded gate through gate_result',
    )
  })

  test('managedContext must be boolean when present', () => {
    expect(
      validateProjectSettings(
        {
          managedContext: 'yes',
        } as unknown as Parameters<typeof validateProjectSettings>[0],
        'strict',
      ),
    ).toContain('managedContext must be a boolean')
  })

  test('validates only key prefixes being written against register rows', () => {
    const register = [{ name: 'existing', settings: { keyPrefixes: ['DEV'] } }]
    expect(
      validateProjectSettings({ keyPrefixes: ['TASK'] }, 'strict', undefined, {
        validateKeyPrefixes: true,
        currentProjectName: 'new',
        register,
      }),
    ).toContain('key prefix TASK is reserved')
    expect(
      validateProjectSettings({ keyPrefixes: ['TASK'] }, 'strict', undefined, {
        validateKeyPrefixes: true,
        currentProjectName: 'tasks',
        register,
      }),
    ).toEqual([])
    expect(
      validateProjectSettings({ keyPrefixes: ['DEV'] }, 'strict', undefined, {
        validateKeyPrefixes: true,
        currentProjectName: 'new',
        register,
      }),
    ).toContain('key prefix DEV is already used by another project')
    expect(validateProjectSettings({ keyPrefixes: ['legacy-invalid'] }, 'strict')).toEqual([])
  })

  test('a directory belongs to the project that contains it', () => {
    const path = repository('alpha')
    upsertProject({ recordId: newRecordId(), name: 'alpha', path, stack: 'php-laravel' })
    expect(projectAt(path)?.name).toBe('alpha')
    expect(projectAt(join(path, 'src/deep/file'))?.name).toBe('alpha')
    // The case the old path regex could never handle, and the reason
    // containment beats pattern-matching: a worktree lives inside its project.
    expect(projectAt(join(path, '.claude/worktrees/orch-12'))?.name).toBe('alpha')
    expect(stackAt(join(path, '.claude/worktrees/orch-12'))).toBe('php-laravel')
  })

  test('an unregistered directory is null, not a guess', () => {
    upsertProject({ recordId: newRecordId(), name: 'alpha', path: '/w/alpha' })
    expect(projectAt('/somewhere/else')).toBeNull()
    // Not '/w/alphabet': containment must respect the path separator, or a
    // project named as a prefix of another would swallow it.
    expect(projectAt('/w/alphabet')).toBeNull()
  })

  test('an arbitrarily named non-repository project never resolves from cwd', () => {
    projectDirectory = mkdtempSync(join(tmpdir(), 'orch-tasks-project-'))
    upsertProject({ recordId: newRecordId(), name: 'notes-only', path: projectDirectory })
    expect(projectAt(projectDirectory)).toBeNull()
    expect(projectAt(join(projectDirectory, 'child'))).toBeNull()
    expect(projectRepositoryRefusal(projectByName('notes-only')!)).toBe(
      `project notes-only has no repository: ${projectDirectory} is not a git checkout`,
    )
  })

  test('code search refuses a caller checkout outside the selected project', async () => {
    upsertProject({
      recordId: newRecordId(),
      name: 'alpha',
      path: '/w/alpha',
      settings: { search: { code: true } },
    })
    await expect(
      codeSearchCommand(
        'meaning',
        {
          has: () => false,
          flag: (name) => (name === 'project' ? 'alpha' : undefined),
        },
        { cwd: () => '/somewhere/else', log: () => undefined },
      ),
    ).rejects.toThrow("caller's checkout does not belong")
  })

  test('the longest matching path wins, so nesting resolves inward', () => {
    const outer = repository('outer')
    const inner = repository('outer/inner')
    upsertProject({ recordId: newRecordId(), name: 'outer', path: outer })
    upsertProject({ recordId: newRecordId(), name: 'inner', path: inner })
    expect(projectAt(join(inner, 'src'))?.name).toBe('inner')
    expect(projectAt(join(outer, 'other'))?.name).toBe('outer')
  })

  test('settings survive a round trip', () => {
    const path = repository('alpha-settings')
    upsertProject({
      recordId: newRecordId(),
      name: 'alpha',
      path,
      settings: { trunk: 'develop', states: { in_progress: 'active' } },
    })
    const p = projectAt(path)!
    expect(p.settings.trunk).toBe('develop')
    expect(p.settings.states?.in_progress).toBe('active')
  })

  test('registration validates a tracked recipe at its project path', () => {
    projectDirectory = mkdtempSync(join(tmpdir(), 'orch-project-recipe-'))
    writeFileSync(join(projectDirectory, 'worktree.jsonc'), '{"worktree":{"create":[]}}')
    expect(
      validateProjectSettings(
        { worktree: { recipePath: 'worktree.jsonc' } },
        'strict',
        projectDirectory,
      ),
    ).toEqual([])
    writeFileSync(
      join(projectDirectory, 'worktree.jsonc'),
      '{"worktree":{"create":[],"unknown":true}}',
    )
    expect(
      validateProjectSettings(
        { worktree: { recipePath: 'worktree.jsonc' } },
        'strict',
        projectDirectory,
      ).join('\n'),
    ).toContain('unknown-key rule')
  })

  test('registration accepts a shadowed tracked recipe beside an inline recipe', () => {
    expect(
      validateProjectSettings(
        {
          worktree: { recipe: {}, recipePath: '.orch/worktree.jsonc' },
        },
        'strict',
      ),
    ).toEqual([])
  })
})

describe('DEV-587 referenced projects are retired, not unstitched', () => {
  test('projectRemovalRefusal is null for all-zero counts', () => {
    expect(projectRemovalRefusal('ghost', none)).toBeNull()
  })

  test('projectRemovalRefusal names only non-zero tables', () => {
    expect(projectRemovalRefusal('kept', { ...none, run: 2, resource_claim: 1, doc: 4 })).toEqual([
      'project kept is referenced by 2 run(s), 1 claim(s), 4 doc(s); removing it would blank their project attribution',
      `cleared by: ${PLATFORM_SLUG} project retire kept`,
    ])
  })

  test('a project with a run refuses removal and keeps the run attributed', () => {
    upsertProject({ recordId: newRecordId(), name: 'kept-run', path: '/w/kept-run' })
    const project = projectByName('kept-run')!
    writableDb()
    db()
      .query(
        `INSERT INTO run (record_id,number,started_at, agent, job, project_record_id, prompt_sha, prompt_bytes, prompt_head, status)
         VALUES ('${newRecordId()}',(SELECT COALESCE(MAX(number),0)+1 FROM run),'t', 'a', 'understand', ?, 'sha', 1, 'h', 'ok')`,
      )
      .run(project.recordId)
    expect(() => removeProject('kept-run')).toThrow(
      'project kept-run is referenced by 1 run(s); removing it would blank their project attribution\n' +
        `cleared by: ${PLATFORM_SLUG} project retire kept-run`,
    )
    expect(projectByName('kept-run')?.recordId).toBe(project.recordId)
    expect(
      (
        db()
          .query('SELECT project_record_id FROM run WHERE project_record_id=?')
          .get(project.recordId) as {
          project_record_id: string
        }
      ).project_record_id,
    ).toBe(project.recordId)
  })

  test('a project with pull request CI evidence refuses removal', () => {
    upsertProject({ recordId: newRecordId(), name: 'kept-ci', path: '/w/kept-ci' })
    const project = projectByName('kept-ci')!
    writableDb()
    db()
      .query(
        `INSERT INTO pull_request_ci
         (record_id,project,project_record_id,pr_number,record_kind,complete,recorded_at)
         VALUES (?, ?, ?, 42, 'collection', 1, 't')`,
      )
      .run(newRecordId(), project.name, project.recordId)
    expect(() => removeProject(project.name)).toThrow(
      'project kept-ci is referenced by 1 pull_request_ci(s)',
    )
  })

  test('a project with task flow history refuses removal', async () => {
    upsertProject({ recordId: newRecordId(), name: 'kept-task-flow', path: '/w/kept-task-flow' })
    const project = projectByName('kept-task-flow')!
    writableDb()
    db()
      .query(
        `INSERT INTO task_flow
         (record_id,task_record_id,project_record_id,state,created_at,updated_at)
         VALUES (?,?,?,'done','t','t')`,
      )
      .run(newRecordId(), newRecordId(), project.recordId)

    await expect(removeProject(project.name)).rejects.toThrow(
      'project kept-task-flow is referenced by 1 task flow(s)',
    )
  })

  test('a project with nothing referencing it still removes', async () => {
    upsertProject({ recordId: newRecordId(), name: 'ephemeral', path: '/w/ephemeral' })
    expect(await removeProject('ephemeral')).toBe(true)
    expect(projectByName('ephemeral')).toBeNull()
  })

  test('a retired project is removed only when retired rows are included', async () => {
    upsertProject({
      recordId: newRecordId(),
      name: 'retired-ephemeral',
      path: '/w/retired-ephemeral',
    })
    expect(retireProject('retired-ephemeral')).toBe('retired')

    expect(await removeProject('retired-ephemeral')).toBe(false)
    expect(retiredProjectByName('retired-ephemeral')).not.toBeNull()
    expect(await removeProject('retired-ephemeral', { includeRetired: true })).toBe(true)
    expect(retiredProjectByName('retired-ephemeral')).toBeNull()
  })

  test('purge removal refuses an absent register row while plain removal reports it', async () => {
    const name = 'absent-removal'
    const logs: string[] = []
    const presentation = {
      log: (...parts: unknown[]) => logs.push(parts.join(' ')),
      cwd: () => process.cwd(),
    }

    await expect(removeProjectCommand(name, { purged: true }, presentation)).rejects.toThrow(
      `project ${name} is not in this machine's register; the purge removed its rows but found no register entry to remove — run \`${PLATFORM_SLUG} project list\` and \`${PLATFORM_SLUG} project list --retired\` to inspect the register`,
    )
    expect(logs).toEqual([])

    await removeProjectCommand(name, { purged: false }, presentation)
    expect(logs).toEqual([`no project "${name}"`])
  })

  test('plain removal refuses a retired register row', async () => {
    const name = 'retired-removal'
    const logs: string[] = []
    const presentation = {
      log: (...parts: unknown[]) => logs.push(parts.join(' ')),
      cwd: () => process.cwd(),
    }
    upsertProject({ recordId: newRecordId(), name, path: `/w/${name}` })
    expect(retireProject(name)).toBe('retired')

    await expect(removeProjectCommand(name, { purged: false }, presentation)).rejects.toThrow(
      retiredProjectRefusal(name),
    )
    expect(logs).toEqual([])
    expect(retiredProjectByName(name)).not.toBeNull()
  })

  test('local-only lens selections and port rows still refuse removal', () => {
    upsertProject({ recordId: newRecordId(), name: 'local-catalogue', path: '/w/local-catalogue' })
    const project = projectByName('local-catalogue')!
    writableDb()
    db()
      .query(
        `INSERT INTO project_lens_profile
         (record_id,project_record_id,lens_record_id,axis,profile_name,selection_version,space_id)
         VALUES (?,?,NULL,'framework','default',1,NULL)`,
      )
      .run(newRecordId(), project.recordId)
    db()
      .query(
        `INSERT INTO port_ref
         (record_id,task_key,target_project_record_id,note,created_at,version,space_id)
         VALUES (?,'DEV-1404',?,'local','2026-10-19T00:00:00.000Z',1,NULL)`,
      )
      .run(newRecordId(), project.recordId)

    expect(() => removeProject('local-catalogue')).toThrow(
      '1 port_ref(s), 1 project_lens_profile(s)',
    )
    expect(projectByName('local-catalogue')).not.toBeNull()
  })

  test('hosted catalogue rows neither block removal nor disappear with the local project', async () => {
    upsertProject({
      recordId: newRecordId(),
      name: 'hosted-catalogue',
      path: '/w/hosted-catalogue',
    })
    const project = projectByName('hosted-catalogue')!
    const space = newRecordId()
    const pair = newRecordId()
    const ref = newRecordId()
    writableDb()
    db()
      .query(
        `INSERT INTO project_lens_profile
         (record_id,project_record_id,lens_record_id,axis,profile_name,selection_version,space_id)
         VALUES (?,?,NULL,'framework','default',1,?)`,
      )
      .run(newRecordId(), project.recordId, space)
    db()
      .query(
        `INSERT INTO port_pair
         (record_id,source_project_record_id,target_project_record_id,created_at,space_id)
         VALUES (?,?,?,'2026-10-19T00:00:00.000Z',?)`,
      )
      .run(pair, project.recordId, newRecordId(), space)
    db()
      .query(
        `INSERT INTO port_ref
         (record_id,task_key,target_project_record_id,note,created_at,version,space_id)
         VALUES (?,'DEV-1404',?,'hosted','2026-10-19T00:00:00.000Z',1,?)`,
      )
      .run(ref, project.recordId, space)
    db()
      .query(
        `INSERT INTO port_ref_source
         (record_id,ref_record_id,source_project_record_id,commits,paths,note,position,space_id)
         VALUES (?,?,?,'[]','[]','hosted',1,?)`,
      )
      .run(newRecordId(), ref, project.recordId, space)

    expect(await removeProject('hosted-catalogue')).toBe(true)
    expect(projectByName('hosted-catalogue')).toBeNull()
    for (const table of ['project_lens_profile', 'port_pair', 'port_ref', 'port_ref_source'])
      expect(db().query(`SELECT COUNT(*) AS n FROM ${table} WHERE space_id=?`).get(space)).toEqual({
        n: 1,
      })
  })

  test('retire stamps retired_at and hides the row from acting reads', () => {
    const path = repository('tombstoned')
    upsertProject({ recordId: newRecordId(), name: 'tombstoned', path })
    expect(retireProject('tombstoned')).toBe('retired')
    const retired = projects({ retired: true }).find((project) => project.name === 'tombstoned')
    expect(retired?.retiredAt).toBeTruthy()
    expect(projects().some((project) => project.name === 'tombstoned')).toBe(false)
    expect(projectByName('tombstoned')).toBeNull()
    expect(projectAt(path)).toBeNull()
    expect(retiredProjectByName('tombstoned')?.recordId).toBe(retired!.recordId)
    expect(retiredProjectAt(path)?.name).toBe('tombstoned')
    expect(retiredProjectRefusal('tombstoned')).toBe(
      `project tombstoned is retired; cleared by: ${PLATFORM_SLUG} project retire tombstoned --undo`,
    )
    expect(retireProject('tombstoned')).toBe('already-retired')
  })

  test('undo and re-add restore a retired name', () => {
    upsertProject({ recordId: newRecordId(), name: 'restored', path: '/w/restored' })
    expect(retireProject('restored')).toBe('retired')
    expect(unretireProject('restored')).toBe(true)
    expect(projectByName('restored')?.path).toBe('/w/restored')
    expect(projectByName('restored')?.retiredAt).toBeNull()
    expect(retireProject('restored')).toBe('retired')
    upsertProject({
      recordId: newRecordId(),
      name: 'restored',
      path: '/w/restored-next',
      stack: 'node',
    })
    const live = projectByName('restored')
    expect(live?.path).toBe('/w/restored-next')
    expect(live?.stack).toBe('node')
    expect(live?.retiredAt).toBeNull()
  })
})

/**
 * The register is written by one binary and read by another, so a settings name
 * this binary does not know is a read's ordinary case and a write's typo.
 */
describe('an unknown settings name is judged by which side is reading', () => {
  const asSettings = (settings: Record<string, unknown>) =>
    settings as unknown as Parameters<typeof validateProjectSettings>[0]
  const unknownCheck = asSettings({ checks: { spelling: true, brandNewCheck: true } })
  const unknownHistoryField = asSettings({
    checks: { commentHistory: { phrases: ['used to'], tone: 'warm' } },
  })
  const unknownSearchField = asSettings({ search: { code: true, docs: true } })
  const unknownMainStackKey = asSettings({ mainStack: { consumers: ['gate'], health: 'http' } })

  test('a read drops a name this binary does not know', () => {
    expect(validateProjectSettings(unknownCheck, 'strip')).toEqual([])
    expect(validateProjectSettings(unknownHistoryField, 'strip')).toEqual([])
    expect(validateProjectSettings(unknownSearchField, 'strip')).toEqual([])
    expect(validateProjectSettings(unknownMainStackKey, 'strip')).toEqual([])
  })

  test('a write refuses the same name with the text it always printed', () => {
    expect(validateProjectSettings(unknownCheck, 'strict')).toEqual([
      'checks.brandNewCheck is not a recognized check',
    ])
    expect(validateProjectSettings(unknownHistoryField, 'strict')).toEqual([
      'checks.commentHistory.tone is not recognized',
    ])
    expect(validateProjectSettings(unknownSearchField, 'strict')).toEqual([
      'search.docs is not recognized',
    ])
    expect(validateProjectSettings(unknownMainStackKey, 'strict')).toEqual([
      'mainStack contains unknown settings',
    ])
  })

  test('a check on a name or a value this binary knows is the same in either mode', () => {
    expect(validateProjectSettings(asSettings({ checks: { spelling: 'yes' } }), 'strip')).toEqual([
      'checks.spelling must be a boolean',
    ])
    expect(validateProjectSettings(asSettings({ search: { code: 'yes' } }), 'strip')).toEqual([
      'search.code must be a boolean',
    ])
    expect(
      validateProjectSettings(asSettings({ mainStack: { consumers: ['unknown'] } }), 'strip'),
    ).toEqual(['mainStack.consumers entries must be gate, mcp, or worktree-create'])
  })

  test('a supplied patch is refused only for the names this binary does not know', () => {
    expect(suppliedUnknownKeyProblems({ checks: { brandNewCheck: true } })).toEqual([
      'checks.brandNewCheck is not a recognized check',
    ])
    expect(suppliedUnknownKeyProblems({ search: { docs: true } })).toEqual([
      'search.docs is not recognized',
    ])
    expect(suppliedUnknownKeyProblems({ mainStack: { health: 'http' } })).toEqual([
      'mainStack contains unknown settings',
    ])
    expect(
      suppliedUnknownKeyProblems({ mechanicalChecks: { brandNewCheck: { tool: 'probe' } } }),
    ).toEqual([expect.stringContaining('unknown category')])
    expect(
      suppliedUnknownKeyProblems({
        mechanicalChecks: { spelling: { tool: 'typos', newField: 1 } },
      }),
    ).toEqual([expect.stringContaining('entry has unknown fields: newField')])
    // A partial patch is judged on the keys it names, never on the ones it left
    // out for the stored row to complete.
    expect(suppliedUnknownKeyProblems({ checks: { spelling: true } })).toEqual([])
    expect(suppliedUnknownKeyProblems({ mainStack: { consumers: ['mcp'] } })).toEqual([])
  })
})
