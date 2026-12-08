import { afterEach, describe, expect, test } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { setMachineValue } from '../../../shared/machine-config.ts'
import type { Project } from '../project/projects.ts'
import {
  applyClaudeSignin,
  CLAUDE_SIGNIN_END,
  CLAUDE_SIGNIN_START,
  claudeSigninPaths,
  gatherClaudeSigninPlanFact,
  inspectClaudeSigninInstallation,
  installClaudeSigninBlock,
  removeClaudeSignin,
  removeClaudeSigninBlock,
  renderClaudeSignin,
} from './claude-signin.ts'
import type { SetupPlan } from './setup-engine.ts'
import { planSetupActions } from './setup-planner.ts'

const roots: string[] = []
const temporaryRoot = (): string => {
  const root = mkdtempSync(join(tmpdir(), 'claude-signin-'))
  roots.push(root)
  return root
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

test('managed block insert, replacement, unchanged, and removal preserve surrounding text', () => {
  const block = `${CLAUDE_SIGNIN_START}\n. "/state/env.sh"\n${CLAUDE_SIGNIN_END}`
  const inserted = installClaudeSigninBlock('before\nafter', block)
  expect(inserted).toEqual({ text: `before\nafter\n${block}\n`, changed: true })

  const handPasted = `before\n${CLAUDE_SIGNIN_START}\nclaude() { old; }\n${CLAUDE_SIGNIN_END}\nafter\n`
  const replaced = installClaudeSigninBlock(handPasted, block)
  expect(replaced.text).toBe(`before\n${block}\nafter\n`)
  expect(installClaudeSigninBlock(replaced.text, block).changed).toBe(false)
  expect(removeClaudeSigninBlock(replaced.text)).toEqual({
    text: 'before\n\nafter\n',
    changed: true,
  })
})

test('rendered files reference the credential and prepend the shim directory', () => {
  const rendered = renderClaudeSignin({
    bottegaBin: `/opt/${PLATFORM_SLUG}/bin/${PLATFORM_SLUG}`,
    project: PLATFORM_SLUG,
    binDirectory: '/state/claude-signin/bin',
    environmentFile: '/state/claude-signin/env.sh',
  })
  expect(rendered.shim).toContain('credential resolve anthropic/oauth-token')
  expect(rendered.environment).toContain("PATH='/state/claude-signin/bin'")
})

test('apply installs, adopts, stays unchanged, and removes setup-owned files', async () => {
  const root = temporaryRoot()
  const home = join(root, 'home')
  mkdirSync(home)
  const bashrc = join(home, '.bashrc')
  writeFileSync(
    bashrc,
    `before\n${CLAUDE_SIGNIN_START}\nclaude() { old; }\n${CLAUDE_SIGNIN_END}\nafter\n`,
  )
  const environment = { HOME: home, SHELL: '/bin/bash', BOTTEGA_STATE_HOME: join(root, 'state') }
  expect((await applyClaudeSignin(PLATFORM_SLUG, environment)).status).toBe('applied')
  const paths = claudeSigninPaths(environment)
  expect(readFileSync(bashrc, 'utf8')).toBe(
    `before\n${CLAUDE_SIGNIN_START}\n. "${paths.environmentFile}"\n${CLAUDE_SIGNIN_END}\nafter\n`,
  )
  expect(readFileSync(paths.shim, 'utf8')).toContain(`--project '${PLATFORM_SLUG}'`)
  expect(await inspectClaudeSigninInstallation(null, environment)).toBe('installed')
  writeFileSync(paths.environmentFile, 'drift\n')
  expect(await inspectClaudeSigninInstallation(PLATFORM_SLUG, environment)).toBe('drifted')
  expect((await applyClaudeSignin(PLATFORM_SLUG, environment)).status).toBe('applied')
  expect((await applyClaudeSignin(PLATFORM_SLUG, environment)).status).toBe('unchanged')
  expect((await removeClaudeSignin(environment)).status).toBe('applied')
  expect(readFileSync(bashrc, 'utf8')).toBe('before\n\nafter\n')
})

test('apply refuses a missing token with the credential set remedy', async () => {
  await expect(applyClaudeSignin(null, { HOME: temporaryRoot() })).rejects.toThrow(
    `${PLATFORM_SLUG} credential set anthropic/oauth-token --account`,
  )
})

test('apply refuses a failed token probe with the retry remedy', async () => {
  await expect(
    applyClaudeSignin(null, { HOME: temporaryRoot() }, 'record service unavailable'),
  ).rejects.toThrow(
    `could not check anthropic/oauth-token: record service unavailable; retry ${PLATFORM_SLUG} machine setup apply`,
  )
})

test('plan fact is off by default and selects the platform before another project', async () => {
  const root = temporaryRoot()
  const environment = { HOME: join(root, 'home'), BOTTEGA_CONFIG_HOME: join(root, 'config') }
  mkdirSync(environment.HOME)
  expect(await gatherClaudeSigninPlanFact([], environment)).toEqual({
    enabled: false,
    project: null,
    probeError: null,
    residue: false,
  })
  const projects = [{ name: 'zeta' }, { name: PLATFORM_SLUG }] as Project[]
  setMachineValue('machine.claude_token_signin', 'on', environment)
  const enabledEnvironment = environment
  const calls: string[] = []
  const fact = await gatherClaudeSigninPlanFact(
    projects,
    enabledEnvironment,
    async (_, project) => {
      calls.push(project?.name ?? '')
      return { state: 'resolved', value: 'not-exposed' }
    },
  )
  expect(fact.project).toBe(PLATFORM_SLUG)
  expect(fact.probeError).toBeNull()
  expect(calls).toEqual([PLATFORM_SLUG])
})

test('plan fact continues after a failed project probe and reports the first error if none resolve', async () => {
  const root = temporaryRoot()
  const environment = {
    HOME: join(root, 'home'),
    BOTTEGA_CONFIG_HOME: join(root, 'config'),
    BOTTEGA_STATE_HOME: join(root, 'state'),
  }
  mkdirSync(environment.HOME)
  setMachineValue('machine.claude_token_signin', 'on', environment)
  const projects = [{ name: PLATFORM_SLUG }, { name: 'next' }] as Project[]
  const resolved = await gatherClaudeSigninPlanFact(projects, environment, async (_, project) => {
    if (project?.name === PLATFORM_SLUG) throw new Error('first probe failed')
    return { state: 'resolved', value: 'not-exposed' }
  })
  expect(resolved).toEqual({
    enabled: true,
    project: 'next',
    probeError: null,
    residue: false,
  })
  const unresolved = await gatherClaudeSigninPlanFact(projects, environment, async (_, project) => {
    if (project?.name === PLATFORM_SLUG) throw new Error('first probe failed')
    return { state: 'absent' }
  })
  expect(unresolved).toEqual({
    enabled: true,
    project: null,
    probeError: 'first probe failed',
    residue: false,
  })
})

test.each([
  [
    'shim file',
    (environment: Record<string, string>) => writeFileSync(claudeSigninPaths(environment).shim, ''),
  ],
  [
    'environment file',
    (environment: Record<string, string>) =>
      writeFileSync(claudeSigninPaths(environment).environmentFile, ''),
  ],
  [
    'rc block marker',
    (environment: Record<string, string>) =>
      writeFileSync(join(environment.HOME!, '.bashrc'), `${CLAUDE_SIGNIN_START}\n`),
  ],
])('plan fact reports residue for a leftover %s while off', async (_, leaveResidue) => {
  const root = temporaryRoot()
  const environment = {
    HOME: join(root, 'home'),
    BOTTEGA_CONFIG_HOME: join(root, 'config'),
    BOTTEGA_STATE_HOME: join(root, 'state'),
  }
  mkdirSync(environment.HOME)
  const paths = claudeSigninPaths(environment)
  mkdirSync(dirname(paths.shim), { recursive: true })
  leaveResidue(environment)
  expect(await gatherClaudeSigninPlanFact([], environment)).toEqual({
    enabled: false,
    project: null,
    probeError: null,
    residue: true,
  })
})

test('installation inspection classifies an incomplete rc block as drifted', async () => {
  const root = temporaryRoot()
  const home = join(root, 'home')
  mkdirSync(home)
  const environment = {
    HOME: home,
    SHELL: '/bin/bash',
    BOTTEGA_STATE_HOME: join(root, 'state'),
  }
  await applyClaudeSignin(PLATFORM_SLUG, environment)
  writeFileSync(join(home, '.bashrc'), `${CLAUDE_SIGNIN_START}\n`)
  expect(await inspectClaudeSigninInstallation(PLATFORM_SLUG, environment)).toBe('drifted')
})

test('planner installs only when opted in and removes only when off with residue', () => {
  const plan = (claudeSignin: SetupPlan['claudeSignin']): SetupPlan =>
    ({
      facts: { machine: { machineLevel: 'full', globalUse: 'on' }, repositories: [] },
      proposals: [],
      registrations: [],
      questions: [],
      notices: [],
      folderSelection: { options: [], defaults: [] },
      claudeSignin,
    }) as unknown as SetupPlan
  const kinds = (claudeSignin: SetupPlan['claudeSignin']) =>
    planSetupActions(plan(claudeSignin), {}).map((action) => action.kind)
  expect(kinds({ enabled: false, project: null, probeError: null, residue: false })).not.toContain(
    'install-claude-signin',
  )
  expect(
    kinds({ enabled: true, project: null, probeError: 'probe failed', residue: false }),
  ).toContain('install-claude-signin')
  expect(
    planSetupActions(
      plan({ enabled: true, project: null, probeError: 'probe failed', residue: false }),
      {},
    ),
  ).toContainEqual({ kind: 'install-claude-signin', project: null, probeError: 'probe failed' })
  expect(kinds({ enabled: false, project: null, probeError: null, residue: true })).toContain(
    'remove-claude-signin',
  )
})

function shimFixture(): {
  shim: string
  realBin: string
  platformBinary: string
  log: string
  run: (args: string[], environment?: Record<string, string>) => ReturnType<typeof Bun.spawnSync>
} {
  const root = temporaryRoot()
  const shimBin = join(root, 'shim')
  const realBin = join(root, 'real')
  mkdirSync(shimBin)
  mkdirSync(realBin)
  const log = join(root, 'calls.log')
  const platformBinary = join(root, PLATFORM_SLUG)
  const shim = join(shimBin, 'claude')
  const rendered = renderClaudeSignin({
    bottegaBin: platformBinary,
    project: PLATFORM_SLUG,
    binDirectory: shimBin,
    environmentFile: join(root, 'env.sh'),
  })
  writeFileSync(shim, rendered.shim)
  chmodSync(shim, 0o755)
  writeFileSync(
    join(realBin, 'claude'),
    `#!/bin/sh
printf '%s|%s|%s|%s|%s\\n' "$*" "\${CLAUDE_CODE_OAUTH_TOKEN-unset}" "\${ANTHROPIC_API_KEY-unset}" "\${ANTHROPIC_AUTH_TOKEN-unset}" "\${BOTTEGA_DEPTH-unset}" >> "${log}"
if [ "$1 $2" = "auth status" ]; then [ "\${FAKE_LOGIN-no}" = yes ]; exit $?; fi
exit "\${FAKE_EXIT-0}"
`,
  )
  chmodSync(join(realBin, 'claude'), 0o755)
  writeFileSync(
    platformBinary,
    `#!/bin/sh
while [ "$1" != -- ]; do shift; done
shift
CLAUDE_CODE_OAUTH_TOKEN=fixture-token; export CLAUDE_CODE_OAUTH_TOKEN
exec "$@"
`,
  )
  chmodSync(platformBinary, 0o755)
  return {
    shim,
    realBin,
    platformBinary,
    log,
    run: (args, environment = {}) =>
      Bun.spawnSync([shim, ...args], {
        env: { PATH: `${shimBin}:${realBin}:/usr/bin:/bin`, ...environment },
        stdout: 'pipe',
        stderr: 'pipe',
      }),
  }
}

describe('rendered shim', () => {
  test('auth commands pass through without any token', () => {
    const fixture = shimFixture()
    expect(fixture.run(['auth', 'status']).exitCode).toBe(1)
    expect(readFileSync(fixture.log, 'utf8')).toContain('auth status|unset|unset|unset|unset')
  })

  test('a stored login runs the real binary without a token', () => {
    const fixture = shimFixture()
    expect(fixture.run(['-p'], { FAKE_LOGIN: 'yes' }).exitCode).toBe(0)
    expect(readFileSync(fixture.log, 'utf8').trim().split('\n').at(-1)).toBe(
      '-p|unset|unset|unset|unset',
    )
  })

  test('a signed-out login resolves the token only in the child environment', () => {
    const fixture = shimFixture()
    expect(fixture.run(['-p']).exitCode).toBe(0)
    expect(readFileSync(fixture.log, 'utf8').trim().split('\n').at(-1)).toBe(
      '-p|fixture-token|unset|unset|unset',
    )
  })

  test('BOTTEGA_DEPTH passes through without resolving another token', () => {
    const fixture = shimFixture()
    expect(fixture.run(['-p'], { BOTTEGA_DEPTH: '1' }).exitCode).toBe(0)
    expect(readFileSync(fixture.log, 'utf8')).toBe('-p|unset|unset|unset|1\n')
  })

  test('a caller token passes through unchanged', () => {
    const fixture = shimFixture()
    fixture.run(['-p'], { CLAUDE_CODE_OAUTH_TOKEN: 'caller-token' })
    expect(readFileSync(fixture.log, 'utf8')).toBe('-p|caller-token|unset|unset|unset\n')
  })

  test('ANTHROPIC variables are always removed and exit codes pass through', () => {
    const fixture = shimFixture()
    const result = fixture.run(['-p'], {
      CLAUDE_CODE_OAUTH_TOKEN: 'caller-token',
      ANTHROPIC_API_KEY: 'api-key',
      ANTHROPIC_AUTH_TOKEN: 'auth-token',
      FAKE_EXIT: '23',
    })
    expect(result.exitCode).toBe(23)
    expect(readFileSync(fixture.log, 'utf8')).toContain('|caller-token|unset|unset|unset')
  })

  test('a missing real claude exits 127 with the install remedy', () => {
    const fixture = shimFixture()
    const result = Bun.spawnSync([fixture.shim, '-p'], {
      env: { PATH: `${dirname(fixture.shim)}:/usr/bin:/bin` },
      stderr: 'pipe',
    })
    expect(result.exitCode).toBe(127)
    expect(result.stderr.toString()).toContain('claude is not installed; install Claude Code')
  })
})
