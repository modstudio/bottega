// concern: cli
/** Registers the pull-request admission wrapper and its read-only pre-push check. */

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { type Command, Option } from 'commander'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { requestedSpace } from '../../../shared/command-space.ts'
import { commitWritingGuide } from '../../../shared/commit-shape.ts'
import { githubRepository } from '../../../shared/github-repository.ts'
import { renderOverrideEntry } from '../../../shared/override-vocabulary.ts'
import { shellQuote } from '../../../shared/shell-quote.ts'
import type { writableDb } from '../database/db.ts'
import type { createPullRequest } from '../pull-request/pr-admission.ts'
import type { PullRequestCiCounts } from '../pull-request/pr-ci-record.ts'
import { POST_LANDING_REPORTED_EXIT_CODE } from '../pull-request/pr-landed-exit-codes.ts'
import type { runPullRequestPostLanding } from '../pull-request/pr-post-landing.ts'
import {
  POST_LANDING_FLAG,
  type PullRequestPostLandingPayload,
} from '../pull-request/pr-post-landing-payload.ts'
import { checkCommandProjectSpace } from '../record/record-command-space.ts'
import { addRemovedFlags, refuseRemovedFlags } from './removed-flags.ts'
import { addRemovedPrCommands } from './removed-pr-commands.ts'
import { log } from './support.ts'

export const PR_CREATE_OPTIONS = [
  { flags: '--cwd <tree>', description: 'verify and create from this worktree' },
] as const

export const PR_MERGE_OPTIONS = [
  { flags: '--cwd <tree>', description: 'verify and merge from this worktree' },
  {
    flags: '--release-required',
    description: 'release every rung required by the merged paths',
  },
  { flags: '--depth <rung>', description: 'bound the production release reach through this rung' },
] as const

export function addPullRequestOptions(
  command: Command,
  options: readonly { flags: string; description: string }[],
): Command {
  for (const option of options) command.option(option.flags, option.description)
  return command
}

/** Declares the create options, plus the removed flags hidden so their use is refused by name. */
export function addPullRequestCreateOptions(command: Command): Command {
  addPullRequestOptions(command, PR_CREATE_OPTIONS)
  return addRemovedFlags(command, 'pr create')
}

const forbiddenGithubFlag = (value: string): string | null => {
  const long = ['--head', '--base', '--repo', '--web', '--dry-run', '--recover', '--json']
  const matchedLong = long.find((flag) => value === flag || value.startsWith(`${flag}=`))
  if (matchedLong) return matchedLong
  const short = ['-H', '-B', '-R', '-w']
  return short.find((flag) => value === flag || value.startsWith(flag)) ?? null
}

export function validateGithubArguments(args: readonly string[]): void {
  const forbidden = args.map(forbiddenGithubFlag).find((flag) => flag !== null)
  if (forbidden) {
    throw new Error(
      `${PLATFORM_SLUG} pr create refuses ${forbidden}; it admits the checked-out head into the registered landing branch and owns pull-request output`,
    )
  }
}

export function pullRequestCiCommandOutcome(result: {
  prNumber: number
  complete: boolean
  counts: PullRequestCiCounts
  error?: string
}): { output: string | null; error: string | null; exitCode: number } {
  if (!result.complete) {
    return { output: null, error: result.error ?? 'CI recording incomplete', exitCode: 1 }
  }
  return {
    output: `PR #${result.prNumber}: ${result.counts.ciRuns} CI runs, ${result.counts.reruns} reruns, ${result.counts.flakeAttributedReruns} flake-attributed reruns`,
    error: null,
    exitCode: 0,
  }
}

function githubValue(args: string[], long: string, short: string): string | undefined {
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index]!
    if (argument === long || argument === short) return args[index + 1]
    if (argument.startsWith(`${long}=`)) return argument.slice(long.length + 1)
  }
  return undefined
}

export function githubArgsWithStdinBody(args: readonly string[], body: string): string[] {
  const rewritten: string[] = []
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index]!
    if ((argument === '--body-file' || argument === '-F') && args[index + 1] === '-') {
      rewritten.push('--body', body)
      index += 1
    } else if (argument === '--body-file=-') {
      rewritten.push('--body', body)
    } else {
      rewritten.push(argument)
    }
  }
  return rewritten
}

export type PullRequestCreateOptions = { cwd?: string } & Record<string, unknown>

const defaultCreatePullRequest: typeof createPullRequest = async (...args) =>
  (await import('../pull-request/pr-admission.ts')).createPullRequest(...args)

async function checkPullRequestCheckoutSpace(cwd: string) {
  if (requestedSpace() === undefined) return
  const { projectAt } = await import('../project/projects.ts')
  await checkCommandProjectSpace(projectAt(cwd))
}

export async function createPullRequestCommand(
  githubArgs: string[],
  options: PullRequestCreateOptions,
  _command?: Command,
  create: typeof createPullRequest = defaultCreatePullRequest,
): Promise<void> {
  const [{ resolveReviewCommandCwd }, { assertOrchestratorProse }] = await Promise.all([
    import('../review/review-command-cwd.ts'),
    import('../prose-service.ts'),
  ])
  refuseRemovedFlags(options, 'pr create')
  validateGithubArguments(githubArgs)
  const cwd = resolveReviewCommandCwd(options.cwd)
  await checkPullRequestCheckoutSpace(cwd)
  const title = githubValue(githubArgs, '--title', '-t')
  const inlineBody = githubValue(githubArgs, '--body', '-b')
  const bodyFile = githubValue(githubArgs, '--body-file', '-F')
  // gh resolves a relative body file against its own cwd, so read it from there.
  const body = bodyFile
    ? bodyFile === '-'
      ? await Bun.stdin.text()
      : readFileSync(resolve(cwd, bodyFile), 'utf8')
    : inlineBody
  // Text derived from commits is covered by the commit-msg prose hook.
  await assertOrchestratorProse([
    { field: 'title', text: title ?? '', prior: null },
    { field: 'body', text: body ?? '', prior: null },
  ])
  const forwardedArgs =
    bodyFile === '-' ? githubArgsWithStdinBody(githubArgs, body ?? '') : githubArgs
  const result = await create(
    forwardedArgs,
    {
      title: title ?? '',
      body: body ?? '',
    },
    cwd,
  )
  if (result.output) log(result.output)
  if (result.overrideId !== null) {
    log(`pull-request triage admitted by recorded ruling ${result.overrideId}`)
  }
}

type PullRequestPostLandingCommandPorts = {
  readPayload: () => Promise<string>
  runPostLanding: typeof runPullRequestPostLanding
  log: typeof log
}

const pullRequestPostLandingCommandPorts: PullRequestPostLandingCommandPorts = {
  readPayload: () => Bun.stdin.text(),
  runPostLanding: async (...args) =>
    (await import('../pull-request/pr-post-landing.ts')).runPullRequestPostLanding(...args),
  log,
}

async function runPullRequestPostLandingCommand(
  target: string,
  database: ReturnType<typeof writableDb>,
  overrides: Partial<PullRequestPostLandingCommandPorts> = {},
): Promise<number> {
  const { parsePullRequestPostLandingPayload, postLandingRecovery } = await import(
    '../pull-request/pr-post-landing-payload.ts'
  )
  const ports = { ...pullRequestPostLandingCommandPorts, ...overrides }
  let recoveryDepth: string | null = null
  let payload: PullRequestPostLandingPayload | null = null
  let exitCode = 0
  try {
    payload = parsePullRequestPostLandingPayload(await ports.readPayload())
    recoveryDepth = payload.depth
    if (payload.target !== target)
      throw new Error('post-landing payload target does not match the command target')
    await checkCommandProjectSpace(payload.project)
    const outcome = await ports.runPostLanding(payload, database)
    ports.log(outcome.output)
    exitCode = outcome.exitCode
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : String(cause)
    ports.log(
      `post-landing steps did not complete: ${detail}; ${postLandingRecovery(target, recoveryDepth)}`,
    )
    exitCode = POST_LANDING_REPORTED_EXIT_CODE
  }
  return exitCode
}

async function checkPullRequestMergeSpace(
  target: string,
  project: import('../project/projects.ts').Project | null,
) {
  if (requestedSpace() === undefined) return
  if (!target.includes('://')) return checkCommandProjectSpace(project)
  const match = /^(https?:\/\/[^/]+\/[^/]+\/[^/]+)\/pull\/\d+\/?(?:[?#].*)?$/i.exec(target)
  const repository = githubRepository(match?.[1] ?? null)
  const { currentProjectRepository, projects } = await import('../project/projects.ts')
  if (repository && project && currentProjectRepository(project) === repository)
    return checkCommandProjectSpace(project)
  const owners = repository
    ? projects().filter((candidate) => candidate.settings.repository?.toLowerCase() === repository)
    : []
  if (owners.length === 1) {
    const owner = owners[0]!
    await checkCommandProjectSpace(owner)
    throw new Error(
      `pull request belongs to project ${owner.name}; ensure its GitHub origin is ${repository}, then retry with --cwd ${shellQuote(owner.path)}`,
    )
  }
  throw new Error(
    'could not establish the pull request URL owner; retry with the PR number from its registered checkout',
  )
}

export async function mergePullRequestCommand(
  target: string,
  options: { cwd?: string; releaseRequired?: boolean; postLanding?: boolean; depth?: string },
): Promise<void> {
  const [database, merge, postLandingModule, release, reviewCwd, releaseTree] = await Promise.all([
    import('../database/db.ts'),
    import('../pull-request/pr-merge.ts'),
    import('../pull-request/pr-post-landing.ts'),
    import('../release/release-required.ts'),
    import('../review/review-command-cwd.ts'),
    import('./release-tree.ts'),
  ])
  if (options.postLanding) {
    const exitCode = await runPullRequestPostLandingCommand(target, database.writableDb())
    if (exitCode !== 0) process.exitCode = exitCode
    return
  }
  const cwd = reviewCwd.resolveReviewCommandCwd(options.cwd)
  const [{ githubTokenEnvironmentForRepository }, { projectAt }] = await Promise.all([
    import('../config/github-token.ts'),
    import('../project/projects.ts'),
  ])
  const project = projectAt(cwd, database.writableDb())
  await checkPullRequestMergeSpace(target, project)
  const githubEnvironment = project ? await githubTokenEnvironmentForRepository(cwd, project) : {}
  const postLanding = postLandingModule.cliPostLandingAdapter((input) =>
    release.releaseRequiredRungsBeforeMainMove({
      ...input,
      releaseAt: releaseTree.releaseAtCommitFromCheckout,
    }),
  )
  const outcome = await merge.mergePullRequest(
    target,
    cwd,
    merge.cliPullRequestMergeAdapterWithPostLanding(postLanding, githubEnvironment),
    undefined,
    Boolean(options.releaseRequired),
    options.depth,
  )
  log(outcome.output)
  if (outcome.exitCode !== 0) process.exitCode = outcome.exitCode
}

export function register(program: Command): void {
  const pr = program.command('pr').allowExcessArguments(false)

  addPullRequestCreateOptions(
    pr
      .command('create [githubArgs...]')
      .description('create a pull request after review-triage admission')
      .addHelpText('after', `\n${commitWritingGuide()}`)
      .allowUnknownOption(true),
  ).action(createPullRequestCommand)

  addPullRequestOptions(
    pr
      .command('merge <number-or-url>')
      .description('merge a pull request only when its head commit is proven'),
    PR_MERGE_OPTIONS,
  )
    .addOption(new Option(POST_LANDING_FLAG, 'complete a moved checkout hand-off').hideHelp())
    .allowExcessArguments(false)
    .action(mergePullRequestCommand)

  registerPullRequestCi(pr)
  registerPullRequestAdmission(pr)
}

function registerPullRequestCi(pr: Command): void {
  pr.command('ci-record <number>')
    .description('record GitHub Actions attempts for an already-merged pull request')
    .option('--project <name>', 'record against this registered project')
    .allowExcessArguments(false)
    .action(async (target: string, options) => {
      const [{ writableDb }, { projectAt, projectByName }, { recordPullRequestCi }] =
        await Promise.all([
          import('../database/db.ts'),
          import('../project/projects.ts'),
          import('../pull-request/pr-ci-record.ts'),
        ])
      const database = writableDb()
      const project = options.project
        ? projectByName(options.project, database)
        : projectAt(process.cwd(), database)
      if (!project) {
        throw new Error(
          options.project
            ? `no registered project ${options.project}`
            : `cannot resolve a project for ${process.cwd()}; pass --project <name>`,
        )
      }
      await checkCommandProjectSpace(project)
      const { githubTokenEnvironmentForRepository } = await import('../config/github-token.ts')
      const result = recordPullRequestCi({
        project,
        target,
        cwd: project.path,
        database,
        githubEnvironment: await githubTokenEnvironmentForRepository(project.path, project),
      })
      const outcome = pullRequestCiCommandOutcome(result)
      if (outcome.error) console.error(outcome.error)
      if (outcome.output) log(outcome.output)
      if (outcome.exitCode !== 0) process.exitCode = outcome.exitCode
    })
}

function registerPullRequestAdmission(pr: Command): void {
  addRemovedPrCommands(pr)
  pr.command('check')
    .description('read-only pre-push triage check')
    .addHelpText(
      'after',
      `\nIts refusal names the entry form: ${renderOverrideEntry({ bin: PLATFORM_SLUG, code: 'pull-request.triage-incomplete', followedBy: 'before the verb' })}; ` +
        `a recorded override of that code for the branch passes this check for the pushed tip, also after a rebase.`,
    )
    .requiredOption('--local-ref <ref>', 'name the local ref being pushed')
    .requiredOption('--sha <sha>', 'name the commit being pushed')
    .requiredOption('--remote-ref <ref>', 'name the destination ref')
    .allowExcessArguments(false)
    .action(async (options) => {
      await checkPullRequestCheckoutSpace(process.cwd())
      const result = await (await import('../pull-request/pr-pushed-tip.ts')).checkPushedTip(
        process.cwd(),
        options.sha.trim(),
        options.remoteRef.trim(),
      )
      if (result.infrastructureError) {
        log(`pre-push: triage check could not run: ${result.infrastructureError}; allowing push`)
        return
      }
      if (result.refusal) throw new Error(result.refusal)
      if (result.overrideId !== null) {
        log(`triage admitted by recorded ruling ${result.overrideId}`)
      }
      if (result.pendingIntent) {
        log(
          `triage snapshot intent for ${options.remoteRef} is pending pull-request reconciliation`,
        )
      }
      log(
        result.known
          ? `triage complete for ${options.remoteRef} at ${options.sha}`
          : `branch ${options.remoteRef} is not recorded by orch; allowing push`,
      )
    })
}
