import { afterEach, describe, expect, test } from 'bun:test'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { configVariable } from '../../../shared/config-store.ts'
import { setMachineValue } from '../../../shared/machine-config.ts'
import { CLAUDE_OAUTH_ENV_NAME } from '../agent/claude-oauth-token.ts'
import type { Project } from '../project/projects.ts'
import {
  applyClaudeSignin,
  CLAUDE_SIGNIN_EARLY_END,
  CLAUDE_SIGNIN_EARLY_START,
  CLAUDE_SIGNIN_END,
  CLAUDE_SIGNIN_START,
  claudeSigninPaths,
  gatherClaudeSigninPlanFact,
  inspectClaudeSigninInstallation,
  installClaudeSigninBashrcBlocks,
  installClaudeSigninBlock,
  interactiveGuardOffset,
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
  expect(rendered.shim).toContain(
    `config run --project '${PLATFORM_SLUG}' --path claude-code/oauth/token -- "$real_claude" "$@"`,
  )
  expect(rendered.environment).toContain("PATH='/state/claude-signin/bin'")
})

test('rendered shim uses the config path variable without reassigning it', () => {
  const rendered = renderClaudeSignin({
    bottegaBin: `/opt/${PLATFORM_SLUG}/bin/${PLATFORM_SLUG}`,
    project: PLATFORM_SLUG,
    binDirectory: '/state/claude-signin/bin',
    environmentFile: '/state/claude-signin/env.sh',
  })
  const path = rendered.shim.match(/--path ([^ ]+) --/)?.[1]

  expect(path).toBeDefined()
  expect(configVariable(path!)).toBe(CLAUDE_OAUTH_ENV_NAME)
  expect(rendered.shim).not.toContain(`export ${CLAUDE_OAUTH_ENV_NAME}=`)
})

function expectEnvironmentReordersPath(shell: string): void {
  const root = temporaryRoot()
  const bin = join(root, 'wrapper-bin')
  const environmentFile = join(root, 'env.sh')
  const rendered = renderClaudeSignin({
    bottegaBin: `/opt/${PLATFORM_SLUG}/bin/${PLATFORM_SLUG}`,
    project: PLATFORM_SLUG,
    binDirectory: bin,
    environmentFile,
  })
  writeFileSync(environmentFile, rendered.environment)
  const source = (path: string, count: number) => {
    const sources = Array.from({ length: count }, () => '. "$ENV_FILE"').join('; ')
    const result = Bun.spawnSync([shell, '-c', `${sources}; printf '%s' "$PATH"`], {
      env: { ENV_FILE: environmentFile, PATH: path },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    expect(result.exitCode).toBe(0)
    return result.stdout.toString()
  }
  expect(source(`X:/a:${bin}:/b:${bin}`, 1)).toBe(`${bin}:X:/a:/b`)
  expect(source('X:/a:/b', 1)).toBe(`${bin}:X:/a:/b`)
  expect(source(`X:/a:${bin}:/b`, 2)).toBe(`${bin}:X:/a:/b`)
  expect(source('', 1)).toBe(bin)
}

test('rendered environment reorders PATH under POSIX sh', () => {
  expectEnvironmentReordersPath(Bun.which('sh')!)
})

const zsh = Bun.which('zsh')
;(zsh ? test : test.skip)('rendered environment reorders PATH under zsh', () => {
  expectEnvironmentReordersPath(zsh!)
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

test('apply writes both bashrc and the existing profile, with a new profile block last', async () => {
  const root = temporaryRoot()
  const home = join(root, 'home')
  mkdirSync(home)
  const bashrc = join(home, '.bashrc')
  const profile = join(home, '.profile')
  writeFileSync(bashrc, 'bash setup\n')
  writeFileSync(profile, 'profile setup\nPATH="$HOME/.local/bin:$PATH"\n')
  const environment = { HOME: home, SHELL: '/bin/bash', BOTTEGA_STATE_HOME: join(root, 'state') }

  await applyClaudeSignin(PLATFORM_SLUG, environment)

  const block = renderClaudeSignin({
    bottegaBin: PLATFORM_SLUG,
    project: PLATFORM_SLUG,
    binDirectory: claudeSigninPaths(environment).binDirectory,
    environmentFile: claudeSigninPaths(environment).environmentFile,
  }).block
  expect(readFileSync(bashrc, 'utf8')).toContain(block)
  expect(readFileSync(profile, 'utf8')).toBe(
    `profile setup\nPATH="$HOME/.local/bin:$PATH"\n${block}\n`,
  )
})

test('apply selects only the first existing bash login profile', async () => {
  const root = temporaryRoot()
  const home = join(root, 'home')
  mkdirSync(home)
  const bashProfile = join(home, '.bash_profile')
  const profile = join(home, '.profile')
  writeFileSync(bashProfile, 'preferred\n')
  writeFileSync(profile, 'fallback\n')
  const environment = { HOME: home, SHELL: '/bin/bash', BOTTEGA_STATE_HOME: join(root, 'state') }

  await applyClaudeSignin(PLATFORM_SLUG, environment)

  expect(readFileSync(bashProfile, 'utf8')).toContain(CLAUDE_SIGNIN_START)
  expect(readFileSync(profile, 'utf8')).toBe('fallback\n')
  expect(existsSync(join(home, '.bash_login'))).toBe(false)
})

test('apply does not create a bash login profile for zsh', async () => {
  const root = temporaryRoot()
  const home = join(root, 'home')
  mkdirSync(home)
  const environment = { HOME: home, SHELL: '/bin/zsh', BOTTEGA_STATE_HOME: join(root, 'state') }

  await applyClaudeSignin(PLATFORM_SLUG, environment)

  expect(existsSync(join(home, '.profile'))).toBe(false)
  expect(existsSync(join(home, '.bash_profile'))).toBe(false)
  expect(existsSync(join(home, '.bash_login'))).toBe(false)
  expect(readFileSync(join(home, '.zshrc'), 'utf8')).toContain(CLAUDE_SIGNIN_START)
})

test('apply leaves an existing profile unchanged for zsh and inspection does not require it', async () => {
  const root = temporaryRoot()
  const home = join(root, 'home')
  mkdirSync(home)
  const profile = join(home, '.profile')
  writeFileSync(profile, 'existing profile\n')
  const environment = { HOME: home, SHELL: '/bin/zsh', BOTTEGA_STATE_HOME: join(root, 'state') }

  await applyClaudeSignin(PLATFORM_SLUG, environment)

  expect(readFileSync(profile, 'utf8')).toBe('existing profile\n')
  expect(await inspectClaudeSigninInstallation(PLATFORM_SLUG, environment)).toBe('installed')
})

test('apply creates profile for bash when no login profile exists', async () => {
  const root = temporaryRoot()
  const home = join(root, 'home')
  mkdirSync(home)
  const environment = { HOME: home, SHELL: '/bin/bash', BOTTEGA_STATE_HOME: join(root, 'state') }

  await applyClaudeSignin(PLATFORM_SLUG, environment)

  expect(readFileSync(join(home, '.profile'), 'utf8')).toContain(CLAUDE_SIGNIN_START)
})

test('remove strips every bash login candidate and residue detects each one', async () => {
  const root = temporaryRoot()
  const home = join(root, 'home')
  mkdirSync(home)
  const environment = {
    HOME: home,
    SHELL: '/bin/zsh',
    BOTTEGA_CONFIG_HOME: join(root, 'config'),
    BOTTEGA_STATE_HOME: join(root, 'state'),
  }
  const loginProfiles = ['.bash_profile', '.bash_login', '.profile']
  for (const name of loginProfiles) {
    const path = join(home, name)
    writeFileSync(path, `before\n${CLAUDE_SIGNIN_START}\nold\n${CLAUDE_SIGNIN_END}\nafter\n`)
    expect((await gatherClaudeSigninPlanFact([], environment)).residue).toBe(true)
    writeFileSync(path, 'before\nafter\n')
  }
  for (const name of loginProfiles) {
    writeFileSync(
      join(home, name),
      `before\n${CLAUDE_SIGNIN_START}\nold\n${CLAUDE_SIGNIN_END}\nafter\n`,
    )
  }

  await removeClaudeSignin(environment)

  for (const name of loginProfiles) {
    expect(readFileSync(join(home, name), 'utf8')).toBe('before\n\nafter\n')
  }
})

test('apply and remove write through a symlinked profile without replacing the link', async () => {
  const root = temporaryRoot()
  const home = join(root, 'home')
  const dotfiles = join(home, 'dotfiles')
  mkdirSync(dotfiles, { recursive: true })
  const profile = join(home, '.profile')
  const target = join(dotfiles, 'profile')
  writeFileSync(target, 'profile setup\n')
  symlinkSync(target, profile)
  const environment = { HOME: home, SHELL: '/bin/bash', BOTTEGA_STATE_HOME: join(root, 'state') }

  await applyClaudeSignin(PLATFORM_SLUG, environment)

  expect(lstatSync(profile).isSymbolicLink()).toBe(true)
  expect(readFileSync(target, 'utf8')).toEndWith(`${CLAUDE_SIGNIN_END}\n`)

  await removeClaudeSignin(environment)

  expect(lstatSync(profile).isSymbolicLink()).toBe(true)
  expect(readFileSync(target, 'utf8')).toBe('profile setup\n\n')
})

test('apply refuses a dangling profile symlink with a repair remedy', async () => {
  const root = temporaryRoot()
  const home = join(root, 'home')
  mkdirSync(home)
  const profile = join(home, '.profile')
  symlinkSync(join(home, 'missing-profile'), profile)
  const environment = { HOME: home, SHELL: '/bin/bash', BOTTEGA_STATE_HOME: join(root, 'state') }

  await expect(applyClaudeSignin(PLATFORM_SLUG, environment)).rejects.toThrow(
    `${profile} is a dangling symlink; fix or remove the link, then re-run ${PLATFORM_SLUG} machine setup apply`,
  )
  expect(lstatSync(profile).isSymbolicLink()).toBe(true)
})

test('inspection rejects a bashrc-only installation when profile exists', async () => {
  const root = temporaryRoot()
  const home = join(root, 'home')
  mkdirSync(home)
  writeFileSync(join(home, '.bashrc'), '')
  writeFileSync(join(home, '.profile'), 'profile setup\n')
  const environment = { HOME: home, SHELL: '/bin/bash', BOTTEGA_STATE_HOME: join(root, 'state') }
  await applyClaudeSignin(PLATFORM_SLUG, environment)
  writeFileSync(join(home, '.profile'), 'profile setup\n')

  expect(await inspectClaudeSigninInstallation(PLATFORM_SLUG, environment)).toBe('drifted')
})

test('bash login resolves claude to the shim after an Ubuntu-style profile finishes', async () => {
  const bash = Bun.which('bash')!
  const root = temporaryRoot()
  const home = join(root, 'home')
  const realBin = join(home, '.local', 'bin')
  mkdirSync(realBin, { recursive: true })
  writeFileSync(join(realBin, 'claude'), '#!/bin/sh\nexit 0\n')
  chmodSync(join(realBin, 'claude'), 0o755)
  writeFileSync(join(home, '.bashrc'), 'export BASHRC_LOADED=yes\n')
  writeFileSync(
    join(home, '.profile'),
    '[ -f "$HOME/.bashrc" ] && . "$HOME/.bashrc"\nPATH="$HOME/.local/bin:$PATH"\nexport PATH\n',
  )
  const environment = { HOME: home, SHELL: bash, BOTTEGA_STATE_HOME: join(root, 'state') }
  await applyClaudeSignin(PLATFORM_SLUG, environment)

  const result = Bun.spawnSync([bash, '-l', '-c', 'command -v claude'], {
    env: { HOME: home, PATH: '/usr/bin:/bin' },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  expect(result.exitCode).toBe(0)
  expect(result.stdout.toString().trim()).toBe(claudeSigninPaths(environment).shim)
})

test.each([
  'case $- in',
  'case "$-" in *i*) ;; *) return;; esac',
  '[ -z "$PS1" ] && return',
  '[[ -z ${PS1-} ]] && return 0',
  '[[ $- != *i* ]] && return',
  '[ "$-" != *"i"* ] && return;',
  '[[ $- == *i* ]] || return',
  '[ -n "$PS1" ] || return',
  'test -z "$PS1" && return',
])('recognises the interactive guard %p', (guard) => {
  expect(interactiveGuardOffset(`first\n${guard}\nlast\n`)).toBe('first\n'.length)
})

test.each([
  '# case $- in',
  '  # [ -z "$PS1" ] && return',
  'case $1 in',
  '[ -z "$PS1" ] && PS1=x',
  '[[ $- == *i* ]] && return',
  '[[ $- != *i* ]] || return',
  '  [ -z "$PS1" ] && return',
])('does not take %p for an interactive guard', (line) => {
  expect(interactiveGuardOffset(`${line}\n`)).toBeNull()
})

test('bashrc blocks follow the guard: added, replaced in place, dropped and removed', () => {
  const block = `${CLAUDE_SIGNIN_START}\n. "/state/env.sh"\n${CLAUDE_SIGNIN_END}`
  const early = `${CLAUDE_SIGNIN_EARLY_START}\n. "/state/env.sh"\n${CLAUDE_SIGNIN_EARLY_END}`
  const guard = '[ -z "$PS1" ] && return\n'
  const installed = installClaudeSigninBashrcBlocks(`above\n${guard}below\n`, block)
  expect(installed.text).toBe(`above\n${early}\n${guard}below\n${block}\n`)
  expect(installClaudeSigninBashrcBlocks(installed.text, block).changed).toBe(false)

  const stale = installed.text.replace(early, early.replace('/state/', '/old/'))
  expect(installClaudeSigninBashrcBlocks(stale, block).text).toBe(installed.text)

  const unguarded = installed.text.replace(guard, '')
  expect(installClaudeSigninBashrcBlocks(unguarded, block).text).toBe(`above\nbelow\n${block}\n`)

  expect(removeClaudeSigninBlock(installed.text).text).toBe(`above\n${guard}below\n\n`)
  expect(() =>
    installClaudeSigninBashrcBlocks(`${CLAUDE_SIGNIN_EARLY_START}\n${guard}`, block),
  ).toThrow(`repair ${CLAUDE_SIGNIN_EARLY_END}, then re-run ${PLATFORM_SLUG} machine setup apply`)
})

test('a guarded bashrc without the early block is drifted, and the early block is residue', async () => {
  const root = temporaryRoot()
  const home = join(root, 'home')
  mkdirSync(home)
  const bashrc = join(home, '.bashrc')
  writeFileSync(bashrc, '[[ $- != *i* ]] && return\n')
  const environment = {
    HOME: home,
    SHELL: '/bin/bash',
    BOTTEGA_CONFIG_HOME: join(root, 'config'),
    BOTTEGA_STATE_HOME: join(root, 'state'),
  }
  await applyClaudeSignin(PLATFORM_SLUG, environment)
  expect(await inspectClaudeSigninInstallation(PLATFORM_SLUG, environment)).toBe('installed')
  expect(readFileSync(join(home, '.profile'), 'utf8')).not.toContain(CLAUDE_SIGNIN_EARLY_START)

  const applied = readFileSync(bashrc, 'utf8')
  const early = applied.slice(0, applied.indexOf('[['))
  writeFileSync(bashrc, applied.slice(early.length))
  expect(await inspectClaudeSigninInstallation(PLATFORM_SLUG, environment)).toBe('drifted')

  await removeClaudeSignin(environment)
  writeFileSync(bashrc, early)
  expect((await gatherClaudeSigninPlanFact([], environment)).residue).toBe(true)
})

test('an ssh command, a login shell and an interactive shell resolve the shim', async () => {
  const bash = Bun.which('bash')!
  const root = temporaryRoot()
  const home = join(root, 'home')
  const realBin = join(home, '.local', 'bin')
  mkdirSync(realBin, { recursive: true })
  writeFileSync(join(realBin, 'claude'), '#!/bin/sh\nexit 0\n')
  chmodSync(join(realBin, 'claude'), 0o755)
  writeFileSync(
    join(home, '.bashrc'),
    'export PATH="$HOME/.local/bin:$PATH"\ncase $- in\n    *i*) ;;\n      *) return;;\nesac\nPATH="$HOME/.local/bin:$PATH"\n',
  )
  writeFileSync(join(home, '.profile'), '. "$HOME/.bashrc"\nPATH="$HOME/.local/bin:$PATH"\n')
  const environment = { HOME: home, SHELL: bash, BOTTEGA_STATE_HOME: join(root, 'state') }
  await applyClaudeSignin(PLATFORM_SLUG, environment)

  for (const args of [
    ['-c', 'source ~/.bashrc; type -p claude'],
    ['-l', '-c', 'type -p claude'],
    ['-i', '-c', 'type -p claude'],
  ]) {
    const result = Bun.spawnSync([bash, ...args], {
      env: { HOME: home, PATH: '/usr/bin:/bin' },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    expect(result.stdout.toString().trim()).toBe(claudeSigninPaths(environment).shim)
  }
})

test('apply refuses a missing token with the credential set remedy', async () => {
  await expect(applyClaudeSignin(null, { HOME: temporaryRoot() })).rejects.toThrow(
    `${PLATFORM_SLUG} config set claude-code/oauth/token --account --reach all --type token`,
  )
})

test('apply refuses a failed token probe with the retry remedy', async () => {
  await expect(
    applyClaudeSignin(null, { HOME: temporaryRoot() }, 'record service unavailable'),
  ).rejects.toThrow(
    `could not check claude-code/oauth/token: record service unavailable; retry ${PLATFORM_SLUG} machine setup apply`,
  )
})

test('apply refuses a missing named token with its exact account-scope remedy', async () => {
  await expect(
    applyClaudeSignin(null, { HOME: temporaryRoot() }, null, 'personal', false),
  ).rejects.toThrow(
    `claude-code/personal/token is not stored; machine.claude_token names personal; store it with ${PLATFORM_SLUG} config set claude-code/personal/token --account --reach all --type token`,
  )
})

test('apply reports a failed named-token probe as retryable, not as a missing token', async () => {
  await expect(
    applyClaudeSignin(
      null,
      { HOME: temporaryRoot() },
      'record service unavailable',
      'personal',
      false,
    ),
  ).rejects.toThrow(
    `could not check claude-code/personal/token: record service unavailable; retry ${PLATFORM_SLUG} machine setup apply`,
  )
})

test('plan fact is off by default and selects the platform before another project', async () => {
  const root = temporaryRoot()
  const environment = { HOME: join(root, 'home'), BOTTEGA_CONFIG_HOME: join(root, 'config') }
  mkdirSync(environment.HOME)
  expect(await gatherClaudeSigninPlanFact([], environment)).toEqual({
    enabled: false,
    project: null,
    token: null,
    tokenResolved: null,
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
    token: null,
    tokenResolved: null,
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
    token: null,
    tokenResolved: null,
    probeError: 'first probe failed',
    residue: false,
  })
})

test('named token enables the wrapper and probes without a project', async () => {
  const root = temporaryRoot()
  const environment = {
    HOME: join(root, 'home'),
    BOTTEGA_CONFIG_HOME: join(root, 'config'),
    BOTTEGA_STATE_HOME: join(root, 'state'),
  }
  mkdirSync(environment.HOME)
  setMachineValue('machine.claude_token', 'personal', environment)
  let observed: unknown
  expect(
    await gatherClaudeSigninPlanFact([], environment, async (path, project) => {
      observed = { path, project }
      return { state: 'resolved', value: 'not-exposed' }
    }),
  ).toEqual({
    enabled: true,
    project: null,
    token: 'personal',
    tokenResolved: true,
    probeError: null,
    residue: false,
  })
  expect(observed).toEqual({ path: 'claude-code/personal/token', project: null })
})

test('named installation inspection rejects a different token name or project mode', async () => {
  const root = temporaryRoot()
  const home = join(root, 'home')
  mkdirSync(home)
  const environment = { HOME: home, SHELL: '/bin/zsh', BOTTEGA_STATE_HOME: join(root, 'state') }
  await applyClaudeSignin(null, environment, null, 'personal', true)
  expect(await inspectClaudeSigninInstallation(null, environment, 'personal')).toBe('installed')
  expect(await inspectClaudeSigninInstallation(null, environment, 'starship')).toBe('drifted')
  expect(await inspectClaudeSigninInstallation(PLATFORM_SLUG, environment)).toBe('drifted')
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
    token: null,
    tokenResolved: null,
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
  expect(
    kinds({
      enabled: false,
      project: null,
      token: null,
      tokenResolved: null,
      probeError: null,
      residue: false,
    }),
  ).not.toContain('install-claude-signin')
  expect(
    kinds({
      enabled: true,
      project: null,
      token: null,
      tokenResolved: null,
      probeError: 'probe failed',
      residue: false,
    }),
  ).toContain('install-claude-signin')
  expect(
    planSetupActions(
      plan({
        enabled: true,
        project: null,
        token: null,
        tokenResolved: null,
        probeError: 'probe failed',
        residue: false,
      }),
      {},
    ),
  ).toContainEqual({
    kind: 'install-claude-signin',
    project: null,
    token: null,
    tokenResolved: null,
    probeError: 'probe failed',
  })
  expect(
    kinds({
      enabled: false,
      project: null,
      token: null,
      tokenResolved: null,
      probeError: null,
      residue: true,
    }),
  ).toContain('remove-claude-signin')
})

function shimFixture(token: string | null = null): {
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
    project: token ? null : PLATFORM_SLUG,
    token,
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
${token ? configVariable(`claude-code/${token}/token`) : CLAUDE_OAUTH_ENV_NAME}=fixture-token; export ${token ? configVariable(`claude-code/${token}/token`) : CLAUDE_OAUTH_ENV_NAME}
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

  test('a named token wins over a stored login and has no project selector', () => {
    const fixture = shimFixture('personal')
    expect(readFileSync(fixture.shim, 'utf8')).toContain(
      'config run --path claude-code/personal/token --',
    )
    expect(readFileSync(fixture.shim, 'utf8')).toContain(
      `export ${CLAUDE_OAUTH_ENV_NAME}="$CLAUDE_CODE_PERSONAL_TOKEN"`,
    )
    expect(readFileSync(fixture.shim, 'utf8')).not.toContain('--project')
    expect(fixture.run(['-p'], { FAKE_LOGIN: 'yes' }).exitCode).toBe(0)
    expect(readFileSync(fixture.log, 'utf8')).toBe('-p|fixture-token|unset|unset|unset\n')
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

test('an early block stranded below a newer guard moves above it', () => {
  const block = `${CLAUDE_SIGNIN_START}\n. "/state/env.sh"\n${CLAUDE_SIGNIN_END}`
  const guard = 'case $- in\n  *i*) ;;\n  *) return;;\nesac\n'
  const installed = installClaudeSigninBashrcBlocks(guard, block).text
  const stranded = `[ -z "$PS1" ] && return\n${installed}`
  const moved = installClaudeSigninBashrcBlocks(stranded, block)
  expect(moved.changed).toBe(true)
  expect(moved.text.indexOf(CLAUDE_SIGNIN_EARLY_START)).toBe(0)
  expect(installClaudeSigninBashrcBlocks(moved.text, block).changed).toBe(false)
})
