import { readFileSync, realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { COMMIT_LOG_ARGS, commitFindings } from '../../../shared/attribution-markers.ts'
import { startBoundedSync } from '../../../shared/bounded-process.ts'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { gitToplevel } from '../../../shared/git.ts'
import { installationIdentity } from '../../../shared/install-root.ts'
import { refusal as refusalValue } from '../../../shared/refusal.ts'
import { flagValue } from '../cli/args.ts'
import {
  type GitHubTokenEnvironment,
  githubTokenEnvironmentForRepository,
} from '../config/github-token.ts'
import { GATE_FACTS_ENV, parseGateFacts, projectAtGateFacts } from '../gate/gate-facts.ts'
import { type Project, projectAt, projectByName } from '../project/projects.ts'
import { RefusalError } from '../refusal-error.ts'
import {
  formatAttributionFinding,
  type SourcedAttributionFinding,
  sourcedAttributionFindings,
  stampedIdentityFindings,
} from './check-attribution.ts'
import {
  commentTaskKeyRefusal,
  DEFAULT_COMMENT_HISTORY_PHRASES,
  formatCommentFinding,
} from './check-comments.ts'
import { formatSpellingFinding, spellingFindings, typosVersionRefusal } from './check-spelling.ts'

type Presentation = {
  log(value: string): void
  setExitCode(code: number): void
  stdinText(): Promise<string>
  stdinIsTTY(): boolean | undefined
  cwd(): string
}

function selectedProject(argv: string[], cwd: string): Project {
  const name = flagValue(argv, 'project')
  const snapshot = process.env[GATE_FACTS_ENV]
  const facts = snapshot ? parseGateFacts(readFileSync(snapshot, 'utf8')) : null
  const project = facts
    ? name
      ? (facts.projects.find((candidate) => candidate.name === name) ?? null)
      : projectAtGateFacts(cwd, facts)
    : name
      ? projectByName(name)
      : projectAt(cwd)
  if (!project) {
    throw new Error(
      name
        ? `no project "${name}"`
        : `no registered project contains ${cwd}; pass --project <name>`,
    )
  }
  return project
}

function checkout(project: Project, explicitProject: boolean, cwd: string): string {
  const root = gitToplevel(cwd)
  if (explicitProject) {
    if (!root) return project.path
    const actual = realpathSync(root)
    const registered = realpathSync(project.path)
    if (actual !== registered && !actual.startsWith(`${registered}/`)) return project.path
  }
  if (!root) {
    throw new RefusalError(
      refusalValue('check.not-a-git-checkout', `refusing ${cwd}: not a git checkout`, {
        kind: 'edit',
        text: 'run the check from inside a git checkout of the project',
      }),
    )
  }
  return root
}

function typosVersion(binary: string): string | null {
  const result = startBoundedSync([binary, '--version'], { budget: 'process-table' })
  return result.exitCode === 0 ? result.stdout.toString().trim() : ''
}

function spellingCommand(argv: string[], presentation: Presentation): void {
  const cwd = presentation.cwd()
  const project = selectedProject(argv, cwd)
  const root = checkout(project, flagValue(argv, 'project') !== undefined, cwd)
  const binary = Bun.which('typos')
  const refusal = typosVersionRefusal(binary ? typosVersion(binary) : null, process.platform)
  if (refusal) throw new Error(refusal)

  const command = [binary!, '--format', 'json', '--locale', 'en-us']
  if (argv.includes('--fix')) command.push('--write-changes')
  command.push('.')
  const result = argv.includes('--fix')
    ? Bun.spawnSync(command, { cwd: root, stdout: 'pipe', stderr: 'pipe' })
    : startBoundedSync(command, { budget: 'process-table', cwd: root })
  let findings: ReturnType<typeof spellingFindings>
  try {
    findings = spellingFindings(result.stdout.toString())
  } catch (error) {
    throw new Error(
      `could not parse typos output: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  for (const finding of findings) presentation.log(formatSpellingFinding(finding))
  if (findings.length) {
    presentation.setExitCode(1)
    return
  }
  if (result.exitCode !== 0) {
    const detail = result.stderr.toString().trim()
    throw new Error(`typos failed with exit ${result.exitCode}${detail ? `: ${detail}` : ''}`)
  }
}

function spawnText(
  argv: string[],
  cwd: string,
  label: string,
  githubEnvironment: GitHubTokenEnvironment = {},
): string {
  const result = startBoundedSync(argv, {
    budget: 'process-table',
    cwd,
    env: { ...process.env, ...githubEnvironment },
  })
  if (result.exitCode !== 0) {
    const detail = result.stderr.toString().trim()
    throw new Error(`${label} failed with exit ${result.exitCode}${detail ? `: ${detail}` : ''}`)
  }
  return result.stdout.toString()
}

function rangeFindings(range: string, root: string): SourcedAttributionFinding[] {
  return commitFindings(
    spawnText(['git', 'log', ...COMMIT_LOG_ARGS, range], root, `git log ${range}`),
  )
}

function projectRangeFindings(project: Project, root: string, explicit?: string) {
  const trunk = project.settings.trunk?.trim()
  const range = explicit ?? (trunk ? `origin/${trunk}..HEAD` : null)
  if (!range) {
    throw new Error(
      `project ${project.name} has no trunk for the default range; pass --range <rev-range>`,
    )
  }
  return rangeFindings(range, root)
}

type AttributionMode =
  | { kind: 'message'; file: string }
  | { kind: 'pr'; value: string }
  | { kind: 'stdin' }
  | { kind: 'range'; value?: string }

function attributionMode(argv: string[], stdinIsTTY: boolean | undefined): AttributionMode {
  const message = flagValue(argv, 'message')
  const pr = flagValue(argv, 'pr')
  const rangeIndex = argv.indexOf('--range')
  const selected =
    Number(message !== undefined) + Number(pr !== undefined) + Number(rangeIndex >= 0)
  if (selected > 1) throw new Error('choose only one of --message, --range, or --pr')
  if (message !== undefined) return { kind: 'message', file: message }
  if (pr !== undefined) return { kind: 'pr', value: pr }
  if (rangeIndex < 0 && stdinIsTTY !== true) return { kind: 'stdin' }
  const value =
    rangeIndex >= 0 && argv[rangeIndex + 1] && !argv[rangeIndex + 1]!.startsWith('--')
      ? argv[rangeIndex + 1]
      : undefined
  return { kind: 'range', value }
}

async function attributionCommand(argv: string[], presentation: Presentation): Promise<void> {
  const cwd = presentation.cwd()
  const project = selectedProject(argv, cwd)
  const root = checkout(project, flagValue(argv, 'project') !== undefined, cwd)
  const mode = attributionMode(argv, presentation.stdinIsTTY())

  let findings: SourcedAttributionFinding[]
  if (mode.kind === 'message') {
    findings = [
      ...sourcedAttributionFindings('message', readFileSync(resolve(cwd, mode.file), 'utf8')),
      ...stampedIdentityFindings(root),
    ]
  } else if (mode.kind === 'pr') {
    const githubEnvironment = await githubTokenEnvironmentForRepository(root, project)
    const output = spawnText(
      ['gh', 'pr', 'view', mode.value, '--json', 'title,body'],
      root,
      `gh pr view ${mode.value}`,
      githubEnvironment,
    )
    const value = JSON.parse(output) as { title?: unknown; body?: unknown }
    if (typeof value.title !== 'string' || typeof value.body !== 'string') {
      throw new Error('gh pr view returned malformed title/body JSON')
    }
    findings = sourcedAttributionFindings('pr', `${value.title}\n${value.body}`)
  } else if (mode.kind === 'stdin') {
    const text = await presentation.stdinText()
    findings = text.length
      ? sourcedAttributionFindings('stdin', text)
      : projectRangeFindings(project, root)
  } else {
    findings = projectRangeFindings(project, root, mode.value)
  }

  for (const finding of findings) presentation.log(formatAttributionFinding(finding))
  if (findings.length) presentation.setExitCode(1)
}

function commentRules(project: Project, report: boolean) {
  const history = project.settings.checks?.commentHistory
  return {
    taskKeyPrefixes:
      report || project.settings.checks?.commentTaskKeys === true
        ? (project.settings.keyPrefixes ?? [])
        : [],
    historyPhrases:
      report || history === true
        ? DEFAULT_COMMENT_HISTORY_PHRASES
        : typeof history === 'object'
          ? history.phrases
          : [],
  }
}

async function commentsCommand(argv: string[], presentation: Presentation): Promise<void> {
  const cwd = presentation.cwd()
  const project = selectedProject(argv, cwd)
  const root = checkout(project, flagValue(argv, 'project') !== undefined, cwd)
  const report = argv.includes('--report')
  const refusal = commentTaskKeyRefusal(
    project.settings.checks?.commentTaskKeys === true && !report,
    project.name,
    project.settings.keyPrefixes,
  )
  if (refusal) throw new Error(refusal)
  let trackedCommentFindings: (
    root: string,
    rules: ReturnType<typeof commentRules>,
  ) => ReturnType<typeof import('./check-comments.ts').commentFindings>
  try {
    ;({ trackedCommentFindings } = await import('./check-comment-extraction.ts'))
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    const { commentParserRemedy } = await import('./check-comment-parser-assets.ts')
    let installKind: 'checkout' | 'distribution' | null = null
    try {
      installKind = installationIdentity(import.meta.dir, process.env).kind
    } catch {}
    const remedy = commentParserRemedy(installKind, process.platform, process.arch, [
      'requested comment-language',
    ])
    throw new Error(`could not load the comment extraction adapter: ${detail}; ${remedy}`)
  }
  const findings = trackedCommentFindings(root, commentRules(project, report))
  for (const finding of findings) presentation.log(formatCommentFinding(finding))
  if (findings.length && !report) presentation.setExitCode(1)
}

type EnabledCheck = 'spelling' | 'attribution' | 'comments'

function projectEnabledChecks(project: Project): EnabledCheck[] {
  const enabled: EnabledCheck[] = []
  if (project.settings.checks?.spelling === true) enabled.push('spelling')
  if (project.settings.checks?.attribution === true) enabled.push('attribution')
  if (
    project.settings.checks?.commentTaskKeys === true ||
    project.settings.checks?.commentHistory === true ||
    typeof project.settings.checks?.commentHistory === 'object'
  ) {
    enabled.push('comments')
  }
  return enabled
}

async function enabledCheckFailed(
  name: EnabledCheck,
  common: string[],
  presentation: Presentation,
): Promise<boolean> {
  let failed = false
  const checkPresentation: Presentation = {
    ...presentation,
    setExitCode(code) {
      if (code !== 0) failed = true
    },
  }
  try {
    const checkArgv = [
      'check',
      name,
      ...common,
      ...(name === 'attribution' && !common.includes('--pr') ? ['--range'] : []),
    ]
    if (name === 'spelling') spellingCommand(checkArgv, checkPresentation)
    else if (name === 'attribution') await attributionCommand(checkArgv, checkPresentation)
    else await commentsCommand(checkArgv, checkPresentation)
  } catch (error) {
    presentation.log(error instanceof Error ? error.message : String(error))
    failed = true
  }
  return failed
}

async function enabledCommand(argv: string[], presentation: Presentation): Promise<void> {
  const project = selectedProject(argv, presentation.cwd())
  const pullRequest = argv.includes('--pr')
  const projectChecks = projectEnabledChecks(project)
  const enabled = pullRequest
    ? project.settings.checks?.attribution === true
      ? (['attribution'] as const)
      : []
    : projectChecks
  if (!enabled.length) {
    presentation.log(
      pullRequest && projectChecks.length
        ? `no pull-request checks enabled for ${project.name}; enabled tree checks (${projectChecks.join(', ')}) run without --pr`
        : `no checks enabled for ${project.name}`,
    )
    return
  }

  const common = argv.slice(1).filter((argument) => argument !== '--enabled')
  const failures: string[] = []
  for (const name of enabled) {
    if (await enabledCheckFailed(name, common, presentation)) failures.push(name)
  }
  for (const name of failures) presentation.log(`failed check: ${name}`)
  if (failures.length) presentation.setExitCode(1)
}

async function shapeCommand(argv: string[], presentation: Presentation): Promise<void> {
  const { checkShape } = await import('./check-shape.ts')
  const target = {
    message: flagValue(argv, 'message'),
    range: flagValue(argv, 'range'),
    pr: flagValue(argv, 'pr'),
  }
  presentation.setExitCode(await checkShape(target, presentation.cwd()))
}

export async function checkCommand(argv: string[], presentation: Presentation): Promise<void> {
  const kind = argv[1]
  if (argv.includes('--enabled')) {
    if (kind !== '--enabled') throw new Error('--enabled cannot be combined with a check name')
    await enabledCommand(argv, presentation)
  } else if (kind === 'spelling') spellingCommand(argv, presentation)
  else if (kind === 'attribution') await attributionCommand(argv, presentation)
  else if (kind === 'prose') {
    const { checkCommitMessageProse } = await import('./check-prose.ts')
    presentation.setExitCode(await checkCommitMessageProse(flagValue(argv, 'message')))
  } else if (kind === 'comments') await commentsCommand(argv, presentation)
  else if (kind === 'shape') await shapeCommand(argv, presentation)
  else
    throw new Error(
      `unknown: ${PLATFORM_SLUG} gate check. Try --enabled | spelling | attribution | prose | comments | shape`,
    )
}
