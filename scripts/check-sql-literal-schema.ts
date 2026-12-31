import { Database } from 'bun:sqlite'
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { relative, resolve } from 'node:path'
import ts from 'typescript'
import {
  applyMigrations as applyHubMigrations,
  migrationJournal as hubMigrationJournal,
  MIGRATIONS_FOLDER as hubMigrationsFolder,
} from '../hub/src/migrations.ts'
import { MIGRATIONS_TABLE } from '../orchestrator/src/database/applied-migration-compatibilities.ts'
import {
  applyMigrations as applyOrchestratorMigrations,
  migrationJournal as orchestratorMigrationJournal,
  MIGRATIONS_FOLDER as orchestratorMigrationsFolder,
} from '../orchestrator/src/database/migrations.ts'
import { SLOW_STATEMENT_BUCKET_PREDICATE } from '../orchestrator/src/database/slow-statements.ts'
import {
  LOCAL_PIN_VERSION_SQL,
  LOCAL_REVISION_PIN_VERSION_JOINS_SQL,
  LOCAL_SELECTION_PIN_VERSION_JOINS_SQL,
} from '../orchestrator/src/lens/lens-profile-pin-version-sql.ts'
import { PROJECT_REFERENCES } from '../orchestrator/src/project/project-reference-counts.ts'
import { QUESTION_WORKFLOW } from '../orchestrator/src/question-store/question-store-sql.ts'
import {
  deliveredUnprotectedOutboxDeleteSql,
  releasableOutboxPayloadCountSql,
  releasableOutboxPayloadProbeSql,
  releasableOutboxPayloadSelectionSql,
} from '../orchestrator/src/record/outbox-prune-query.ts'
import { PENDING_OUTBOX_PREDICATE_SQL } from '../orchestrator/src/record/outbox-read.ts'
import {
  POOL_CANDIDATE_ROWS_SQL,
  POOL_LATENCY_ROWS_SQL,
  POOL_PROMPT_BUCKET_ROWS_SQL,
  POOL_ROUTING_EVIDENCE_ROWS_SQL,
  POOL_SUCCESSFUL_RUN_SAMPLES_SQL,
} from '../orchestrator/src/route/routing-pool-evidence.ts'
import {
  LIVE_RUN_STATUS_SQL,
  RECORD_REACHABLE_RUN_STATUS_SQL,
  TERMINAL_RUN_STATUS_SQL,
} from '../orchestrator/src/run/run-status.ts'
import { SUBSCRIPTION_QUOTA_WINDOWS_SQL } from '../orchestrator/src/run/run-subscription-cost-store.ts'
import { splitMigrationSource } from '../shared/migration-source.ts'
import { detectUnsafeJsonGuards } from './check-json-valid-guards.ts'

type ConcernName = 'orchestrator' | 'hub' | 'shared'
type Concern = {
  name: ConcernName
  root: string
  migrations: {
    folder: string
    journal(folder: string): readonly { tag: string }[]
  } | null
  migrate(database: Database): unknown
}
type SqlSite = { file: string; line: number; sql: string; interpolated: boolean }
type UnresolvedSite = { file: string; line: number; expression: string }
export type SqlExemption = { file: string; fingerprint: string; reason: string }
export type SqlCheckInput = {
  concerns: Concern[]
  exemptions?: readonly SqlExemption[]
  catalogues?: Readonly<Record<string, Readonly<Record<string, readonly string[]>>>>
}

const root = resolve(import.meta.dir, '..')
const SQL_START = /^\s*(?:SELECT|INSERT|UPDATE|DELETE|REPLACE|WITH|PRAGMA|CREATE|DROP|ALTER)\b/i
const JSON_GUARD_FAILURE =
  'json_valid() cannot guard another JSON call over the same expression through AND'

export function sqlFingerprint(sql: string): string {
  return createHash('sha256').update(sql.replace(/\s+/g, ' ').trim()).digest('hex').slice(0, 16)
}

/** Content-addressed exceptions: moving a site is harmless; changing its SQL makes this stale. */
const exempt = (file: string, fingerprints: string[], reason: string): SqlExemption[] =>
  fingerprints.map((fingerprint) => ({ file, fingerprint, reason }))

type GlobalSubstitution = {
  /** The fragment itself, so a query that composes it is prepared like any other literal. */
  values: readonly string[]
  /** The module that owns the fragment: the one file allowed to declare that identifier. */
  declaredIn: string
}

/**
 * Substitutions every file gets, keyed by the identifier a shared SQL fragment is imported under.
 * The value is the fragment itself, so a query that composes it is prepared like any other and the
 * check never restates the list. A per-file catalogue entry of the same name overrides it. A file
 * other than the declaring module that declares the identifier itself is refused, because the
 * substitution would otherwise prepare SQL that file never writes.
 */
const GLOBAL_SUBSTITUTIONS: Readonly<Record<string, GlobalSubstitution>> = {
  QUESTION_WORKFLOW: {
    values: [QUESTION_WORKFLOW],
    declaredIn: 'orchestrator/src/question-store/question-store-sql.ts',
  },
  PENDING_OUTBOX_PREDICATE_SQL: {
    values: [PENDING_OUTBOX_PREDICATE_SQL],
    declaredIn: 'orchestrator/src/record/outbox-read.ts',
  },
  deliveredUnprotectedOutboxDeleteSql: {
    values: [deliveredUnprotectedOutboxDeleteSql],
    declaredIn: 'orchestrator/src/record/outbox-prune-query.ts',
  },
  releasableOutboxPayloadCountSql: {
    values: [releasableOutboxPayloadCountSql],
    declaredIn: 'orchestrator/src/record/outbox-prune-query.ts',
  },
  releasableOutboxPayloadProbeSql: {
    values: [releasableOutboxPayloadProbeSql],
    declaredIn: 'orchestrator/src/record/outbox-prune-query.ts',
  },
  releasableOutboxPayloadSelectionSql: {
    values: [releasableOutboxPayloadSelectionSql],
    declaredIn: 'orchestrator/src/record/outbox-prune-query.ts',
  },
  SLOW_STATEMENT_BUCKET_PREDICATE: {
    values: [SLOW_STATEMENT_BUCKET_PREDICATE],
    declaredIn: 'orchestrator/src/database/slow-statements.ts',
  },
  POOL_CANDIDATE_ROWS_SQL: {
    values: [POOL_CANDIDATE_ROWS_SQL],
    declaredIn: 'orchestrator/src/route/routing-pool-evidence.ts',
  },
  POOL_LATENCY_ROWS_SQL: {
    values: [POOL_LATENCY_ROWS_SQL],
    declaredIn: 'orchestrator/src/route/routing-pool-evidence.ts',
  },
  POOL_PROMPT_BUCKET_ROWS_SQL: {
    values: [POOL_PROMPT_BUCKET_ROWS_SQL],
    declaredIn: 'orchestrator/src/route/routing-pool-evidence.ts',
  },
  POOL_ROUTING_EVIDENCE_ROWS_SQL: {
    values: [POOL_ROUTING_EVIDENCE_ROWS_SQL],
    declaredIn: 'orchestrator/src/route/routing-pool-evidence.ts',
  },
  POOL_SUCCESSFUL_RUN_SAMPLES_SQL: {
    values: [POOL_SUCCESSFUL_RUN_SAMPLES_SQL],
    declaredIn: 'orchestrator/src/route/routing-pool-evidence.ts',
  },
  LOCAL_PIN_VERSION_SQL: {
    values: [LOCAL_PIN_VERSION_SQL],
    declaredIn: 'orchestrator/src/lens/lens-profile-pin-version-sql.ts',
  },
  LOCAL_SELECTION_PIN_VERSION_JOINS_SQL: {
    values: [LOCAL_SELECTION_PIN_VERSION_JOINS_SQL],
    declaredIn: 'orchestrator/src/lens/lens-profile-pin-version-sql.ts',
  },
  LOCAL_REVISION_PIN_VERSION_JOINS_SQL: {
    values: [LOCAL_REVISION_PIN_VERSION_JOINS_SQL],
    declaredIn: 'orchestrator/src/lens/lens-profile-pin-version-sql.ts',
  },
  TERMINAL_RUN_STATUS_SQL: {
    values: [TERMINAL_RUN_STATUS_SQL],
    declaredIn: 'orchestrator/src/run/run-status.ts',
  },
  LIVE_RUN_STATUS_SQL: {
    values: [LIVE_RUN_STATUS_SQL],
    declaredIn: 'orchestrator/src/run/run-status.ts',
  },
  RECORD_REACHABLE_RUN_STATUS_SQL: {
    values: [RECORD_REACHABLE_RUN_STATUS_SQL],
    declaredIn: 'orchestrator/src/run/run-status.ts',
  },
  SUBSCRIPTION_QUOTA_WINDOWS_SQL: {
    values: [SUBSCRIPTION_QUOTA_WINDOWS_SQL],
    declaredIn: 'orchestrator/src/run/run-subscription-cost-store.ts',
  },
}

const SQL_PREPARE_EXEMPTIONS: readonly SqlExemption[] = [
  ...exempt(
    'hub/src/migrations.ts',
    ['47941778b957f44c', '17852cf8fea0c0d2', 'd7f6dac0bdff1ae1'],
    '0042 preconditions read legacy run_ref columns immediately before that migration rebuilds them',
  ),
  ...exempt(
    'orchestrator/src/project/project-purge-local.ts',
    ['8af00ad0d221eb05', 'f5ab4b5264982dab', 'acac8c479e5fa140', 'b4bbdd9fcdf6e472'],
    'project purge quotes identifiers enumerated from the same live SQLite schema',
  ),
  ...exempt(
    'hub/src/project-purge.ts',
    ['f5ab4b5264982dab', 'acac8c479e5fa140'],
    'project purge quotes identifiers from the live schema or its fixed declared plan',
  ),
  ...exempt(
    'orchestrator/src/transport/transport-goose-context-profile.ts',
    ['37d0da7ea7ac2a52', 'fa786ac9d3a52d76'],
    'Goose usage extraction reads the harness-owned sessions database rather than the orchestrator schema',
  ),
  ...exempt(
    'shared/migration-connection-policy.ts',
    ['c38d7bd094749ac7'],
    'migration policy reads one of its two controlled connection pragma names',
  ),
  ...exempt(
    'shared/migration-connection-policy.ts',
    ['fca48103a85254d5', 'e58d10635c8a5c98'],
    'migration policy restores the captured boolean legacy_alter_table setting',
  ),
  ...exempt(
    'orchestrator/src/database/db.ts',
    ['a6421c4bc26604dc'],
    'write-probe cleanup interpolates a table name restricted to the numeric probe prefix',
  ),
  ...exempt(
    'shared/sqlite-storage-measurement.ts',
    ['a20706af33d7c41d'],
    'storage measurement quotes table names enumerated from the same SQLite schema',
  ),
  ...exempt(
    'orchestrator/src/monitor/monitor-hosted-pressure.ts',
    ['73d0a0a91537afc7'],
    'hosted-pressure claim restores the numeric busy_timeout captured from the same connection',
  ),
  ...exempt(
    'orchestrator/src/database/machine-update-intent.ts',
    ['73d0a0a91537afc7'],
    'machine update sets busy_timeout from its imported numeric call budget',
  ),
  ...exempt(
    'orchestrator/src/database/workflow-uuid-migration-preflight.ts',
    [
      '745f7343b84fd5a4',
      '331f8c8685d7d677',
      'ee5e68f062e9e167',
      '5df401ff49518044',
      '972f20f6287ebe94',
      '75474389eb0299f5',
      'c64f1af7766a43a8',
      'a0022d32d76a3074',
      '96978cbe844022ce',
      '6e102b06167918fe',
      '7af762ebaf9200dc',
      '9f2772d05cfc448f',
      'c18edc57e85d33c0',
      'dda95fa2a78be9c0',
      '5dd1d8a94ffb1e38',
      '299af31efbeb7ee4',
      'edf2eb08934e905d',
      '4ec7c53222c8a758',
    ],
    'workflow UUID migration preflight intentionally reads the legacy schema before 0153 rebuilds it',
  ),
  ...exempt(
    'orchestrator/src/database/migration-drop-check.ts',
    ['4ec7c53222c8a758'],
    'a journal live count is prepared against the local schema immediately before its migration',
  ),
  ...exempt(
    'orchestrator/src/database/migrations.ts',
    [
      'af1c320e825c0607',
      'f5ab4b5264982dab',
      '8af00ad0d221eb05',
      '124dce990db65f45',
      '3347c6a9e054fd21',
      '2847caa2831bb631',
    ],
    'schema introspection interpolates a quoted runtime identifier',
  ),
  ...exempt(
    'orchestrator/src/database/migrations.ts',
    ['30e4139155a55f2d'],
    'migration metadata repair adds compatibility only when schema introspection found it absent',
  ),
  ...exempt(
    'orchestrator/src/database/migrations.ts',
    ['0651cf428a37b47f', '4a0ead7d36fbbeb7'],
    'question migration orphan preflight reads controlled legacy table/column names before the UUID-key rebuild',
  ),
  ...exempt(
    'orchestrator/src/database/gate-check-execution-uuid-migration-preflight.ts',
    ['faf93b9a220976e3'],
    'gate check migration orphan preflight reads controlled legacy columns before the UUID-key rebuild',
  ),
  ...exempt(
    'orchestrator/src/database/lens-profile-pin-contract-preflight.ts',
    ['b48998b5b894886c'],
    'lens profile pin contract preflight intentionally reads the integer pin columns before the contract drops them',
  ),
  ...exempt(
    'orchestrator/src/database/migrations.ts',
    [
      '8761a82c297b0919',
      'eafbbae5662e0614',
      '49517e4b901184a6',
      '1c0a8b50ea323b0f',
      '3867bb819315f03c',
    ],
    'document migration orphan preflight reads controlled legacy columns before the UUID-key rebuild',
  ),
  ...exempt(
    'orchestrator/src/database/migrations.ts',
    ['efa2cecd133ee061', '18b7c07f41bfcfaa', '61900e2060c08b91'],
    'review and landing migration orphan preflight reads controlled legacy table, column, and JSON references before the UUID-key rebuild',
  ),
  ...exempt(
    'orchestrator/src/database/migrations.ts',
    ['8df06207a3c2e335'],
    'board migration orphan preflight reads controlled legacy table and column references before the UUID-key rebuild',
  ),
  ...exempt(
    'orchestrator/src/database/monitor-release-claim-uuid-migration-preflight.ts',
    ['e0d77cabdacd8826'],
    'monitor migration orphan preflight reads controlled legacy columns before the UUID-key rebuild',
  ),
  ...exempt(
    'orchestrator/src/database/migrations.ts',
    ['4ec7c53222c8a758', 'a29c2123a01df1d0'],
    'migration runner executes SQL loaded from journal files',
  ),
  ...exempt(
    'orchestrator/src/database/lens-port-migration-preflight.ts',
    ['4ec7c53222c8a758'],
    'lens and port migration preflight executes a closed list of legacy-schema queries',
  ),
  ...exempt(
    'orchestrator/src/branch/branch-settlement.ts',
    ['b9d216e88d16242d'],
    'query composes the shared chain-score join fragment',
  ),
  ...exempt(
    'orchestrator/src/record/landing-outbox.ts',
    ['1409ac1b2bba234b'],
    'backfill helper interpolates one of its two controlled table identifiers',
  ),
  ...exempt(
    'orchestrator/src/record/record-push-catalogues.ts',
    [
      '8cb8a' + 'b4259f57b' + 'a0',
      '7df74a235e7a17a4',
      '01be40164835d5c4',
      'ddfcfb896c470174',
      '7ce8d2ffb57e8a9e',
    ],
    'workflow plan queries interpolate only the controlled workflow or step-catalogue table and foreign-key identifiers',
  ),
  ...exempt(
    'orchestrator/src/project/project-record-identity.ts',
    ['5f5a4fd2952d66ca'],
    'pre-0117 identity backfill runs only while the legacy project.id column exists',
  ),
  ...exempt(
    'orchestrator/src/project/project-rename.ts',
    ['84fd208db9cc3656', 'f64e0b4f7ec299e5', '4a165bfa9a300f39'],
    'rename service interpolates a reviewed project-name snapshot descriptor',
  ),
  ...exempt(
    'orchestrator/src/score/duel.ts',
    ['991f82c38cf5da83', '76fc64592b52763c'],
    'duel query composes shared task and change identity SQL fragments',
  ),
  ...exempt(
    'orchestrator/src/cleanup/cleanup.ts',
    ['68fa42668d0605e9'],
    'cleanup query composes the shared chain-score join fragment',
  ),
  ...exempt(
    'orchestrator/src/cleanup/run-leftover-sweep.ts',
    ['994f586af4c519f7'],
    'run leftover query composes the shared evidence closure and chain-score join fragments',
  ),
  ...exempt(
    'orchestrator/src/review/review-triage.ts',
    ['fab77a172a06e251'],
    'triage query interpolates a runtime-sized lens predicate',
  ),
  ...exempt(
    'orchestrator/src/record/record-cache-workflow.ts',
    [
      '56b2a34b8ba485c3',
      '9fffbcd033474363',
      '359674a134693aa6',
      '87346bb51f6017fb',
      '764abad5e1b3bc85',
      '74222371f3041d5f',
      '50db7b6422dca830',
      'e2d69fa23fa2e682',
      '22aa0009a8b0536d',
      'ffb81b533354b56b',
      '8ff2ae19909bbae6',
      '525ff9df0bc9b371',
      '71950e9a' + 'bd72fe10',
      '02a9a98054a3fd29',
      '753d5504d330efca',
      '29be386f82cbd855',
      '30c0302d2d1ef23d',
      '7f556ce9e6a8e41d',
    ],
    'workflow cache reconciliation interpolates one controlled table and foreign-key descriptor',
  ),
  ...exempt(
    'hub/src/migrations.ts',
    ['c7d23902db0900b2'],
    'hub cursor migration setup writes its transaction-local identity map input table',
  ),
  ...exempt(
    'orchestrator/src/workflow/versioned-lifecycle.ts',
    [
      'b514371662c5bb23',
      'b526810e2ce81e6d',
      '7cd8d4b30042e340',
      '90de0dc62f08efbb',
      '2eeef3319188bb82',
      '8e31c9d53b35d461',
      '342ba0a333bd0ef6',
      '6991d46e4b1f5e01',
      'f3a0f58a85373b06',
      '9dd0da2c7f3911e5',
      '770ceb4d7c522eb4',
      '0b9f7955e0a4d9c3',
      '25510d9793ce8cf9',
      '190853ad62347e0a',
      'f967bddbe7ee3ec2',
      'fc285c611b93a1ea',
    ],
    'versioned lifecycle helper interpolates its controlled workflow table descriptor',
  ),
  ...exempt(
    'orchestrator/src/doc/doc-read-store.ts',
    [
      '3498628f56f2fee4',
      '05f81e19badd9e47',
      'e656228abf466e19',
      '8fe195c1c889a2e8',
      '4293f027793c01fe',
      'da08d7d0f2a56296',
      'e168fab9f7f4d16d',
    ],
    'document reader composes scope-dependent select and join clauses',
  ),
  ...exempt(
    'orchestrator/src/run/live-run-member.ts',
    ['f7d638579a50675d'],
    'live-member query composes the canonical current-member join',
  ),
  ...exempt(
    'orchestrator/src/reclaim/reclaim.ts',
    ['de5582ccdd444087'],
    'reclaim query composes the shared run-voiding expression',
  ),
  ...exempt(
    'orchestrator/src/record/record-sync.ts',
    ['a8b771920b8319e4'],
    'record sync executes a query selected by hosted record kind',
  ),
  ...exempt(
    'hub/src/hosted-change-cache.ts',
    ['e187eb7cea1d262e', 'ca6bd2b5e54e9d61'],
    'cache helper interpolates its controlled cache table identifier',
  ),
  ...exempt(
    'hub/src/task-cache.ts',
    ['ca6bd2b5e54e9d61', 'e187eb7cea1d262e', 'f490ea925bd5b1f3'],
    'task cache helper interpolates controlled table and column descriptors',
  ),
  ...exempt(
    'hub/src/migrations.ts',
    [
      'af1c320e825c0607',
      'f5ab4b5264982dab',
      '8af00ad0d221eb05',
      '124dce990db65f45',
      '3347c6a9e054fd21',
    ],
    'schema introspection interpolates a quoted runtime identifier',
  ),
  ...exempt(
    'hub/src/migrations.ts',
    ['4ec7c53222c8a758', 'a29c2123a01df1d0'],
    'migration runner executes SQL loaded from journal files',
  ),
  ...exempt(
    'hub/src/migrations.ts',
    ['b2041b8ea9401e3a', '01327b044ca67dd7', 'e769288de6fcaf17'],
    'question identity input is prepared against the legacy and migration-staging schemas',
  ),
  ...exempt(
    'hub/src/db.ts',
    ['b2041b8ea9401e3a'],
    'question UUID migration preflight reads the legacy question number before 0036 rebuilds it',
  ),
  ...exempt(
    'hub/src/pending-hosted-edit.ts',
    ['f5e53a096b09bf92', '32d93769abfe79b5'],
    'hosted edit query composes its validated target descriptor',
  ),
  ...exempt(
    'hub/src/project-record-id.ts',
    ['bad37a0f763549ca'],
    'identity helper interpolates a validated project-bearing table name',
  ),
  ...exempt(
    'hub/src/fixture-question-reclaim.ts',
    ['bb95fd765e957183'],
    'transition helper runs only while migration task_new exists',
  ),
  ...exempt(
    'hub/src/task.ts',
    ['0dda1efcbf461147', '7760d25a5c81f210'],
    'transition helper runs only while migration task_new exists',
  ),
  ...exempt(
    'hub/src/task-identity.ts',
    ['4ec7c53222c8a758'],
    'task identity migration executes generated transition SQL',
  ),
]

function productionTypeScriptFiles(directory: string): string[] {
  const files: string[] = []
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'postgres') continue
    const path = resolve(directory, entry.name)
    if (entry.isDirectory()) files.push(...productionTypeScriptFiles(path))
    else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')) files.push(path)
  }
  return files
}

function unwrap(node: ts.Expression): ts.Expression {
  if (
    ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isTypeAssertionExpression(node)
  )
    return unwrap(node.expression)
  if (ts.isNonNullExpression(node)) return unwrap(node.expression)
  return node
}

function combinations(parts: string[][]): string[] {
  return parts.reduce<string[]>(
    (all, values) => all.flatMap((left) => values.map((right) => left + right)),
    [''],
  )
}

type ResolvedStrings = { values: string[]; interpolated: boolean }

/** A file that declares the identifier of a shared substitution instead of importing it. */
type SubstitutionRedefinition = { file: string; name: string; declaredIn: string }

const globalSubstitutionValues: Readonly<Record<string, readonly string[]>> = Object.fromEntries(
  Object.entries(GLOBAL_SUBSTITUTIONS).map(([name, entry]) => [name, entry.values]),
)

/**
 * The names a file may not declare itself: every global substitution the file does not own and its
 * own catalogue does not supply, since the substitution would otherwise prepare SQL that file never
 * writes.
 */
function substitutionRedefinitions(input: {
  fileName: string
  constants: Map<string, ts.Expression>
  catalogue: Readonly<Record<string, readonly string[]>>
}): SubstitutionRedefinition[] {
  const redefinitions: SubstitutionRedefinition[] = []
  for (const name of input.constants.keys()) {
    const substitution = GLOBAL_SUBSTITUTIONS[name]
    if (!substitution || substitution.declaredIn === input.fileName) continue
    if (name in input.catalogue) continue
    redefinitions.push({ file: input.fileName, name, declaredIn: substitution.declaredIn })
  }
  return redefinitions
}

function mergeExpressions(
  expressions: ts.Expression[],
  constants: Map<string, ts.Expression>,
  substitutions: Readonly<Record<string, readonly string[]>>,
  seen: Set<string>,
  concatenate: boolean,
): ResolvedStrings | null {
  const values = expressions.map((item) => expressionStrings(item, constants, substitutions, seen))
  if (values.some((value) => value === null)) return null
  const resolved = values as ResolvedStrings[]
  return {
    values: concatenate
      ? combinations(resolved.map((value) => value.values))
      : [...new Set(resolved.flatMap((value) => value.values))],
    interpolated: resolved.some((value) => value.interpolated),
  }
}

function templateStrings(
  node: ts.TemplateExpression,
  constants: Map<string, ts.Expression>,
  substitutions: Readonly<Record<string, readonly string[]>>,
  seen: Set<string>,
): ResolvedStrings {
  const parts: string[][] = [[node.head.text]]
  for (const span of node.templateSpans) {
    const value = expressionStrings(span.expression, constants, substitutions, seen)
    parts.push(value?.values ?? ['NULL'], [span.literal.text])
  }
  return { values: combinations(parts), interpolated: true }
}

function expressionStrings(
  expression: ts.Expression,
  constants: Map<string, ts.Expression>,
  substitutions: Readonly<Record<string, readonly string[]>>,
  seen = new Set<string>(),
): ResolvedStrings | null {
  const node = unwrap(expression)
  if (ts.isStringLiteralLike(node) || ts.isNumericLiteral(node))
    return { values: [node.text], interpolated: false }
  if (ts.isIdentifier(node)) {
    const substituted = substitutions[node.text]
    if (substituted) return { values: [...substituted], interpolated: true }
    if (seen.has(node.text)) return null
    const initializer = constants.get(node.text)
    if (!initializer) return null
    return expressionStrings(initializer, constants, substitutions, new Set([...seen, node.text]))
  }
  if (ts.isConditionalExpression(node)) {
    return mergeExpressions([node.whenTrue, node.whenFalse], constants, substitutions, seen, false)
  }
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    return mergeExpressions([node.left, node.right], constants, substitutions, seen, true)
  }
  if (ts.isNoSubstitutionTemplateLiteral(node)) return { values: [node.text], interpolated: false }
  if (ts.isTemplateExpression(node)) return templateStrings(node, constants, substitutions, seen)
  return null
}

function sqlCallArgument(node: ts.Node): ts.Expression | null {
  if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return null
  if (!['query', 'prepare', 'exec'].includes(node.expression.name.text)) return null
  return node.arguments[0] ?? null
}

function addSqlArgument(input: {
  argument: ts.Expression
  source: ts.SourceFile
  fileName: string
  constants: Map<string, ts.Expression>
  substitutions: Readonly<Record<string, readonly string[]>>
  sites: SqlSite[]
  unresolved: UnresolvedSite[]
}): void {
  const { argument, source, fileName, constants, substitutions, sites, unresolved } = input
  const line = source.getLineAndCharacterOfPosition(argument.getStart(source)).line + 1
  const resolved = substitutions.$statements
    ? { values: [...substitutions.$statements], interpolated: true }
    : expressionStrings(argument, constants, substitutions)
  if (resolved) {
    for (const sql of resolved.values)
      if (SQL_START.test(sql))
        sites.push({ file: fileName, line, sql, interpolated: resolved.interpolated })
    return
  }
  const expression = argument.getText(source)
  const node = unwrap(argument)
  const namedSql =
    ts.isIdentifier(node) && /(?:sql|query|statement|executable|migration)/i.test(expression)
  if (namedSql || ts.isConditionalExpression(node) || ts.isTemplateExpression(node))
    unresolved.push({ file: fileName, line, expression })
}

function extractSqlSites(
  concern: Concern,
  catalogues: SqlCheckInput['catalogues'] = {},
): { sites: SqlSite[]; unresolved: UnresolvedSite[]; redefinitions: SubstitutionRedefinition[] } {
  const sites: SqlSite[] = []
  const unresolved: UnresolvedSite[] = []
  const redefinitions: SubstitutionRedefinition[] = []
  for (const file of productionTypeScriptFiles(concern.root)) {
    const fileName = relative(root, file)
    const source = ts.createSourceFile(
      file,
      readFileSync(file, 'utf8'),
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS,
    )
    const constants = new Map<string, ts.Expression>()
    const collect = (node: ts.Node): void => {
      if (ts.isVariableStatement(node) && node.declarationList.flags & ts.NodeFlags.Const)
        for (const declaration of node.declarationList.declarations)
          if (ts.isIdentifier(declaration.name) && declaration.initializer)
            constants.set(declaration.name.text, declaration.initializer)
      ts.forEachChild(node, collect)
    }
    collect(source)
    const catalogue = catalogues[fileName] ?? {}
    const substitutions = { ...globalSubstitutionValues, ...catalogue }
    redefinitions.push(...substitutionRedefinitions({ fileName, constants, catalogue }))
    const visit = (node: ts.Node): void => {
      const argument = sqlCallArgument(node)
      if (argument)
        addSqlArgument({
          argument,
          source,
          fileName,
          constants,
          substitutions,
          sites,
          unresolved,
        })
      ts.forEachChild(node, visit)
    }
    visit(source)
  }
  return { sites, unresolved, redefinitions }
}

function checkConcern(input: {
  concern: Concern
  catalogues: SqlCheckInput['catalogues']
  exemptionByKey: Map<string, SqlExemption>
  unused: Set<string>
  prepared: Record<ConcernName, number>
  skipped: Record<ConcernName, number>
  failures: string[]
}): void {
  const { concern, catalogues, exemptionByKey, unused, prepared, skipped, failures } = input
  const database = new Database(':memory:')
  try {
    concern.migrate(database)
    const extracted = extractSqlSites(concern, catalogues)
    for (const redefinition of extracted.redefinitions)
      failures.push(
        `${redefinition.file} declares ${redefinition.name}, which the check substitutes from ${redefinition.declaredIn}: import ${redefinition.name} from ${redefinition.declaredIn} instead of redefining it`,
      )
    const candidates = [
      ...extracted.sites.map((site) => ({ ...site, fingerprint: sqlFingerprint(site.sql) })),
      ...extracted.unresolved.map((site) => ({
        ...site,
        sql: site.expression,
        interpolated: false,
        fingerprint: sqlFingerprint(site.expression),
      })),
    ]
    for (const site of candidates) {
      const key = `${site.file}#${site.fingerprint}`
      if (!('expression' in site)) failures.push(...jsonGuardFailures(site))
      if (exemptionByKey.has(key)) {
        unused.delete(key)
        skipped[concern.name] += 1
      } else if ('expression' in site) {
        failures.push(
          `${site.file}:${site.line} unresolved SQL argument ${site.expression} [${site.fingerprint}]`,
        )
      } else {
        try {
          database.prepare(site.sql)
          prepared[concern.name] += 1
        } catch (error) {
          failures.push(
            `${site.file}:${site.line}${site.interpolated ? ' (interpolated)' : ''}: ${(error as Error).message} [${site.fingerprint}]`,
          )
        }
      }
    }
  } finally {
    database.close()
  }
}

function jsonGuardFailures(site: SqlSite): string[] {
  return detectUnsafeJsonGuards(site.sql).map((issue) => {
    const line = site.line + site.sql.slice(0, issue.offset).split('\n').length - 1
    return `${site.file}:${line}: ${JSON_GUARD_FAILURE}`
  })
}

function checkMigrationBackfillJsonGuards(concern: Concern, failures: string[]): void {
  if (!concern.migrations) return
  const directory = concern.migrations.folder
  for (const entry of concern.migrations.journal(directory)) {
    const file = resolve(directory, `${entry.tag}.sql`)
    const source = readFileSync(file, 'utf8')
    for (const { sql, offset } of splitMigrationSource(source).backfillBlocks) {
      for (const issue of detectUnsafeJsonGuards(sql)) {
        const line = source.slice(0, offset + issue.offset).split('\n').length
        failures.push(`${relative(root, file)}:${line}: ${JSON_GUARD_FAILURE}`)
      }
    }
  }
}

export function checkSqlLiteralSchemaWith(input: SqlCheckInput): {
  prepared: Record<ConcernName, number>
  skipped: Record<ConcernName, number>
  exemptions: SqlExemption[]
} {
  const prepared = { orchestrator: 0, hub: 0, shared: 0 }
  const skipped = { orchestrator: 0, hub: 0, shared: 0 }
  const failures: string[] = []
  const exemptions = input.exemptions ?? []
  const unused = new Set(exemptions.map(({ file, fingerprint }) => `${file}#${fingerprint}`))
  const exemptionByKey = new Map(
    exemptions.map((item) => [`${item.file}#${item.fingerprint}`, item]),
  )
  for (const concern of input.concerns) {
    checkConcern({
      concern,
      catalogues: input.catalogues,
      exemptionByKey,
      unused,
      prepared,
      skipped,
      failures,
    })
    checkMigrationBackfillJsonGuards(concern, failures)
  }
  for (const key of unused) failures.push(`stale SQL exemption: ${key}`)
  if (failures.length)
    throw new Error(
      `SQL literals do not prepare against the current schema:\n${failures.join('\n')}`,
    )
  return { prepared, skipped, exemptions: [...exemptions] }
}

function checkSqlLiteralSchema() {
  const referenceStatements = PROJECT_REFERENCES.map(
    ([key, , column, explicitTable]) =>
      `SELECT COUNT(*) AS n FROM ${explicitTable ?? key} WHERE ${column}=?`,
  )
  const referenceUpdateStatements = PROJECT_REFERENCES.map(
    ([key, , column, explicitTable]) =>
      `UPDATE ${explicitTable ?? key} SET ${column}=? WHERE ${column}=?`,
  )
  return checkSqlLiteralSchemaWith({
    concerns: [
      {
        name: 'shared',
        root: resolve(root, 'shared'),
        migrations: null,
        migrate: () => {},
      },
      {
        name: 'orchestrator',
        root: resolve(root, 'orchestrator/src'),
        migrations: {
          folder: orchestratorMigrationsFolder,
          journal: orchestratorMigrationJournal,
        },
        migrate: applyOrchestratorMigrations,
      },
      {
        name: 'hub',
        root: resolve(root, 'hub/src'),
        migrations: {
          folder: hubMigrationsFolder,
          journal: hubMigrationJournal,
        },
        migrate: (database) =>
          applyHubMigrations(database, undefined, {
            machine_id: '01990000-0000-7000-8000-000000000001',
          }),
      },
    ],
    exemptions: SQL_PREPARE_EXEMPTIONS,
    catalogues: {
      'orchestrator/src/database/migrations.ts': {
        MIGRATIONS_TABLE: [MIGRATIONS_TABLE],
      },
      'orchestrator/src/project/project-reference-counts.ts': {
        $statements: referenceStatements,
      },
      'orchestrator/src/project/project-relink.ts': {
        updateProjectReference: referenceUpdateStatements,
      },
    },
  })
}

if (import.meta.main) {
  const result = checkSqlLiteralSchema()
  console.log(
    `SQL literal schema: prepared ${result.prepared.orchestrator} orchestrator, ${result.prepared.hub} hub, and ${result.prepared.shared} shared statements; skipped ${result.skipped.orchestrator} orchestrator, ${result.skipped.hub} hub, and ${result.skipped.shared} shared sites`,
  )
  for (const exemption of result.exemptions)
    console.log(`  exempt ${exemption.file}#${exemption.fingerprint}: ${exemption.reason}`)
}
