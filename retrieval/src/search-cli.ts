#!/usr/bin/env bun
import { resolve } from 'node:path'
import { startBounded } from '../../shared/bounded-process.ts'
import { PLATFORM_SLUG } from '../../shared/brand.ts'
import { inspectionGitEnv } from '../../shared/git.ts'
import { requireCheckoutRoot } from '../../shared/install-root.ts'
// concern: retrieval-search-cli
/** Presents the stable semantic document-search contract. */
import {
  CodeSearchOutputSchema,
  OrchProjectListSchema,
  RetrievalDocSearchOutputSchema,
} from '../../shared/orch-contract.ts'
import { bottegaEntryArgv } from '../../shared/self-spawn.ts'
import { checkDocPins } from './benchmark/doc-pins.ts'
import { DOC_QUERIES } from './benchmark/queries.ts'
import { searchCode } from './code-search.ts'
import { loadDocRows } from './corpus/chunks.ts'
import { search } from './search.ts'
import { endpointsFromEnvironment, probeEndpointStatuses } from './services/endpoints.ts'

function usage(): never {
  throw new Error(
    'usage: bun retrieval/src/search-cli.ts "<query>" [--k N] [--json] [--scope S] [--subject X] [--space S] [--include-drafts] [--code --project <path>]',
  )
}

async function registeredCodeProject(path: string): Promise<{ name: string; path: string }> {
  const child = await startBounded(
    [...bottegaEntryArgv(PLATFORM_SLUG), 'project', 'list', '--json'],
    { budget: 'self-cli' },
  )
  const { stdout, stderr, exitCode } = child
  if (exitCode !== 0) throw new Error(stderr.trim() || 'could not read the project register')
  const projects = OrchProjectListSchema.parse(JSON.parse(stdout))
  const requested = resolve(path)
  const git = await startBounded(['git', '-C', requested, 'rev-parse', '--show-toplevel'], {
    budget: 'git-plumbing',
    env: inspectionGitEnv(),
  })
  const { stdout: gitStdout, stderr: gitStderr, exitCode: gitExitCode } = git
  if (gitExitCode !== 0) {
    throw new Error(gitStderr.trim() || `${requested} is not inside a git checkout`)
  }
  const checkout = resolve(gitStdout.trim())
  const project = projects
    .filter(
      (candidate) =>
        requested === resolve(candidate.path) ||
        requested.startsWith(`${resolve(candidate.path)}/`),
    )
    .sort((left, right) => right.path.length - left.path.length)[0]
  if (!project) throw new Error(`checkout ${checkout} is outside every registered project`)
  if (project.settings.search?.code !== true) {
    throw new Error(
      `project ${project.name} has not opted into code search; set settings.search.code to true`,
    )
  }
  return { name: project.name, path: checkout }
}

export function parseSearchArguments(argv: string[]): {
  query: string
  k: number
  json: boolean
  code: boolean
  projectPath?: string
  scope?: string
  subject?: string
  space?: string
  includeDrafts: boolean
} {
  let query: string | undefined
  let k = 5
  let json = false
  let code = false
  let projectPath: string | undefined
  let scope: string | undefined
  let subject: string | undefined
  let space: string | undefined
  let includeDrafts = false
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]
    if (argument === '--json') json = true
    else if (argument === '--include-drafts') includeDrafts = true
    else if (argument === '--code') code = true
    else if (argument === '--project') {
      projectPath = argv[++index]
      if (!projectPath) usage()
    } else if (argument === '--scope') {
      scope = argv[++index]
      if (!scope) usage()
    } else if (argument === '--subject') {
      subject = argv[++index]
      if (!subject) usage()
    } else if (argument === '--space') {
      space = argv[++index]
      if (!space || space.startsWith('-')) usage()
    } else if (argument === '--k') {
      const value = argv[++index]
      if (!value || !/^\d+$/.test(value)) usage()
      k = Number(value)
    } else if (!argument?.startsWith('--') && query === undefined) query = argument
    else usage()
  }
  if (!query) usage()
  if (code && !projectPath) usage()
  if (!code && projectPath) usage()
  if (code && (scope || subject || space || includeDrafts)) usage()
  return {
    query,
    k,
    json,
    code,
    includeDrafts,
    ...(projectPath ? { projectPath } : {}),
    ...(scope ? { scope } : {}),
    ...(subject ? { subject } : {}),
    ...(space ? { space } : {}),
  }
}

export function formatRefreshSummary(refresh: {
  embedded: number
  deleted: number
  unchanged: number
  stale: number
  pruned?: number
}): string {
  return (
    `refresh: ${refresh.embedded} embedded, ${refresh.deleted} deleted, ` +
    `${refresh.unchanged} unchanged, ${refresh.stale} stale` +
    (refresh.pruned === undefined ? '' : `, ${refresh.pruned} pruned`)
  )
}

export async function main(argv: string[]): Promise<void> {
  if (argv.length === 1 && argv[0] === '--check-doc-pins') {
    const repositoryRoot = requireCheckoutRoot(
      import.meta.dir,
      process.env,
      'document pin checking requires its benchmark fixtures from a checkout',
    )
    const pins = checkDocPins(DOC_QUERIES, await loadDocRows(repositoryRoot))
    console.log(JSON.stringify({ pins }, null, 2))
    if (pins.some((pin) => !pin.current)) process.exitCode = 1
    return
  }
  if (argv.length === 1 && argv[0] === '--check') {
    const statuses = await probeEndpointStatuses(endpointsFromEnvironment(process.env))
    for (const status of statuses) {
      console.log(`${status.kind} ${status.url} ${status.reachable ? 'reachable' : 'unreachable'}`)
    }
    if (statuses.some((status) => !status.reachable)) process.exitCode = 1
    return
  }
  const { query, k, json, code, projectPath, scope, subject, space, includeDrafts } =
    parseSearchArguments(argv)
  const output = code
    ? CodeSearchOutputSchema.parse(
        await searchCode(await registeredCodeProject(projectPath!), query, k),
      )
    : RetrievalDocSearchOutputSchema.parse(
        await search(query, k, { scope, subject, space, includeDrafts }),
      )
  if (json) {
    console.log(JSON.stringify(output))
    return
  }
  console.log(formatRefreshSummary(output.refresh))
  for (const result of output.results) {
    if ('path' in result) {
      console.log(`${result.project}:${result.path}:${result.startLine}-${result.endLine}`)
      console.log(`  ${result.snippet}${result.truncated ? '…' : ''}`)
      console.log(`  embedding ${result.embeddingScore} · rerank ${result.rerankScore}`)
      continue
    }
    console.log(
      `${result.scope}/${result.subject ?? '_'}/${result.slug} [${result.status}] · ${result.headingPath.join(' > ') || result.title}`,
    )
    console.log(`  ${result.snippet}${result.truncated ? '…' : ''}`)
    console.log(`  embedding ${result.embeddingScore} · rerank ${result.rerankScore}`)
  }
}

if (import.meta.main) {
  try {
    await main(process.argv.slice(2))
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(1)
  }
}
