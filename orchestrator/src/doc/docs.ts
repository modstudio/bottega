/**
 * Operator documents are scoped installation facts. Machine, agent, and job facts may be
 * injected; project and global facts are demand-only, while software instructions are canon.
 * Subject-bearing facts name one subject; resume briefs use the project and an epic or auto-<key> slug.
 */

import { assertDocSections } from '../../../shared/doc-sections.ts'
import {
  DOC_SCOPE_ALLOWS_OWNER,
  DOC_SCOPE_SUBJECT_KIND,
  type DocKind,
  type DocScope,
  type DocStatus,
} from '../../../shared/docs.ts'
import { renderRefusal } from '../../../shared/refusal.ts'
import { collectCanonLintInput as productionCanonLintInput } from '../canon/canon-files.ts'
import { type CanonRow, composeCanonRows } from '../canon/canon-hydrate.ts'
import { decideNextCanonSet, decideUserCanonImport } from '../canon/canon-write-gate.ts'
import { DEFAULT_PACK_BYTES } from '../canon/pack-budget.ts'
import {
  joinPackSections,
  packedCanonMarkdownFromRows,
  renderPackDocSection,
} from '../canon/pack-content.ts'
import { db, nowIso, writableDb } from '../database/db.ts'
import { JOBS } from '../jobs/jobs.ts'
import {
  type Project,
  projectAt,
  projectByName,
  projects,
  projectsIncludingRetired,
} from '../project/projects.ts'
import { recordDocArticleCompatibilityRefusal } from '../record/record-doc-transport-contract.ts'
import { applyRecordReadAuthority } from '../record/record-read-authority.ts'
import { applyRecordWriteAuthority } from '../record/record-write-authority.ts'
import { RefusalError } from '../refusal-error.ts'
import { passRefusal } from '../refusal-override/refusal-override-pass.ts'
import { isPassableRefusalCode } from '../refusal-override/refusal-override-policy.ts'
import {
  assertLocalArticleDelivery,
  type DocWriteContext,
  type DocWriteInput,
  hostedDocWriteFields,
  localRevisionArticleFields,
  localRevisionArticleReferences,
  resolveDocArticleFields,
} from './doc-article-fields.ts'
import {
  type DocWriteSpace,
  type DocWriteTarget,
  readDocForWrite,
  readDocRevision,
  readDocs,
  readSelectedDocTarget,
} from './doc-authoritative-read.ts'
import { assertDocBodyCommands, assertStoredDocBodyCommands } from './doc-command-check.ts'
import { resolveConsumeDocTarget } from './doc-consume-target.ts'
import { exportDocFiles, importDocFiles } from './doc-files.ts'
import { contextTaskOwner, hostedDocClient } from './doc-hosted-client.ts'
import { restoreHostedDocument } from './doc-hosted-restore.ts'
import { hostedUnmirroredDoc } from './doc-hosted-unmirrored.ts'
import {
  assertDocWriteRevisionForAuthority,
  hostedDocWriteOperation,
} from './doc-hosted-write-operation.ts'
import { isDocInjectedForRun } from './doc-injection.ts'
import { storedDocLintRefusal } from './doc-lint-adapter.ts'
import { canMirrorHostedDoc } from './doc-local-resolver.ts'
import {
  authoritativePackBudgetProjection,
  type PackBudgetProjection,
} from './doc-pack-budget-read.ts'
import { assertDocProse } from './doc-prose.ts'
import {
  type Doc,
  type DocRevision,
  getDocStore,
  listDocsStore,
  validDocScope,
} from './doc-read-store.ts'
import {
  assertLocalReferenceRestore,
  assertLocalReferenceWrite,
  assertLocalStoredReferenceWrite,
  skipsProseLint,
} from './doc-reference-write.ts'
import { docRefusalSubject } from './doc-refusal-subject.ts'
import * as rw from './doc-resume-write.ts'
import { docRewritePayload } from './doc-rewrite-payload.ts'
import { addSecretScanWarning, defaultDocSecretScanner, scanDocBody } from './doc-secret-scan.ts'
import {
  docSubjects,
  validateDocSubject,
  validateHistoricDocAddress,
  validDocSubjects,
} from './doc-subjects.ts'
import { docTreeWriteFields } from './doc-tree-write.ts'
import { docWithoutRevisionRefusal } from './doc-without-revision-refusal.ts'
import { assertWorkerDocStoreWriteAllowed } from './doc-write-guard.ts'
import { docWriteMissRefusal } from './doc-write-miss.ts'
import { hostedDocWriteDestination } from './doc-write-space.ts'
import { localDocumentLifecycle } from './local-doc-status.ts'
import { localParentRecordId, localRestoredParentSlug } from './local-doc-tree-service.ts'
import {
  commitDocConsume,
  commitDocRestore,
  commitDocSet,
  executeLocalDocConsume,
  executeLocalDocRestore,
  executeLocalDocSet,
} from './local-doc-write.ts'
import { packProjects } from './pack-projects.ts'

export type { Doc, DocRevision }
export type ConsumedDoc = Doc & { already_consumed: boolean }
type WrittenDoc = Doc & { writeWarnings?: string[] }

import { resumeFrontmatter } from './doc-resume-frontmatter.ts'
import { assertLocalRevisionWrite } from './doc-revision-store.ts'
import {
  addCanonWriteWarnings,
  canonFindingsRefusal,
  canonFindingWarnings,
  consumeDocBody,
  type DocDelivery,
  docWriteProjectName,
  forcedDocDelivery,
  globalCanonWriteTargets,
  injectPackBudgetRefusal,
  refuseOversizedInject,
  refuseOwnedDocAddress,
  refuseProjectOrGlobalInject,
  refuseSettingsAddress,
  refuseSettingsBody,
  userCanonWriteTargets,
} from './doc-write-allowed.ts'
import { hostedDocWriteIdentity, resolvedDocWriteIdentity } from './doc-write-identity.ts'

export type { DocWriteContext } from './doc-article-fields.ts'

const getDoc = getDocStore
const listDocs = listDocsStore

async function assertSetDocAllowed(input: DocWriteInput): Promise<void> {
  assertWorkerDocStoreWriteAllowed('setDoc')
  if (input.scope !== 'resume') return
  const refusal = rw.resumeWriteRefusal(input.slug, input.body, resumeFrontmatter(input.body))
  if (refusal) throw new Error(refusal)
}

type DocWriteAllowedInput = DocWriteInput & { delivery: 'inject' | 'demand' }

async function assertRestoredDocWriteAllowed(input: DocWriteAllowedInput): Promise<string[]> {
  const warnings = await assertDocWriteAllowed(input)
  if (input.scope !== 'resume') return warnings
  const refusal = rw.resumeRestoreRefusal(
    rw.resumeWriteRefusal(input.slug, input.body, resumeFrontmatter(input.body)),
  )
  if (refusal) throw new Error(refusal)
  return warnings
}

async function authoritativeInjectedDocsForPack(
  job: string,
  projectName: string | null,
): Promise<Doc[]> {
  const rows = await Promise.all([
    readDocs({ scope: 'global', subject: null, status: 'current', delivery: 'inject' }),
    readDocs({ scope: 'job', subject: job, status: 'current', delivery: 'inject' }),
    readDocs({
      scope: 'project',
      subject: projectName,
      status: 'current',
      delivery: 'inject',
    }),
  ])
  return rows.flat().filter((doc) => isDocInjectedForRun(doc, job, projectName))
}

type PackSizeInput = {
  scope: string
  subject: string | null
  owner?: string | null
  slug: string
  title: string
  body: string
  delivery?: 'inject' | 'demand'
}

type PackProject = { name: string; path: string; subject: string | null }

function assertIndividualInjectSize(input: PackSizeInput): void {
  if (input.delivery !== 'inject') return
  const current = db().query('SELECT COALESCE(MAX(bytes), 0) AS bytes FROM canon_pack').get() as {
    bytes: number
  }
  const subject = docRefusalSubject(input)
  const refusal = refuseOversizedInject({
    scope: input.scope,
    delivery: 'inject',
    body: input.body,
    packBytes: current.bytes,
    refusalSubject: subject,
  })
  if (!refusal || passRefusal('doc.oversized-inject', subject)) return
  throw new Error(renderRefusal(refusal))
}

function affectedPackProjects(input: PackSizeInput, projectRows: PackProject[]): PackProject[] {
  if (input.scope === 'canon') {
    return input.subject === null
      ? projectRows
      : projectRows.filter((project) => project.name === input.subject)
  }
  if (input.scope === 'project') {
    return projectRows.filter((project) => project.name === input.subject)
  }
  return projectRows.length ? projectRows : [{ name: '_', path: process.cwd(), subject: null }]
}

function canonForPackWrite(
  input: PackSizeInput,
  projectName: string,
  identity: string,
  globalRows: Doc[],
  projectRows: Doc[],
) {
  const globalCanon = globalRows.filter(
    (doc) => `${doc.scope}/${doc.subject ?? '_'}/${doc.slug}` !== identity,
  )
  const projectCanon = projectRows.filter(
    (doc) => `${doc.scope}/${doc.subject ?? '_'}/${doc.slug}` !== identity,
  )
  if (input.scope !== 'canon') {
    return packedCanonMarkdownFromRows(projectName, globalCanon, projectCanon)
  }
  const proposed = { subject: input.subject, slug: input.slug, body: input.body }
  return packedCanonMarkdownFromRows(
    projectName,
    input.subject === null ? [...globalCanon, proposed] : globalCanon,
    input.subject === projectName ? [...projectCanon, proposed] : projectCanon,
  )
}

function packBudgetRefusalFor(
  input: PackSizeInput,
  project: PackProject,
  jobName: string,
  projection: PackBudgetProjection,
): string | null {
  const identity = `${input.scope}/${input.subject ?? '_'}/${input.slug}`
  const selected = [
    ...projection.globalDocs,
    ...(projection.jobDocs.get(jobName) ?? []),
    ...(project.subject ? (projection.projectDocs.get(project.subject) ?? []) : []),
  ]
    .filter((doc) => isDocInjectedForRun(doc, jobName, project.subject))
    .filter((doc) => `${doc.scope}/${doc.subject ?? '_'}/${doc.slug}` !== identity)
  const canon = canonForPackWrite(
    input,
    project.name,
    identity,
    projection.globalCanon,
    project.subject ? (projection.projectCanon.get(project.subject) ?? []) : [],
  )
  return injectPackBudgetRefusal({
    job: jobName,
    project: project.name,
    ceiling: JOBS[jobName]?.packBytes ?? DEFAULT_PACK_BYTES,
    canonMarkdown: canon.markdown,
    canonTiers: [
      { label: 'always-on', bytes: canon.alwaysOnBytes },
      { label: 'context-index', bytes: canon.contextIndexBytes },
    ],
    current: selected.map((doc) => ({
      identity: `${doc.scope}/${doc.subject ?? '_'}/${doc.slug}`,
      title: doc.title,
      body: doc.body,
    })),
    proposed:
      input.delivery === 'inject' ? { identity, title: input.title, body: input.body } : undefined,
  })
}

async function assertPackSize(input: PackSizeInput): Promise<void> {
  assertIndividualInjectSize(input)
  if (input.scope === 'canon' && input.owner) return
  const measuresPack =
    input.scope === 'canon' ||
    (input.delivery === 'inject' && ['global', 'job', 'project'].includes(input.scope))
  if (!measuresPack) return
  const registered = projectsIncludingRetired()
  const addressesOneProject =
    input.scope === 'project' || (input.scope === 'canon' && input.subject !== null)
  const projectRows = addressesOneProject ? registered : packProjects(registered)
  const projectsToCheck = affectedPackProjects(
    input,
    projectRows.map((project) => ({ ...project, subject: project.name })),
  )
  const jobsToCheck = input.scope === 'job' && input.subject ? [input.subject] : Object.keys(JOBS)
  const projection = await authoritativePackBudgetProjection(
    projectsToCheck.flatMap(({ subject }) => (subject ? [subject] : [])),
    jobsToCheck,
  )
  for (const project of projectsToCheck) {
    for (const jobName of jobsToCheck) {
      const refusal = packBudgetRefusalFor(input, project, jobName, projection)
      if (refusal) throw new Error(refusal)
    }
  }
}

export function validateDocAddressFilter(filter: { scope?: string; subject?: string }): void {
  if (filter.scope === undefined) return
  validDocScope(filter.scope)
  if (filter.subject === undefined) return
  validateDocSubject(filter.scope, filter.subject)
}

function validate(scope: string, subject: string | null, slug: string): asserts scope is DocScope {
  validateHistoricDocAddress(scope, slug)
  if (DOC_SCOPE_ALLOWS_OWNER[scope] && subject === null) return
  const subjectKind = DOC_SCOPE_SUBJECT_KIND[scope]
  if (subjectKind === null) {
    if (subject !== null) throw new Error(`${scope} docs take no subject; remove --subject`)
    return
  }
  if (!subject)
    throw new Error(`${scope} docs require --subject; valid values: ${validDocSubjects(scope)}`)
  validateDocSubject(scope, subject)
}

export { readHostedUserSettingsDocuments } from './doc-hosted-client.ts'
export { signedInDocOwner } from './doc-owner.ts'
export { docSubjects }

const currentCanon = { scope: 'canon', status: 'current' } as const
function ownedCanonWriteFindings(global: CanonRow[], current: CanonRow[], next: CanonRow[]) {
  const surroundings = userCanonWriteTargets(projects()).map((target) => ({
    global,
    project: target ? listDocs({ ...currentCanon, subject: target.name }) : [],
  }))
  return decideUserCanonImport({ current, next, surroundings }).findings
}

function assertOwnedCanonWriteAllowed(input: DocWriteInput & { owner: string }): string[] {
  const global = listDocs({ ...currentCanon, subject: null })
  const user = listDocs({ ...currentCanon, subject: null, owner: input.owner })
  const changedRows = input.canonSet ?? [
    ...user.filter(({ slug }) => slug !== input.slug),
    { slug: input.slug, body: input.body },
  ]
  const findings = ownedCanonWriteFindings(global, user, changedRows)
  const refusal = canonFindingsRefusal(findings)
  if (refusal && !input.allowCanonBootstrap) throw new Error(refusal)
  return canonFindingWarnings(findings)
}

function assertCanonWriteAllowed(input: DocWriteInput): string[] {
  if (input.scope !== 'canon') return []
  if (input.owner) {
    return assertOwnedCanonWriteAllowed({ ...input, owner: input.owner })
  }
  const project = input.subject ? projectByName(input.subject)! : null
  const global = listDocs({ ...currentCanon, subject: null })
  const projectRows = input.subject ? listDocs({ ...currentCanon, subject: input.subject }) : []
  const changedRows = input.canonSet ?? [
    ...(project ? projectRows : global).filter(({ slug }) => slug !== input.slug),
    { slug: input.slug, body: input.body },
  ]
  const next = composeCanonRows(
    (project ? global : changedRows).map((row) => ({ ...row, subject: null })),
    [],
    (project ? changedRows : projectRows).map((row) => ({
      ...row,
      subject: project?.name ?? '',
    })),
  ).map(({ slug, body }) => ({ slug, body }))
  const projectsToCheck = project ? [project] : globalCanonWriteTargets(projects())
  const decisions = projectsToCheck.map((target) => {
    if (!target) {
      const findings = decideNextCanonSet({
        current: global.map(({ slug, body }) => ({ slug, body })),
        next,
      })
      return { refusal: canonFindingsRefusal(findings), warnings: canonFindingWarnings(findings) }
    }
    const targetProjectRows = listDocs({ ...currentCanon, subject: target.name })
    const targetCurrent = composeCanonRows(global, [], targetProjectRows).map(({ slug, body }) => ({
      slug,
      body,
    }))
    const targetNext = project
      ? next
      : composeCanonRows(
          changedRows.map((row) => ({ ...row, subject: null })),
          [],
          targetProjectRows,
        ).map(({ slug, body }) => ({ slug, body }))
    const root = input.canonTree?.project.name === target.name ? input.canonTree.root : target.path
    const collected = (input.collectCanonLintInput ?? productionCanonLintInput)(root)
    const findings = decideNextCanonSet({
      current: targetCurrent,
      next: targetNext,
      trackedPaths: collected.trackedPaths,
      packageScripts: collected.packageScripts,
      sourceTexts: collected.sourceTexts,
    })
    return { refusal: canonFindingsRefusal(findings), warnings: canonFindingWarnings(findings) }
  })
  const refusal = decisions.find(({ refusal: value }) => value)?.refusal
  if (refusal && !input.allowCanonBootstrap) throw new Error(refusal)
  return [...new Set(decisions.flatMap(({ warnings }) => warnings))]
}

async function assertDocWriteAllowed(input: DocWriteAllowedInput): Promise<string[]> {
  const inject = refuseProjectOrGlobalInject(input.scope, input.delivery)
  if (inject) throw new Error(inject)
  const settings = refuseSettingsBody(input.scope, input.body)
  if (settings) throw new Error(settings)
  await assertPackSize(input)
  return assertCanonWriteAllowed(input)
}

export { summarizeDocLint } from './doc-lint.ts'
export {
  lintStoredDoc,
  storedDocWarnings,
} from './doc-lint-adapter.ts'

function assertDocLint(input: DocWriteInput, prior: Doc | null): void {
  assertLocalReferenceWrite(prior, input)
  if (skipsProseLint(prior, input)) return
  const refusal = storedDocLintRefusal(input, prior, input.canonTree)
  if (!refusal) return
  const code = refusal.code
  const subject = docRefusalSubject(input)
  if (code && isPassableRefusalCode(code) && passRefusal(code, subject)) return
  throw new RefusalError(refusal)
}

async function docWriteState(
  input: DocWriteInput,
): Promise<{ owner: string | null; target: DocWriteTarget }> {
  const owner = input.owner ?? null
  return { owner, target: await readDocForWrite(input.scope, input.subject, input.slug, owner) }
}

const hostedDocWriteClient = (input: DocWriteInput, target: DocWriteTarget) =>
  hostedDocClient(input.scope, input.subject, {
    owner: contextTaskOwner(input.contextTask),
    destinationSpaceId: hostedDocWriteDestination(
      target,
      `${input.scope}/${input.subject ?? '_'}/${input.slug}`,
    ),
  })

const hostedExistingDocClient = (
  scope: string,
  subject: string | null,
  slug: string,
  target: DocWriteTarget,
) =>
  hostedDocClient(scope, subject, {
    destinationSpaceId: hostedDocWriteDestination(target, `${scope}/${subject ?? '_'}/${slug}`),
  })

function assertDocAddressWriteAllowed(input: DocWriteInput): void {
  writableDb()
  const refusal =
    refuseOwnedDocAddress(input.scope, input.subject, input.owner) ??
    refuseSettingsAddress(input.scope, input.subject, input.owner)
  if (refusal) throw new Error(refusal)
  validate(input.scope, input.subject, input.slug)
}

function docWritePrelude(input: DocWriteInput) {
  return [scanDocBody(input, defaultDocSecretScanner), resolvedDocWriteIdentity(input)] as const
}

function assertHostedDocCompatible(
  input: Parameters<Awaited<ReturnType<typeof hostedDocWriteClient>>['upsertDoc']>[0],
  result: Awaited<ReturnType<Awaited<ReturnType<typeof hostedDocWriteClient>>['upsertDoc']>>,
): void {
  const refusal = recordDocArticleCompatibilityRefusal([input], result)
  if (refusal) throw new Error(refusal)
}

async function resolvedDocWriteState(
  input: DocWriteInput,
  supplied?: { owner: string | null; target: DocWriteTarget },
) {
  const { owner, target } = supplied ?? (await docWriteState(input))
  const prior = target.doc
  assertDocWriteRevisionForAuthority(input, prior?.revision ?? null, prior === null)
  return { owner, target, prior }
}

function effectiveDocDelivery(
  input: DocWriteInput,
  owner: string | null,
  prior: DocWriteTarget['doc'],
  kind: DocKind,
): DocDelivery {
  return (
    forcedDocDelivery({ scope: input.scope, subject: input.subject, owner, slug: input.slug }) ??
    input.delivery ??
    prior?.delivery ??
    (prior === null && kind === 'article' ? 'demand' : 'inject')
  )
}

function hostedDocIsUnmirrored(
  target: DocWriteTarget,
  address: { scope: string; subject: string | null; owner: string | null; slug: string },
  recordId: string,
  requiresPrior = false,
) {
  if (target.explicitSpace) return !canMirrorHostedDoc(db(), address, recordId)
  const { scope, subject, owner, slug } = address
  return !getDoc(scope, subject, slug, owner) && (!requiresPrior || target.doc !== null)
}

async function writeDocWithOp(
  input: DocWriteInput,
  requestedOp?: 'import',
  suppliedState?: { owner: string | null; target: DocWriteTarget },
): Promise<WrittenDoc> {
  const [secretScan, identity] = docWritePrelude(input)
  const { owner, target, prior } = await resolvedDocWriteState(input, suppliedState)
  const kind = input.kind ?? prior?.kind ?? 'working'
  const delivery = effectiveDocDelivery(input, owner, prior, kind)
  const projectName = docWriteProjectName(input.scope, input.subject)
  const spaceId = target.explicitSpace?.spaceId
  const articleFields = await resolveDocArticleFields(input, prior, kind, projectName, spaceId)
  const tree = await docTreeWriteFields(input, prior, target.explicitSpace)
  assertDocBodyCommands(input, { kind, form: articleFields.form, audiences: tree.audiences })
  const lifecycle = localDocumentLifecycle(input, prior)
  assertLocalArticleDelivery(input, delivery, kind)
  const canonWarnings = await assertDocWriteAllowed({ ...input, delivery })
  assertDocLint(input, prior)
  await assertDocProse(input, prior)
  const written = await applyRecordWriteAuthority({
    local: () =>
      executeLocalDocSet({
        ...input,
        owner,
        prior,
        projectId: projectName ? projectByName(input.subject!)!.recordId : null,
        delivery,
        ...tree,
        ...lifecycle,
        ...articleFields,
        requestedOp,
        identity,
      }),
    hosted: async () => {
      const client = await hostedDocWriteClient(input, target)
      const hostedInput: Parameters<typeof client.upsertDoc>[0] = {
        scope: input.scope,
        subject: input.subject,
        owner,
        slug: input.slug,
        title: input.title,
        body: input.body,
        delivery,
        audiences: tree.audiences,
        parentRecordId: tree.parentId,
        position: tree.position,
        featured: tree.featured,
        kind,
        ...hostedDocWriteFields(input, articleFields),
        status: lifecycle.status,
        replacementSlug: lifecycle.replacementSlug,
        projectName,
        ...hostedDocWriteIdentity(identity),
        op: hostedDocWriteOperation(requestedOp, prior, input.expectedRevision),
        id: prior?.record_id ?? undefined,
        expectedRevision: input.expectedRevision ?? prior?.revision ?? undefined,
      }
      const hosted = await client.upsertDoc(hostedInput)
      assertHostedDocCompatible(hostedInput, hosted)
      if (hostedDocIsUnmirrored(target, { ...input, owner }, hosted.id, true)) {
        return hostedUnmirroredDoc({
          prior,
          write: { ...input, scope: input.scope as DocScope },
          owner,
          recordId: hosted.id,
          revisionId: hosted.revisionId,
          updatedAt: nowIso(),
          delivery,
          kind,
          tree,
          lifecycle,
          article: articleFields,
        })
      }
      return commitDocSet({
        ...input,
        owner,
        projectId: projectName ? projectByName(input.subject!)!.recordId : null,
        delivery,
        ...tree,
        ...lifecycle,
        ...articleFields,
        requestedOp,
        identity,
        recordId: hosted.id,
        revisionId: hosted.revisionId,
        revisionPolicy: 'record-accepted',
      })
    },
  })
  return addSecretScanWarning(addCanonWriteWarnings(written, canonWarnings), input, secretScan)
}

async function setDocWithOp(
  input: DocWriteInput,
  requestedOp?: 'import',
  suppliedState?: { owner: string | null; target: DocWriteTarget },
): Promise<WrittenDoc> {
  assertDocAddressWriteAllowed(input)
  return writeDocWithOp(input, requestedOp, suppliedState)
}

type DocSetInput = Omit<DocWriteInput, 'subject'> & { subject: string | null | undefined }

async function setResolvedDoc(
  input: DocWriteInput,
  target: DocWriteTarget,
  owner: string | null,
): Promise<WrittenDoc> {
  const prior = target.doc
  await assertSetDocAllowed(input)
  const refusal = rw.resumeConsumptionWriteRefusal(input, prior?.body ?? null)
  if (refusal) throw new Error(refusal)
  return setDocWithOp(input, undefined, { owner, target })
}

export async function setDoc(
  input: DocSetInput,
  selectedSpace?: DocWriteSpace,
  suppliedTarget?: DocWriteTarget,
): Promise<Doc & { writeWarnings?: string[] }> {
  assertWorkerDocStoreWriteAllowed('setDoc')
  const owner = input.owner ?? null
  const target =
    suppliedTarget ??
    (await readDocForWrite(input.scope, input.subject, input.slug, owner, selectedSpace))
  const prior = target.doc
  const resolvedInput: DocWriteInput = {
    ...input,
    subject: prior?.subject ?? input.subject ?? null,
  }
  return setResolvedDoc(resolvedInput, target, owner)
}

export async function setDocStatus(
  scope: string,
  subject: string | null | undefined,
  slug: string,
  status: DocStatus,
  replacementSlug: string | null | undefined,
  context: DocWriteContext,
  owner: string | null = null,
  selectedSpace?: DocWriteSpace,
  suppliedTarget?: DocWriteTarget,
): Promise<Doc> {
  const target =
    suppliedTarget ?? (await readDocForWrite(scope, subject, slug, owner, selectedSpace))
  const current = target.doc
  if (!current) throw new Error(docWriteMissRefusal(scope, subject, slug, owner, selectedSpace))
  return setResolvedDoc(
    {
      ...docRewritePayload(current),
      status,
      replacementSlug,
      ...context,
    },
    target,
    owner,
  )
}

export async function importDoc(
  input: {
    scope: string
    subject: string | null
    slug: string
    title: string
    body: string
    delivery?: 'inject' | 'demand'
  } & DocWriteContext,
): Promise<Doc> {
  assertWorkerDocStoreWriteAllowed('importDoc')
  return setDocWithOp(input, 'import')
}

/**
 * Consuming a resume changes metadata inside a body whose exact text is the
 * recovery artifact. Patch only the three named fields instead of parsing and
 * serializing YAML, which would rewrite unrelated whitespace and ordering.
 */
export async function consumeDoc(
  scope: string,
  /** Absent resolves the only stored match, as getDoc does. */
  requestedSubject: string | null | undefined,
  slug: string,
  context: DocWriteContext,
  suppliedTarget?: DocWriteTarget,
  selectedSpace?: DocWriteSpace,
): Promise<ConsumedDoc> {
  assertWorkerDocStoreWriteAllowed('consumeDoc')
  writableDb()
  validateHistoricDocAddress(scope, slug)
  const identity = resolvedDocWriteIdentity(context)
  const target =
    suppliedTarget === undefined
      ? await resolveConsumeDocTarget(scope, requestedSubject, slug, selectedSpace)
      : suppliedTarget
  const doc = target.doc
  if (!doc) throw new Error(docWriteMissRefusal(scope, requestedSubject, slug, null, selectedSpace))
  assertLocalStoredReferenceWrite(doc)
  const consumedAt = nowIso()
  let patched: { body: string; alreadyConsumed: boolean }
  try {
    patched = consumeDocBody(doc.body, consumedAt, identity.session ?? identity.author)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(`${scope} doc "${slug}" ${message.replace(/^document /, '')}`)
  }
  if (patched.alreadyConsumed) return { ...doc, already_consumed: true }
  assertDocSections(patched.body, doc.audiences)
  assertLocalRevisionWrite(
    { scope, subject: doc.subject, slug: doc.slug, expectedRevision: context.expectedRevision },
    doc.revision,
    false,
  )
  return applyRecordWriteAuthority({
    local: () =>
      executeLocalDocConsume({
        scope,
        subject: doc.subject,
        owner: null,
        slug,
        doc,
        body: patched.body,
        consumedAt,
        identity,
        ...context,
      }),
    hosted: async () => {
      const client = await hostedExistingDocClient(doc.scope, doc.subject, doc.slug, target)
      let recordId = doc.record_id
      let hostedExpected = context.expectedRevision ?? doc.revision ?? undefined
      if (!recordId) {
        const created = await client.upsertDoc({
          scope: doc.scope,
          subject: doc.subject,
          slug: doc.slug,
          title: doc.title,
          body: doc.body,
          delivery: doc.delivery,
          audiences: doc.audiences,
          parentRecordId: localParentRecordId(doc),
          position: doc.position,
          featured: doc.featured,
          projectName: docWriteProjectName(doc.scope, doc.subject),
          ...hostedDocWriteIdentity(identity),
          expectedRevision: context.expectedRevision,
        })
        recordId = created.id
        hostedExpected = created.revisionId
      }
      const hosted = await client.consumeDoc(recordId, {
        ...hostedDocWriteIdentity(identity),
        expectedRevision: hostedExpected,
      })
      if (hosted.alreadyConsumed) return { ...doc, already_consumed: true }
      if (
        hostedDocIsUnmirrored(target, { scope, subject: doc.subject, owner: null, slug }, hosted.id)
      ) {
        return hostedUnmirroredDoc({
          prior: doc,
          body: patched.body,
          revisionId: hosted.revisionId,
          alreadyConsumed: false,
        })
      }
      return commitDocConsume({
        scope,
        subject: doc.subject,
        owner: null,
        slug,
        body: patched.body,
        consumedAt,
        identity,
        ...context,
        recordId: hosted.id,
        revisionId: hosted.revisionId,
        revisionPolicy: 'record-accepted',
      })
    },
  })
}

export type InjectedDoc = Doc & { revision_id: string }

export async function docsForRun(input: {
  job: string
  cwd: string
  project?: Project | null
}): Promise<InjectedDoc[]> {
  const project = input.project === undefined ? projectAt(input.cwd) : input.project
  const docs = await authoritativeInjectedDocsForPack(input.job, project?.name ?? null)
  return docs.map((doc) => {
    const revisionId = doc.revision
    if (!revisionId) {
      throw docWithoutRevisionRefusal(doc, 'run')
    }
    return { ...doc, revision_id: revisionId }
  })
}

export function docsMarkdown(docs: Doc[]): string {
  return joinPackSections(...docs.map(renderPackDocSection))
}

export function exportDocs(dir: string): number {
  return exportDocFiles(dir, listDocs())
}

export type ImportDocsResult = { count: number; writeWarnings: string[] }

export async function importDocs(
  dir: string,
  context: DocWriteContext,
  selection?: { space: DocWriteSpace; verifyProject(project: string): Promise<void> },
): Promise<ImportDocsResult> {
  assertWorkerDocStoreWriteAllowed('importDocs')
  writableDb()
  resolvedDocWriteIdentity(context)
  const writeWarnings: string[] = []
  const write: Parameters<typeof importDocFiles>[1] = async (doc) => {
    const target = selection
      ? await readSelectedDocTarget(doc.scope, doc.subject, doc.slug, null, selection.space)
      : await readDocForWrite(doc.scope, doc.subject, doc.slug)
    const written = await setDocWithOp(
      {
        ...doc,
        ...context,
        expectedRevision: target.doc?.revision ?? undefined,
      },
      'import',
      { owner: null, target },
    )
    writeWarnings.push(...(written.writeWarnings ?? []))
  }
  if (!selection) return { count: await importDocFiles(dir, write), writeWarnings }
  const documents: Array<Parameters<typeof write>[0]> = []
  await importDocFiles(dir, async (doc) => {
    documents.push(doc)
  })
  const owners = new Set(
    documents.flatMap(({ scope, subject }) => docWriteProjectName(scope, subject) ?? []),
  )
  for (const project of owners) await selection.verifyProject(project)
  for (const doc of documents) await write(doc)
  return { count: documents.length, writeWarnings }
}

function isAddressRevision(
  revision: DocRevision,
  scope: string,
  subject: string | null,
  owner: string | null,
  slug: string,
) {
  return (
    revision.scope === scope &&
    revision.subject === subject &&
    revision.owner === owner &&
    revision.slug === slug
  )
}

function restoredRevisionWriteFields(revision: DocRevision) {
  return {
    title: revision.title,
    body: revision.body,
    delivery: revision.delivery,
    status: revision.status,
    kind: revision.kind,
    ...localRevisionArticleFields(revision),
    replacementSlug: revision.replacement_slug,
  }
}

async function restoredParentSlug(
  scope: string,
  subject: string | null,
  slug: string,
  parentId: string | null,
  selected?: DocWriteSpace,
): Promise<string | null> {
  return applyRecordReadAuthority({
    local: () => localRestoredParentSlug({ scope, subject, slug, parentId }),
    hosted: async () =>
      parentId === null
        ? null
        : ((await readDocs({ scope, subject }, undefined, selected)).find(
            ({ record_id }) => record_id === parentId,
          )?.slug ?? null),
  })
}

async function restoreAndMirrorHostedDoc(
  address: Parameters<typeof restoreHostedDocument>[1],
  state: Parameters<typeof restoreHostedDocument>[2],
  target: DocWriteTarget,
  input: Omit<Parameters<typeof commitDocRestore>[0], 'recordId' | 'revisionId' | 'revisionPolicy'>,
) {
  const { scope, subject, slug, owner } = address
  const { current, revision, tree } = state
  const client = await hostedExistingDocClient(scope, subject, slug, target)
  const hosted = await restoreHostedDocument(client, address, state)
  const identifiers = { recordId: hosted.id, revisionId: hosted.revisionId }
  if (target.explicitSpace && !canMirrorHostedDoc(db(), address, hosted.id)) {
    return hostedUnmirroredDoc({
      prior: current,
      write: revision,
      owner,
      ...identifiers,
      updatedAt: nowIso(),
      delivery: revision.delivery,
      kind: revision.kind,
      tree,
      lifecycle: { status: revision.status, replacementSlug: revision.replacement_slug },
      article: localRevisionArticleFields(revision),
    })
  }
  return commitDocRestore({ ...input, ...identifiers, revisionPolicy: 'record-accepted' })
}

export async function restoreDoc(
  scope: string,
  subject: string | null,
  slug: string,
  revisionId: string,
  context: DocWriteContext & { suppliedRead?: { revision: DocRevision } },
  owner: string | null = null,
  selected?: DocWriteSpace,
): Promise<Doc & { writeWarnings?: string[] }> {
  assertWorkerDocStoreWriteAllowed('restoreDoc')
  writableDb()
  validateHistoricDocAddress(scope, slug)
  const identity = resolvedDocWriteIdentity(context)
  const revision =
    context.suppliedRead?.revision ?? (await readDocRevision(revisionId, owner, scope, subject))
  if (!revision || !isAddressRevision(revision, scope, subject, owner, slug)) {
    throw new Error(`no revision ${revisionId} for ${scope}/${subject ?? '_'}/${slug}`)
  }
  const target = selected
    ? await readSelectedDocTarget(scope, subject, slug, owner, selected, true)
    : await readDocForWrite(scope, subject, slug, owner)
  const current = target.doc
  const expectedCurrent = target.currentRevision ?? current?.revision ?? null
  assertLocalReferenceRestore(current, revision)
  assertLocalRevisionWrite(
    { scope, subject, slug, expectedRevision: context.expectedRevision },
    expectedCurrent,
    false,
  )
  const canonWarnings = await assertRestoredDocWriteAllowed({
    scope,
    subject,
    owner,
    slug,
    title: revision.title,
    body: revision.body,
    delivery: revision.delivery,
    ...context,
  })
  assertDocLint(
    {
      scope,
      subject,
      owner,
      slug,
      title: revision.title,
      body: revision.body,
      delivery: revision.delivery,
      kind: revision.kind,
      status: revision.status,
      ...localRevisionArticleReferences(revision),
      ...context,
    },
    current,
  )
  const projectName = docWriteProjectName(scope, subject)
  const projectId = projectName ? (projectByName(subject!)?.recordId ?? null) : null
  const parentSlug = await restoredParentSlug(
    scope,
    subject,
    slug,
    revision.parent_record_id,
    selected,
  )
  const tree = await docTreeWriteFields(
    {
      scope,
      subject,
      owner,
      slug,
      audiences: revision.audiences,
      parentSlug,
      position: revision.position,
      featured: revision.featured,
      ...context,
    },
    current,
    selected,
  )
  assertStoredDocBodyCommands(revision, tree.audiences, scope)
  return applyRecordWriteAuthority({
    // A removed local document needs a new UUID; its history remains continuous by address.
    local: () =>
      executeLocalDocRestore({
        scope,
        subject,
        owner,
        slug,
        liveRecordId: current?.record_id,
        projectId,
        ...restoredRevisionWriteFields(revision),
        ...tree,
        identity,
        ...context,
      }),
    hosted: () =>
      restoreAndMirrorHostedDoc(
        { scope, subject, slug, owner, projectName },
        { current, revision, tree, identity, expectedRevision: context.expectedRevision },
        target,
        {
          scope,
          subject,
          owner,
          slug,
          projectId,
          ...restoredRevisionWriteFields(revision),
          ...tree,
          identity,
          ...context,
        },
      ),
  }).then((restored) => addCanonWriteWarnings(restored, canonWarnings))
}
