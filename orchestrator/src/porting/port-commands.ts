// concern: port-commands
/** Knows port ledger command semantics and presentation. Must not know runs, routing, transports, the CLI, or worktrees. */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { DB_PATH } from '../database/db.ts'
import { projectByName, projects } from '../project/projects.ts'
import {
  checkCommandProjectSpace,
  commandSpaceProjects,
  explicitCommandSpace,
  requiredHostedCommandSpace,
} from '../record/record-command-space.ts'
import { readLiveCatalogue } from '../record/record-live-catalogue.ts'
import {
  addDoctrineRule,
  addSkip,
  baselineForPair,
  type LedgerRef,
  type LedgerSource,
  ledgerRef,
  listDoctrineRules,
  listLedgerRefs,
  listSkips,
  pairByProjects,
  removeLedgerRef,
  resolveLedgerRef,
  retireDoctrineRule,
  setBaselineForProjects,
  setLedgerRef,
} from './porting.ts'
import { applyImport, planImport, sourceCoverage } from './porting-import.ts'
import { ImportRefusalError } from './porting-import-contract.ts'
import { projectsForDryRun } from './porting-import-projects.ts'

type PortFlags = {
  has(name: string): boolean
  flag(name: string): string | undefined
}
type PortPresentation = {
  log(...values: unknown[]): void
  writeStdout(value: string): Promise<void>
  exitCode(code: number): void
  hubTaskLookup?: Parameters<typeof setLedgerRef>[1]
}

function refusePortUsage(usage: string): never {
  throw new Error(`${PLATFORM_SLUG} doc port ${usage}`)
}

const PORT_IMPORT_USAGE = 'import <dir> [--space <slug>] [--dry-run] [--replace] [--json]'
const DOCTRINE_ADD_USAGE =
  'doctrine add <number> --title TEXT (--file F | body on stdin) [--space <slug>] [--json]'
const DOCTRINE_RETIRE_USAGE = 'doctrine retire <number> [--space <slug>] [--json]'

const importOptions = (flags: PortFlags, sourceLabel: string) => ({
  replace: flags.has('replace'),
  sourceLabel,
})

function namedPortProject(name: string) {
  const project = projectByName(name)
  if (!project)
    throw new Error(
      `unknown project "${name}". Registered: ${projects()
        .map((row) => row.name)
        .join(', ')}`,
    )
  return project
}

async function namedPortPair(sourceName: string, targetName: string) {
  const source = namedPortProject(sourceName)
  const target = namedPortProject(targetName)
  await checkCommandProjectSpace(target)
  if (source.recordId === target.recordId)
    throw new Error('a port source and target must be different projects')
  const pair = pairByProjects(source.recordId, target.recordId)
  return { pair, source, target }
}

const portProjectLabel = (recordId: string) =>
  projects().find((candidate) => candidate.recordId === recordId)?.name ?? `project:${recordId}`

const portRefListLine = (row: LedgerRef) =>
  `${portProjectLabel(row.target_project_record_id)} ${row.task_key}  ${row.sources.length} source(s)  ${row.resolved_at ?? 'unresolved'}  ${row.note}`

const portRefSourceLine = (source: LedgerSource) =>
  `  ${portProjectLabel(source.source_project_record_id)}  commits=${source.commits.join(',')}  paths=${source.paths.join(',')}  ${source.note}`

const setCommandLedgerRef = (
  input: Parameters<typeof setLedgerRef>[0],
  reader: Parameters<typeof setLedgerRef>[1],
) => setLedgerRef(input, reader)

export async function portCommand(
  group: string | undefined,
  action: string | undefined,
  argv: string[],
  flags: PortFlags,
  presentation: PortPresentation,
): Promise<void> {
  const { has, flag } = flags
  const { log, writeStdout, exitCode, hubTaskLookup } = presentation
  const output = (value: unknown, line: string) => log(has('json') ? JSON.stringify(value) : line)

  if (group === 'import') {
    const dir = argv[2]
    if (!dir) refusePortUsage(PORT_IMPORT_USAGE)
    const names = {
      doctrine: 'doctrine.md',
      differences: 'differences.md',
      backports: 'backports.md',
      refs: 'refs.json',
      state: 'state.json',
      projects: 'projects.md',
    } as const
    const files = {} as Record<keyof typeof names, string>
    const ioRefusals: {
      kind: 'refusal'
      what: string
      where: string
      why: string
    }[] = []
    try {
      if (!statSync(dir).isDirectory()) throw new Error('not a directory')
      readdirSync(dir)
    } catch (error) {
      ioRefusals.push({
        kind: 'refusal',
        what: 'source directory',
        where: dir,
        why: String(error),
      })
    }
    for (const [key, name] of Object.entries(names) as [keyof typeof names, string][]) {
      const path = join(dir, name)
      try {
        files[key] = readFileSync(path, 'utf8')
      } catch (error) {
        files[key] = ''
        ioRefusals.push({
          kind: 'refusal',
          what: `source file "${name}"`,
          where: path,
          why: String(error),
        })
      }
    }
    let plan: ReturnType<typeof planImport>
    if (ioRefusals.length) {
      plan = {
        pairs: [],
        baselines: [],
        skips: [],
        refs: [],
        doctrine: [],
        docs: [],
        refusals: ioRefusals,
        exclusions: [],
      }
    } else {
      let registered: ReturnType<typeof projects>
      try {
        registered = has('dry-run') ? projectsForDryRun(DB_PATH) : projects()
      } catch (error) {
        ioRefusals.push({
          kind: 'refusal',
          what: 'project register',
          where: DB_PATH,
          why: String(error),
        })
        registered = []
      }
      plan = ioRefusals.length
        ? {
            pairs: [],
            baselines: [],
            skips: [],
            refs: [],
            doctrine: [],
            docs: [],
            refusals: ioRefusals,
            exclusions: [],
          }
        : planImport(files, registered)
    }
    const visiblePlan = () => {
      const uncoveredSpans = sourceCoverage(plan, files)
      return {
        ...plan,
        doctrine: plan.doctrine.map((row) => ({
          ...row,
          bodyLength: row.body.length,
        })),
        docs: plan.docs.map((row) => ({ ...row, bodyLength: row.body.length })),
        uncoveredSpans,
      }
    }
    const printPlan = async () => {
      const visible = visiblePlan()
      const uncoveredSpans = visible.uncoveredSpans
      if (has('json')) {
        await writeStdout(`${JSON.stringify(visible, null, 2)}\n`)
        return
      }
      log(`pairs (${plan.pairs.length})`)
      for (const row of plan.pairs)
        log(`  ${row.source} -> ${row.target}  ids ${row.sourceId}->${row.targetId}`)
      log(`baselines (${plan.baselines.length})`)
      for (const row of plan.baselines)
        log(`  ${row.pairKey}  ${row.sourceCommit ?? 'null'}  ${row.scannedAt ?? 'null'}`)
      log(`skips (${plan.skips.length})`)
      for (const row of plan.skips) log(`  ${row.pairKey}  ${row.candidate}  reason=${row.reason}`)
      log(`refs (${plan.refs.length})`)
      for (const row of plan.refs) {
        log(`  ${row.taskKey}  note=${JSON.stringify(row.note)}`)
        for (const source of row.sources) {
          log(
            `    source_project_record_id=${source.source_project_record_id} commits=${JSON.stringify(source.commits)} paths=${JSON.stringify(source.paths)} note=${JSON.stringify(source.note)}`,
          )
        }
      }
      log(`doctrine (${plan.doctrine.length})`)
      for (const row of plan.doctrine)
        log(`  ${row.number}  ${row.title}  body length=${row.body.length}`)
      log(`docs (${plan.docs.length})`)
      for (const row of plan.docs) {
        log(
          `  ${row.scope}/${row.subject ?? '_'}/${row.slug}  ${row.title}  body length=${row.body.length}`,
        )
      }
      log(`refusals (${plan.refusals.length})`)
      for (const refusal of plan.refusals) {
        log(`  ${refusal.what} / ${refusal.where} / ${refusal.why}`)
      }
      log(`exclusions (${plan.exclusions.length})`)
      for (const exclusion of plan.exclusions) {
        log(`  ${exclusion.what} / ${exclusion.where} / ${exclusion.why}`)
        if (exclusion.value !== undefined) log(`    original value: ${exclusion.value}`)
      }
      log(`uncovered spans (${uncoveredSpans.length})`)
      for (const span of uncoveredSpans) {
        log(`  ${span.file} offset ${span.offset} / ${JSON.stringify(span.text)}`)
      }
    }
    const space = await explicitCommandSpace()
    if (has('dry-run')) {
      await printPlan()
      if (plan.refusals.length) exitCode(1)
      return
    }
    try {
      await applyImport(plan, { ...importOptions(flags, dir), destinationSpaceId: space?.spaceId })
    } catch (error) {
      if (!(error instanceof ImportRefusalError)) throw error
      plan.refusals.push(...error.refusals.filter((refusal) => !plan.refusals.includes(refusal)))
      await printPlan()
      exitCode(1)
      return
    }
    if (has('json')) log(JSON.stringify(visiblePlan(), null, 2))
    else
      log(
        `imported ${plan.pairs.length} pairs, ${plan.refs.length} refs, ${plan.doctrine.length} doctrine rules, and ${plan.docs.length} docs`,
      )
    return
  }

  if (group === 'baseline' && action === 'show') {
    const sourceName = argv[3]
    const targetName = argv[4]
    if (!sourceName || !targetName)
      throw new Error(`${PLATFORM_SLUG} doc port baseline show <source> <target> [--json]`)
    const { pair } = await namedPortPair(sourceName, targetName)
    if (!pair) {
      output(null, `no port pair from "${sourceName}" to "${targetName}"`)
      return
    }
    const value = { pair, baseline: baselineForPair(pair.record_id) }
    output(
      value,
      value.baseline?.source_commit
        ? `${sourceName} -> ${targetName}  ${value.baseline.source_commit}  ${value.baseline.scanned_at}`
        : `${sourceName} -> ${targetName}  no baseline`,
    )
    return
  }

  if (group === 'baseline' && action === 'set') {
    const sourceName = argv[3]
    const targetName = argv[4]
    const clear = has('clear')
    const rawCommit = argv[5]
    if (!sourceName || !targetName || (!clear && !rawCommit)) {
      refusePortUsage('baseline set <source> <target> <commit> [--json] | --clear')
    }
    const commit = clear ? null : (rawCommit ?? null)
    const { source, target } = await namedPortPair(sourceName, targetName)
    const ids = [source.recordId, target.recordId] as const
    const { pair, baseline } = await setBaselineForProjects(...ids, commit)
    output(
      { pair, baseline },
      commit
        ? `set ${sourceName} -> ${targetName} baseline to ${commit}`
        : `cleared ${sourceName} -> ${targetName} baseline`,
    )
    return
  }

  if (group === 'skip' && action === 'list') {
    const sourceName = argv[3]
    const targetName = argv[4]
    if (!sourceName || !targetName)
      throw new Error(`${PLATFORM_SLUG} doc port skip list <source> <target> [--json]`)
    const { pair } = await namedPortPair(sourceName, targetName)
    const rows = pair ? listSkips(pair.record_id) : []
    if (has('json')) {
      log(JSON.stringify(rows))
      return
    }
    for (const row of rows) log(`${row.candidate}  ${row.reason}  ${row.skipped_at}`)
    return
  }

  if (group === 'skip' && action === 'add') {
    const sourceName = argv[3]
    const targetName = argv[4]
    const candidate = argv[5]
    const reason = flag('reason')
    if (!sourceName || !targetName || !candidate || reason === undefined) {
      refusePortUsage('skip add <source> <target> <candidate> --reason TEXT [--json]')
    }
    const { pair } = await namedPortPair(sourceName, targetName)
    if (!pair)
      throw new Error(
        `no port pair from "${sourceName}" to "${targetName}"; set its baseline first`,
      )
    const row = await addSkip(pair.record_id, candidate, reason)
    output(row, `skipped ${candidate}: ${reason}`)
    return
  }

  if (group === 'ref' && action === 'list') {
    const selected = await commandSpaceProjects()
    const owners =
      selected &&
      new Set(
        projects()
          .filter(({ name }) => selected.has(name))
          .map(({ recordId }) => recordId),
      )
    const rows = listLedgerRefs(has('all')).filter(
      (row) => !owners || owners.has(row.target_project_record_id),
    )
    if (has('json')) {
      log(JSON.stringify(rows))
      return
    }
    for (const row of rows) log(portRefListLine(row))
    return
  }

  if (group === 'ref' && action === 'show') {
    const taskKey = argv[3]
    const projectName = flag('project')
    if (!taskKey || !projectName)
      throw new Error(`${PLATFORM_SLUG} doc port ref show <task-key> --project PROJECT [--json]`)
    const target = namedPortProject(projectName)
    await checkCommandProjectSpace(target)
    const ref = ledgerRef(target.recordId, taskKey)
    if (!ref) throw new Error(`no port ledger ref for task "${projectName}:${taskKey}"`)
    if (has('json')) {
      log(JSON.stringify(ref))
      return
    }
    log(`${ref.task_key}  ${ref.resolved_at ?? 'unresolved'}\n${ref.note}`)
    for (const source of ref.sources) log(portRefSourceLine(source))
    return
  }

  if (group === 'ref' && action === 'set') {
    const taskKey = argv[3]
    const sourceJson = flag('sources')
    const note = flag('note')
    const projectName = flag('project')
    if (!taskKey || !projectName || sourceJson === undefined || note === undefined) {
      refusePortUsage('ref set <task-key> --project PROJECT --sources JSON --note TEXT [--json]')
    }
    let raw: unknown
    try {
      raw = JSON.parse(sourceJson)
    } catch (error) {
      throw new Error(`--sources must be JSON: ${error}`)
    }
    if (!Array.isArray(raw) || raw.length === 0) {
      throw new Error('--sources must be a non-empty JSON array')
    }
    const sources = raw.map((value, index) => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error(`--sources[${index}] must be an object`)
      }
      const source = value as Record<string, unknown>
      if (
        typeof source.project !== 'string' ||
        !Array.isArray(source.commits) ||
        !source.commits.every((item) => typeof item === 'string') ||
        !Array.isArray(source.paths) ||
        !source.paths.every((item) => typeof item === 'string') ||
        typeof source.note !== 'string'
      ) {
        throw new Error(
          `--sources[${index}] needs project, string-array commits, string-array paths, and note`,
        )
      }
      return {
        source_project_record_id: namedPortProject(source.project).recordId,
        commits: source.commits as string[],
        paths: source.paths as string[],
        note: source.note,
      }
    })
    await checkCommandProjectSpace(projectName)
    const ref = await setCommandLedgerRef(
      {
        taskKey,
        targetProjectId: namedPortProject(projectName).recordId,
        note,
        sources,
      },
      hubTaskLookup,
    )
    output(ref, `recorded provenance for ${taskKey} from ${sources.length} source project(s)`)
    return
  }

  if (group === 'ref' && action === 'resolve') {
    const taskKey = argv[3]
    const projectName = flag('project')
    if (!taskKey || !projectName)
      throw new Error(`${PLATFORM_SLUG} doc port ref resolve <task-key> --project PROJECT [--json]`)
    await checkCommandProjectSpace(projectName)
    const ref = await resolveLedgerRef(namedPortProject(projectName).recordId, taskKey)
    if (!ref) throw new Error(`no port ledger ref for task "${projectName}:${taskKey}"`)
    output(ref, `resolved ${taskKey} at ${ref.resolved_at}`)
    return
  }

  if (group === 'ref' && action === 'delete-error') {
    const taskKey = argv[3]
    const projectName = flag('project')
    if (!taskKey || !projectName)
      refusePortUsage('ref delete-error <task-key> --project PROJECT [--json]')
    await checkCommandProjectSpace(projectName)
    const removed = await removeLedgerRef(namedPortProject(projectName).recordId, taskKey)
    output(
      { removed },
      removed
        ? `permanently deleted erroneous ledger ref ${taskKey}`
        : `no port ledger ref for task "${projectName}:${taskKey}"`,
    )
    return
  }

  if (group === 'doctrine' && action === 'list') {
    const space = await explicitCommandSpace()
    const rows = space
      ? await readLiveCatalogue('port', space, (database, spaceId) =>
          listDoctrineRules(has('all'), database, spaceId),
        )
      : listDoctrineRules(has('all'))
    if (has('json')) {
      log(JSON.stringify(rows))
      return
    }
    for (const row of rows) {
      log(
        `${String(row.number).padStart(3)}  ${row.retired_at ? `retired ${row.retired_at}` : 'active'}  ${row.title}`,
      )
    }
    return
  }

  if (group === 'doctrine' && action === 'add') {
    const number = Number(argv[3])
    const title = flag('title')
    if (!Number.isInteger(number) || number <= 0 || title === undefined) {
      refusePortUsage(DOCTRINE_ADD_USAGE)
    }
    const body = flag('file')
      ? readFileSync(flag('file')!, 'utf8')
      : !process.stdin.isTTY
        ? await Bun.stdin.text()
        : (() => {
            throw new Error('no body: pass --file F or pipe text on stdin')
          })()
    const destination = await requiredHostedCommandSpace('port doctrine add')
    const rule = await addDoctrineRule(number, title, body, undefined, undefined, destination)
    output(rule, `added doctrine ${number}: ${title}`)
    return
  }

  if (group === 'doctrine' && action === 'retire') {
    const number = Number(argv[3])
    if (!Number.isInteger(number) || number <= 0) {
      refusePortUsage(DOCTRINE_RETIRE_USAGE)
    }
    const space = await explicitCommandSpace()
    const destination = space?.spaceId ?? (await requiredHostedCommandSpace('port doctrine retire'))
    const retired = space
      ? await readLiveCatalogue('port', space, (database) =>
          retireDoctrineRule(number, undefined, undefined, destination, database),
        )
      : await retireDoctrineRule(number, undefined, undefined, destination)
    output({ retired }, retired ? `retired doctrine ${number}` : `no active doctrine ${number}`)
    return
  }

  const portVerbs: Record<string, string> = {
    baseline: 'show | set',
    skip: 'list | add',
    ref: 'list | show | set | resolve | delete-error',
    doctrine: 'list | add | retire',
  }
  if (group && portVerbs[group]) {
    throw new Error(
      `unknown: ${PLATFORM_SLUG} doc port ${group}${action ? ` ${action}` : ''}. Try ${portVerbs[group]}`,
    )
  }
  throw new Error(
    `unknown: ${PLATFORM_SLUG} doc port. Try import | baseline | skip | ref | doctrine`,
  )
}
