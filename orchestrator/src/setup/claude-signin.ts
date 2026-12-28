// concern: claude-signin
/** Renders and installs the opt-in interactive Claude Code sign-in shim. */

import {
  chmod,
  lstat,
  mkdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { configVariable } from '../../../shared/config-store.ts'
import { readMachineValue } from '../../../shared/machine-config.ts'
import { bottegaEntryArgv } from '../../../shared/self-spawn.ts'
import { resolveStatePaths } from '../../../shared/state-directory.ts'
import {
  CLAUDE_OAUTH_ENV_NAME,
  claudeOAuthCredentialSetCommand,
  claudeTokenChoice,
  namedClaudeTokenMissing,
} from '../agent/claude-oauth-token.ts'
import {
  type OptionalConfigResolution,
  runtimeOptionalConfigValue,
} from '../config-store/runtime.ts'
import type { Project } from '../project/projects.ts'

export const CLAUDE_SIGNIN_START = `# >>> ${PLATFORM_SLUG} claude wrapper >>>`
export const CLAUDE_SIGNIN_END = `# <<< ${PLATFORM_SLUG} claude wrapper <<<`
const nonInteractiveMarker = (marker: string): string =>
  marker.replace('claude wrapper', 'claude wrapper for non-interactive shells')
export const CLAUDE_SIGNIN_EARLY_START = nonInteractiveMarker(CLAUDE_SIGNIN_START)
export const CLAUDE_SIGNIN_EARLY_END = nonInteractiveMarker(CLAUDE_SIGNIN_END)

export type ClaudeSigninPlanFact = {
  enabled: boolean
  project: string | null
  token: string | null
  tokenResolved: boolean | null
  probeError: string | null
  residue: boolean
}

export type ClaudeSigninPaths = {
  root: string
  binDirectory: string
  shim: string
  environmentFile: string
}

export type ClaudeSigninRendered = { shim: string; environment: string; block: string }

export type ManagedBlockEdit = { text: string; changed: boolean }
export type ClaudeSigninInstallationState = 'installed' | 'missing' | 'drifted'
type OptionalCredentialResolver = (
  path: string,
  project?: Project | null,
) => Promise<OptionalConfigResolution>

async function gatherNamedClaudeSigninPlanFact(
  name: string,
  path: string,
  residue: boolean,
  resolver: OptionalCredentialResolver,
): Promise<ClaudeSigninPlanFact> {
  try {
    const tokenResolved = (await resolver(path, null)).state === 'resolved'
    return {
      enabled: true,
      project: null,
      token: name,
      tokenResolved,
      probeError: null,
      residue,
    }
  } catch (error) {
    return {
      enabled: true,
      project: null,
      token: name,
      tokenResolved: false,
      probeError: error instanceof Error ? error.message : String(error),
      residue,
    }
  }
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`
}

export function claudeSigninPaths(
  environment: Record<string, string | undefined> = process.env,
): ClaudeSigninPaths {
  const root = join(resolveStatePaths(environment).orchestratorDirectory, 'claude-signin')
  const binDirectory = join(root, 'bin')
  return {
    root,
    binDirectory,
    shim: join(binDirectory, 'claude'),
    environmentFile: join(root, 'env.sh'),
  }
}

export function renderClaudeSignin(input: {
  bottegaBin: string
  project: string | null
  token?: string | null
  binDirectory: string
  environmentFile: string
}): ClaudeSigninRendered {
  const bin = shellQuote(input.binDirectory)
  const platformBin = shellQuote(input.bottegaBin)
  const environmentFile = input.environmentFile.replaceAll('\\', '\\\\').replaceAll('"', '\\"')
  const choice = claudeTokenChoice(input.token ?? '')
  if (choice.kind === 'project' && !input.project)
    throw new Error('project is required to render the project Claude token wrapper')
  const loginPreference =
    choice.kind === 'project'
      ? `unset ${CLAUDE_OAUTH_ENV_NAME}
if "$real_claude" auth status >/dev/null 2>&1; then
  exec "$real_claude" "$@"
fi

`
      : ''
  const configExecution =
    choice.kind === 'named'
      ? `exec ${platformBin} config run --path ${choice.path} -- sh -c ${shellQuote(
          `export ${CLAUDE_OAUTH_ENV_NAME}="$${configVariable(choice.path)}"; unset ${configVariable(choice.path)}; exec "$@"`,
        )} sh "$real_claude" "$@"`
      : `exec ${platformBin} config run --project ${shellQuote(input.project!)} --path ${choice.path} -- "$real_claude" "$@"`
  return {
    environment: `# Managed by ${PLATFORM_SLUG} machine setup.
_bottega_path_input=\${PATH-}
_bottega_path_rest=$_bottega_path_input
_bottega_path_kept=
_bottega_path_has_kept=no
while :; do
  case $_bottega_path_rest in
    *:*) _bottega_path_entry=\${_bottega_path_rest%%:*}; _bottega_path_rest=\${_bottega_path_rest#*:}; _bottega_path_more=yes ;;
    *) _bottega_path_entry=$_bottega_path_rest; _bottega_path_rest=; _bottega_path_more=no ;;
  esac
  if [ "$_bottega_path_entry" != ${bin} ]; then
    if [ "$_bottega_path_has_kept" = yes ]; then
      _bottega_path_kept="$_bottega_path_kept:$_bottega_path_entry"
    else
      _bottega_path_kept=$_bottega_path_entry
      _bottega_path_has_kept=yes
    fi
  fi
  [ "$_bottega_path_more" = yes ] || break
done
PATH=${bin}
if [ -n "$_bottega_path_input" ] && [ "$_bottega_path_has_kept" = yes ]; then
  PATH="$PATH:$_bottega_path_kept"
fi
export PATH
unset _bottega_path_input _bottega_path_rest _bottega_path_kept _bottega_path_has_kept
unset _bottega_path_entry _bottega_path_more
`,
    block: `${CLAUDE_SIGNIN_START}\n. "${environmentFile}"\n${CLAUDE_SIGNIN_END}`,
    shim: `#!/bin/sh
unset ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN

self_dir=$(CDPATH= cd -P "$(dirname "$0")" 2>/dev/null && pwd -P)
real_claude=
old_ifs=$IFS
IFS=:
for directory in \${PATH-}; do
  [ -n "$directory" ] || directory=.
  [ -x "$directory/claude" ] || continue
  candidate_dir=$(CDPATH= cd -P "$directory" 2>/dev/null && pwd -P) || continue
  [ "$candidate_dir" = "$self_dir" ] && continue
  real_claude="$candidate_dir/claude"
  break
done
IFS=$old_ifs

if [ -z "$real_claude" ]; then
  echo "claude is not installed; install Claude Code" >&2
  exit 127
fi

if [ "\${BOTTEGA_DEPTH+x}" = x ] || [ "\${${CLAUDE_OAUTH_ENV_NAME}+x}" = x ]; then
  exec "$real_claude" "$@"
fi

if [ "\${1-}" = auth ]; then
  unset ${CLAUDE_OAUTH_ENV_NAME}
  exec "$real_claude" "$@"
fi

${loginPreference}${configExecution}
`,
  }
}

function managedBlockRange(
  text: string,
  startMarker: string,
  endMarker: string,
): { start: number; end: number } | null {
  const start = text.indexOf(startMarker)
  if (start === -1) return null
  const markerEnd = text.indexOf(endMarker, start + startMarker.length)
  if (markerEnd === -1) {
    throw new Error(
      `claude wrapper block is incomplete; repair ${endMarker}, then re-run ${PLATFORM_SLUG} machine setup apply`,
    )
  }
  return { start, end: markerEnd + endMarker.length }
}

export function installClaudeSigninBlock(text: string, block: string): ManagedBlockEdit {
  const range = managedBlockRange(text, CLAUDE_SIGNIN_START, CLAUDE_SIGNIN_END)
  const next = range
    ? `${text.slice(0, range.start)}${block}${text.slice(range.end)}`
    : `${text}${text.length > 0 && !text.endsWith('\n') ? '\n' : ''}${block}\n`
  return { text: next, changed: next !== text }
}

const SHELL_FLAGS = String.raw`["']?\$(?:-|\{-\})["']?`
const SHELL_PROMPT = String.raw`["']?\$(?:PS1|\{PS1(?::?-)?\})["']?`
const INTERACTIVE_PATTERN = String.raw`["']?\*["']?i["']?\*["']?`
const TEST_OPEN = String.raw`(?:\[\[?|test)[ \t]+`
const TEST_CLOSE = String.raw`(?:[ \t]+\]\]?)?[ \t]*`
const RETURNS = String.raw`[ \t]*return(?![\w-])`
const INTERACTIVE_GUARD = new RegExp(
  `^[ \\t]*(?:${[
    String.raw`case[ \t]+${SHELL_FLAGS}[ \t]+in(?![\w-])`,
    String.raw`${TEST_OPEN}(?:-z[ \t]+${SHELL_PROMPT}|${SHELL_FLAGS}[ \t]+!=[ \t]+${INTERACTIVE_PATTERN})${TEST_CLOSE}&&${RETURNS}`,
    String.raw`${TEST_OPEN}(?:-n[ \t]+${SHELL_PROMPT}|${SHELL_FLAGS}[ \t]+==?[ \t]+${INTERACTIVE_PATTERN})${TEST_CLOSE}\|\|${RETURNS}`,
  ].join('|')})`,
  'm',
)

/** Offset of the first line that returns early from a non-interactive shell. */
export function interactiveGuardOffset(text: string): number | null {
  return INTERACTIVE_GUARD.exec(text)?.index ?? null
}

function removeEarlyBlock(text: string): string {
  const range = managedBlockRange(text, CLAUDE_SIGNIN_EARLY_START, CLAUDE_SIGNIN_EARLY_END)
  if (!range) return text
  const end = text[range.end] === '\n' ? range.end + 1 : range.end
  return `${text.slice(0, range.start)}${text.slice(end)}`
}

function installEarlyBlock(text: string, block: string): string {
  const early = block
    .replace(CLAUDE_SIGNIN_START, CLAUDE_SIGNIN_EARLY_START)
    .replace(CLAUDE_SIGNIN_END, CLAUDE_SIGNIN_EARLY_END)
  const range = managedBlockRange(text, CLAUDE_SIGNIN_EARLY_START, CLAUDE_SIGNIN_EARLY_END)
  const guard = interactiveGuardOffset(text)
  if (guard === null) return removeEarlyBlock(text)
  if (range) return `${text.slice(0, range.start)}${early}${text.slice(range.end)}`
  return `${text.slice(0, guard)}${early}\n${text.slice(guard)}`
}

/** A .bashrc also needs the block above its guard, where an ssh command still reads it. */
export function installClaudeSigninBashrcBlocks(text: string, block: string): ManagedBlockEdit {
  const next = installEarlyBlock(installClaudeSigninBlock(text, block).text, block)
  return { text: next, changed: next !== text }
}

function installSigninFileBlocks(path: string, text: string, block: string): ManagedBlockEdit {
  return basename(path) === '.bashrc'
    ? installClaudeSigninBashrcBlocks(text, block)
    : installClaudeSigninBlock(text, block)
}

export function removeClaudeSigninBlock(text: string): ManagedBlockEdit {
  const withoutEarly = removeEarlyBlock(text)
  const range = managedBlockRange(withoutEarly, CLAUDE_SIGNIN_START, CLAUDE_SIGNIN_END)
  const next = range
    ? `${withoutEarly.slice(0, range.start)}${withoutEarly.slice(range.end)}`
    : withoutEarly
  return { text: next, changed: next !== text }
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

async function readIfPresent(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

async function existsOrUninspectable(path: string): Promise<boolean> {
  try {
    return await exists(path)
  } catch {
    return true
  }
}

async function rcHasResidueOrIsUninspectable(path: string): Promise<boolean> {
  try {
    const text = await readIfPresent(path)
    if (text === null) return false
    return text.includes(CLAUDE_SIGNIN_START) || text.includes(CLAUDE_SIGNIN_EARLY_START)
  } catch {
    return true
  }
}

function rcCandidates(home: string): string[] {
  return [join(home, '.bashrc'), join(home, '.zshrc')]
}

function loginProfileCandidates(home: string): string[] {
  return [join(home, '.bash_profile'), join(home, '.bash_login'), join(home, '.profile')]
}

function ownedShellFiles(home: string): string[] {
  return [...rcCandidates(home), ...loginProfileCandidates(home)]
}

function isBashShell(shell: string | undefined): boolean {
  return basename(shell ?? '') === 'bash'
}

async function selectedLoginProfile(
  home: string,
  shell: string | undefined,
): Promise<string | null> {
  if (!isBashShell(shell)) return null
  for (const path of loginProfileCandidates(home)) if (await exists(path)) return path
  return join(home, '.profile')
}

async function hasClaudeSigninResidue(
  environment: Record<string, string | undefined>,
): Promise<boolean> {
  const paths = claudeSigninPaths(environment)
  if (
    (await existsOrUninspectable(paths.shim)) ||
    (await existsOrUninspectable(paths.environmentFile))
  ) {
    return true
  }
  const home = environment.HOME
  if (!home) return false
  for (const rc of ownedShellFiles(home)) {
    if (await rcHasResidueOrIsUninspectable(rc)) return true
  }
  return false
}

async function selectedRcFiles(home: string, shell: string | undefined): Promise<string[]> {
  const existing = []
  for (const path of rcCandidates(home)) if (await exists(path)) existing.push(path)
  if (existing.length > 0) return existing
  return [join(home, isBashShell(shell) ? '.bashrc' : '.zshrc')]
}

async function selectedSigninFiles(home: string, shell: string | undefined): Promise<string[]> {
  const files = await selectedRcFiles(home, shell)
  const loginProfile = await selectedLoginProfile(home, shell)
  return loginProfile ? [...files, loginProfile] : files
}

async function atomicWrite(path: string, content: string, mode: number): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const temporary = join(dirname(path), `.${basename(path)}.${process.pid}.tmp`)
  await writeFile(temporary, content, { encoding: 'utf8', mode })
  await chmod(temporary, mode)
  await rename(temporary, path)
}

async function updateRc(path: string, edit: (text: string) => ManagedBlockEdit): Promise<boolean> {
  const pathStat = await lstat(path).catch((error) => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  })
  let writePath = path
  if (pathStat?.isSymbolicLink()) {
    try {
      writePath = await realpath(path)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new Error(
          `${path} is a dangling symlink; fix or remove the link, then re-run ${PLATFORM_SLUG} machine setup apply`,
        )
      }
      throw error
    }
  }
  const current = (await readIfPresent(writePath)) ?? ''
  const next = edit(current)
  if (!next.changed) return false
  const currentMode = (await stat(writePath).catch(() => null))?.mode
  await atomicWrite(writePath, next.text, currentMode === undefined ? 0o600 : currentMode & 0o777)
  return true
}

export async function applyClaudeSignin(
  project: string | null,
  environment: Record<string, string | undefined> = process.env,
  probeError: string | null = null,
  token: string | null = null,
  tokenResolved: boolean | null = null,
): Promise<{ status: 'applied' | 'unchanged'; message: string | null }> {
  const choice = claudeTokenChoice(token ?? '')
  if (probeError) {
    throw new Error(
      `could not check ${choice.path}: ${probeError}; retry ${PLATFORM_SLUG} machine setup apply`,
    )
  }
  if (choice.kind === 'named' && tokenResolved !== true)
    throw new Error(namedClaudeTokenMissing(choice.name))
  if (choice.kind === 'project' && !project) throw new Error(claudeOAuthCredentialSetCommand())
  const home = environment.HOME
  if (!home)
    throw new Error(`HOME is unset; set HOME, then re-run ${PLATFORM_SLUG} machine setup apply`)
  const paths = claudeSigninPaths(environment)
  const bottegaBin = bottegaEntryArgv(PLATFORM_SLUG)[0]!
  const rendered = renderClaudeSignin({
    bottegaBin,
    project,
    token,
    binDirectory: paths.binDirectory,
    environmentFile: paths.environmentFile,
  })
  let changed = false
  if ((await readIfPresent(paths.shim)) !== rendered.shim) {
    await atomicWrite(paths.shim, rendered.shim, 0o755)
    changed = true
  } else if (((await stat(paths.shim)).mode & 0o111) === 0) {
    await chmod(paths.shim, 0o755)
    changed = true
  }
  if ((await readIfPresent(paths.environmentFile)) !== rendered.environment) {
    await atomicWrite(paths.environmentFile, rendered.environment, 0o600)
    changed = true
  }
  for (const rc of await selectedSigninFiles(home, environment.SHELL)) {
    if (await updateRc(rc, (text) => installSigninFileBlocks(rc, text, rendered.block)))
      changed = true
  }
  return { status: changed ? 'applied' : 'unchanged', message: null }
}

export async function removeClaudeSignin(
  environment: Record<string, string | undefined> = process.env,
): Promise<{ status: 'applied' | 'unchanged'; message: string | null }> {
  const home = environment.HOME
  if (!home)
    throw new Error(`HOME is unset; set HOME, then re-run ${PLATFORM_SLUG} machine setup apply`)
  let changed = false
  for (const rc of ownedShellFiles(home))
    if (await updateRc(rc, removeClaudeSigninBlock)) changed = true
  const root = claudeSigninPaths(environment).root
  if (await exists(root)) {
    await rm(root, { recursive: true })
    changed = true
  }
  return { status: changed ? 'applied' : 'unchanged', message: null }
}

export async function inspectClaudeSigninInstallation(
  project: string | null,
  environment: Record<string, string | undefined> = process.env,
  token: string | null = null,
): Promise<ClaudeSigninInstallationState> {
  try {
    const home = environment.HOME
    if (!home) return 'missing'
    const paths = claudeSigninPaths(environment)
    const shim = await readIfPresent(paths.shim)
    const environmentFile = await readIfPresent(paths.environmentFile)
    const rcFiles = await selectedSigninFiles(home, environment.SHELL)
    const rcTexts = await Promise.all(rcFiles.map(readIfPresent))
    if (shim === null || environmentFile === null || rcTexts.some((text) => text === null)) {
      return 'missing'
    }
    const choice = claudeTokenChoice(token ?? '')
    const renderedProject =
      choice.kind === 'project'
        ? (project ?? shim.match(/--project\s+'((?:[^']|'"'"')+)'\s+--path/)?.[1] ?? null)
        : null
    if (choice.kind === 'project' && !renderedProject) return 'drifted'
    const rendered = renderClaudeSignin({
      bottegaBin: bottegaEntryArgv(PLATFORM_SLUG)[0]!,
      project: renderedProject?.replaceAll(`'"'"'`, "'") ?? null,
      token,
      binDirectory: paths.binDirectory,
      environmentFile: paths.environmentFile,
    })
    const shimExecutable = ((await stat(paths.shim)).mode & 0o111) !== 0
    const blocksMatch = rcFiles.every((path, index) => {
      const text = rcTexts[index]
      return (
        typeof text === 'string' && !installSigninFileBlocks(path, text, rendered.block).changed
      )
    })
    return shim === rendered.shim &&
      environmentFile === rendered.environment &&
      shimExecutable &&
      blocksMatch
      ? 'installed'
      : 'drifted'
  } catch {
    return 'drifted'
  }
}

export async function gatherClaudeSigninPlanFact(
  projects: readonly Project[],
  environment: Record<string, string | undefined> = process.env,
  resolver: OptionalCredentialResolver = (path, project) =>
    runtimeOptionalConfigValue(path, { project: project?.name }),
): Promise<ClaudeSigninPlanFact> {
  const choice = claudeTokenChoice(readMachineValue('machine.claude_token', environment))
  const enabled =
    choice.kind === 'named' || readMachineValue('machine.claude_token_signin', environment) === 'on'
  const residue = await hasClaudeSigninResidue(environment)
  if (!enabled)
    return {
      enabled,
      project: null,
      token: null,
      tokenResolved: null,
      probeError: null,
      residue,
    }
  if (choice.kind === 'named')
    return gatherNamedClaudeSigninPlanFact(choice.name, choice.path, residue, resolver)
  const preferred = projects.find((project) => project.name === PLATFORM_SLUG)
  const ordered = preferred
    ? [preferred, ...projects.filter((project) => project !== preferred)]
    : [...projects]
  let probeError: string | null = null
  for (const project of ordered) {
    try {
      if ((await resolver(choice.path, project)).state === 'resolved') {
        return {
          enabled,
          project: project.name,
          token: null,
          tokenResolved: null,
          probeError: null,
          residue,
        }
      }
    } catch (error) {
      probeError ??= error instanceof Error ? error.message : String(error)
    }
  }
  return {
    enabled,
    project: null,
    token: null,
    tokenResolved: null,
    probeError,
    residue,
  }
}
