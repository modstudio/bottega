// concern: doc-write-allowed
/** Pure document write decisions. Must not know stores, filesystems, HTTP, or CLI. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import {
  DOC_SCOPE_ALLOWS_OWNER,
  type DocKind,
  type DocScope,
  docScopeHasProjectSubject,
} from '../../../shared/docs.ts'
import { isOversizedInject, MAX_INJECT_DOC_BYTES } from '../../../shared/inject-doc-size.ts'
import { type Refusal, refusal, renderRemedyLine } from '../../../shared/refusal.ts'
import { userCanonSlugTier, userCanonTierAlwaysOn } from '../../../shared/user-canon-home.ts'
import { composeCanonRows } from '../canon/canon-hydrate.ts'
import {
  type CanonFinding,
  type CanonSourceText,
  refusingCanonFindings,
  warningCanonFindings,
} from '../canon/canon-lint.ts'
import { decideNextCanonSet } from '../canon/canon-write-gate.ts'
import { DEFAULT_PACK_BYTES } from '../canon/pack-budget.ts'
import {
  joinPackSections,
  renderPackBudgetBreach,
  renderPackDocSection,
} from '../canon/pack-content.ts'
import { overrideRemedy } from '../refusal-override/refusal-override-policy.ts'
import { refuseSettingsBody } from '../settings/settings.ts'
import { type DocGenerator, REFERENCE_GENERATOR } from './doc-generator.ts'
import {
  docLintRefusal,
  introducedDocFindings,
  isDocShapeRule,
  type LintableDoc,
  lintDoc,
} from './doc-lint.ts'

export { refuseSettingsBody }

export const MISSING_HOSTED_REVISION_REMEDY = `cleared by: no command repairs a single missing revision row; file the defect with '${PLATFORM_SLUG} note new --project ${PLATFORM_SLUG}' naming the document address, then the hosted record's owner must restore it before the write can pass`

export function isReferenceGeneratorWrite(input: {
  storedForm?: string | null
  requestedForm?: string | null
  generator?: DocGenerator
}): boolean {
  return (
    input.generator === REFERENCE_GENERATOR &&
    // An omitted form keeps the stored one; an explicit null clears it, as the write itself resolves.
    (input.requestedForm === undefined ? input.storedForm : input.requestedForm) === 'reference'
  )
}

/** The children of a reference document are ordered by the publisher, never by hand. */
export function referenceOrderRefusal(parentForm: string | null | undefined): string | null {
  if (parentForm !== 'reference') return null
  return `refusing reorder of generated reference pages\ncleared by: ${PLATFORM_SLUG} doc reference publish`
}

export function referenceWriteRefusal(input: {
  storedForm?: string | null
  requestedForm?: string | null
  generator?: DocGenerator
}): string | null {
  if (input.generator === REFERENCE_GENERATOR) {
    if (isReferenceGeneratorWrite(input)) return null
    return 'refusing document write: the reference-publish generator marker is reserved for reference documents'
  }
  if (input.storedForm !== 'reference' && input.requestedForm !== 'reference') return null
  return `refusing hand write of a generated reference document\ncleared by: ${PLATFORM_SLUG} doc reference publish`
}

export type DocDelivery = 'inject' | 'demand'
export type DocRevisionOp =
  | 'create'
  | 'set'
  | 'consume'
  | 'delete'
  | 'restore'
  | 'import'
  | 'backfill'

export type CanonRow = { slug: string; body: string }
export type CanonWriteTree = { project: { name: string }; root: string }
export { composeCanonRows }

export type GlobalCanonWriteTarget = {
  name: string
  path: string
  settings: { managedContext?: boolean }
}

export function globalCanonWriteTargets(
  registered: GlobalCanonWriteTarget[],
): (GlobalCanonWriteTarget | null)[] {
  const optedIn = registered.filter((project) => project.settings.managedContext === true)
  return optedIn.length ? optedIn : [null]
}

/** User canon is checked against every managed project, or by itself when none opt in. */
export const userCanonWriteTargets = globalCanonWriteTargets

export function canonFindingsRefusal(findings: CanonFinding[]): string | null {
  const errors = refusingCanonFindings(findings)
  if (!errors.length) return null
  const warnings = canonFindingWarnings(findings)
  return (
    `refusing canon write; introduced ${errors.length} finding${errors.length === 1 ? '' : 's'}:\n` +
    errors
      .map((finding) => `${finding.file}:${finding.line} ${finding.rule} ${finding.message}`)
      .join('\n') +
    (warnings.length ? `\nwarning:\n${warnings.join('\n')}` : '')
  )
}

export function canonFindingWarnings(findings: CanonFinding[]): string[] {
  return warningCanonFindings(findings).map(
    (finding) => `${finding.file}:${finding.line} ${finding.rule} ${finding.message}`,
  )
}

export function addCanonWriteWarnings<T>(
  written: T,
  warnings: string[],
): T & { writeWarnings?: string[] } {
  const prior = (written as { writeWarnings?: string[] }).writeWarnings
  return warnings.length
    ? { ...written, writeWarnings: [...(prior ?? []), ...warnings] }
    : (written as T & { writeWarnings?: string[] })
}

export function canonRemovalRefusal(findings: CanonFinding[]): string | null {
  if (!findings.length) return null
  return (
    `refusing canon removal; introduced ${findings.length} reference finding${findings.length === 1 ? '' : 's'}:\n` +
    findings
      .map((finding) => `${finding.file}:${finding.line} ${finding.rule} ${finding.message}`)
      .join('\n') +
    '\ncleared by: update or remove the named citations first, then retry the removal'
  )
}

export function importedDocDelivery(scope: string): 'demand' | undefined {
  return scope === 'project' || scope === 'global' ? 'demand' : undefined
}

/** Canon and settings never pack into prompts, whatever the caller asked. */
export function forcedDocDelivery(input: {
  scope: string
  subject: string | null
  owner: string | null
  slug: string
}): 'inject' | 'demand' | null {
  if (input.scope === 'settings') return 'demand'
  if (input.scope !== 'canon') return null
  if (input.owner !== null && input.subject === null) {
    const tier = userCanonSlugTier(input.slug)
    if (tier) return userCanonTierAlwaysOn(tier) ? 'inject' : 'demand'
  }
  return 'demand'
}

export function effectiveDocDelivery(
  input: { scope: string; subject: string | null; slug: string; delivery?: DocDelivery },
  owner: string | null,
  prior: { delivery: DocDelivery } | null,
  kind: DocKind,
): DocDelivery {
  return (
    forcedDocDelivery({ ...input, owner }) ??
    input.delivery ??
    prior?.delivery ??
    (prior === null && kind === 'article' ? 'demand' : 'inject')
  )
}

/** Articles are discovered on demand and never participate in canon or prompt injection. */
export function refuseArticleDelivery(input: {
  scope: string
  subject: string | null
  slug: string
  kind: DocKind
  delivery: DocDelivery
}): string | null {
  if (input.kind !== 'article') return null
  const address = docAddress(input)
  const command = docWriteCommand(input, 'set')
  if (input.scope === 'canon') {
    return (
      `refusing article document ${address}: canon scope requires kind working\n` +
      `cleared by: ${command} --kind working with the current body`
    )
  }
  if (input.delivery === 'inject') {
    return (
      `refusing article document ${address}: kind article requires effective delivery demand\n` +
      `cleared by: ${command} --kind article --delivery demand with the current body, or use --kind working`
    )
  }
  return null
}

export function articleCreateRequirementsRefusal(input: {
  scope: string
  subject: string | null
  slug: string
  kind: DocKind
  audiences?: unknown
}): string | null {
  const unmet = [input.audiences === undefined ? '--audience' : null].filter(
    (value): value is string => value !== null,
  )
  if (input.kind !== 'article' || !unmet.length) return null
  return (
    `unmet article create requirements: ${unmet.join(', ')}\n` +
    `retry with: ${docWriteCommand(input, 'set')} --kind article --delivery demand --audience <audience> --title <title> --reason <reason> (--file <file> | body on stdin)`
  )
}

/** Enforces article attachment invariants after adapters resolve subject references. */
export function articleFieldRefusal(input: {
  scope: string
  kind: DocKind
  form: string | null
  ownSubjectId: string | null
  relatedSubjectIds: readonly string[]
  sourceFiles: readonly string[]
  checkedAgainstCommit?: string | null
}): string | null {
  const fieldNames = [
    input.form ? 'form' : null,
    input.ownSubjectId ? 'articleSubject' : null,
    input.relatedSubjectIds.length ? 'relatedSubjects' : null,
    input.sourceFiles.length ? 'sourceFiles' : null,
    input.checkedAgainstCommit ? 'checkedAgainstCommit' : null,
  ].filter((value): value is string => value !== null)
  if (fieldNames.length && (input.scope !== 'project' || input.kind !== 'article')) {
    return `article fields may be set only when kind is article and scope is project; clear first: ${fieldNames.join(', ')}`
  }
  if (new Set(input.relatedSubjectIds).size !== input.relatedSubjectIds.length) {
    return 'related subjects must not contain duplicates'
  }
  if (input.ownSubjectId && input.relatedSubjectIds.includes(input.ownSubjectId)) {
    return 'the article subject must not also be a related subject'
  }
  return null
}

export function docWriteProjectName(scope: string, subject: string | null): string | null {
  return docScopeHasProjectSubject(scope) ? subject : null
}

export function refuseMismatchedDocProject(
  scope: string,
  subject: string | null,
  suppliedProjectName: string | null | undefined,
): string | null {
  const addressProjectName = docWriteProjectName(scope, subject)
  if (
    addressProjectName === null ||
    suppliedProjectName == null ||
    suppliedProjectName === addressProjectName
  )
    return null
  return (
    `document project "${suppliedProjectName}" does not match address project "${addressProjectName}"\n` +
    'cleared by: omit the project name, or correct the address'
  )
}

export function refuseOwnedDocAddress(
  scope: string,
  subject: string | null,
  owner: string | null | undefined,
): string | null {
  if (!owner) return null
  if (DOC_SCOPE_ALLOWS_OWNER[scope as DocScope] === true && subject === null) return null
  return (
    'owned docs require scope canon or settings and no subject\n' +
    'cleared by: omit the subject and use an owner only with canon or settings'
  )
}

export function refuseSettingsAddress(
  scope: string,
  subject: string | null,
  owner: string | null | undefined,
): string | null {
  if (scope !== 'settings') return null
  if (Boolean(owner) === (subject === null)) return null
  return (
    'settings docs require an owner and no subject, or a project subject and no owner\n' +
    `cleared by: ${PLATFORM_SLUG} machine settings import --user or --project <name>`
  )
}

export type DocRevisionRefusalReason =
  | 'missing-hosted-revision'
  | 'stale-revision'
  | 'already-exists'
export type DocRevisionDecision =
  | { allow: true }
  | { allow: false; refusal: Refusal; reason: DocRevisionRefusalReason }

type RevisionAddress = { scope: string; subject: string | null; slug: string }

function docAddress(input: RevisionAddress): string {
  return `${input.scope}/${input.subject ?? '_'}/${input.slug}`
}

function docWriteCommand(input: RevisionAddress, verb: 'set' | 'consume' | 'rm'): string {
  return `${PLATFORM_SLUG} doc ${verb} ${input.slug} --scope ${input.scope}${input.subject === null ? '' : ` --subject ${input.subject}`}`
}

/** Decides optimistic document writes without knowing either backing store. */
export type DocRevisionWriteInput = {
  expected?: string
  current: string | null
  isCreate: boolean
  op?: DocRevisionOp
  scope: string
  subject: string | null
  slug: string
}

export function decideDocRevisionWrite(input: DocRevisionWriteInput): DocRevisionDecision {
  const address = docAddress(input)
  if (
    !input.isCreate &&
    input.current === null &&
    (input.scope === 'canon' || input.op === 'create')
  ) {
    return {
      allow: false,
      reason: 'missing-hosted-revision',
      refusal: refusal(
        'doc.missing-hosted-revision',
        `refusing ${input.scope} write for ${address}: this row's latest revision is missing, so its revision cannot be checked`,
        {
          kind: 'edit',
          text: MISSING_HOSTED_REVISION_REMEDY.replace(/^cleared by: /, ''),
        },
      ),
    }
  }
  if (input.op === 'create' && !input.isCreate) {
    return {
      allow: false,
      reason: 'already-exists',
      refusal: refusal(
        'doc.create-already-exists',
        `refusing create for ${address}: the row already exists at revision ${input.current}`,
        { kind: 'edit', text: revisionRemedy(input, input.current!, 'create') },
      ),
    }
  }
  if (input.isCreate && input.expected === undefined) return { allow: true }
  if (
    !input.isCreate &&
    input.scope !== 'canon' &&
    input.scope !== 'settings' &&
    input.expected === undefined
  ) {
    return { allow: true }
  }

  const current = input.current ?? '(no current revision)'
  const remedy = revisionRemedy(input, current, 'update')
  if (!input.isCreate && input.expected === undefined) {
    return {
      allow: false,
      reason: 'stale-revision',
      refusal: refusal(
        'doc.update-needs-expected-revision',
        `refusing ${input.scope} update at current revision ${current}`,
        {
          kind: 'edit',
          text: remedy,
        },
      ),
    }
  }
  if (input.expected !== input.current) {
    return {
      allow: false,
      reason: 'stale-revision',
      refusal: refusal(
        'doc.stale-revision-update',
        `refusing stale document update: expected revision ${input.expected}, current revision ${current}`,
        { kind: 'edit', text: remedy },
      ),
    }
  }
  return { allow: true }
}

/** Every revision refusal names the write verb that owns the addressed scope. */
function revisionRemedy(
  input: RevisionAddress & Pick<DocRevisionWriteInput, 'op'>,
  current: string,
  operation: 'create' | 'update',
): string {
  if (input.scope === 'settings' && input.op !== 'delete' && input.op !== 'restore') {
    return `read the settings, then write them with ${PLATFORM_SLUG} machine settings import ${input.subject === null ? '--user' : `--project ${input.subject}`}`
  }
  const verb = input.op === 'delete' ? 'rm' : input.op === 'consume' ? 'consume' : 'set'
  const command =
    input.op === 'restore'
      ? `${PLATFORM_SLUG} doc restore ${input.scope} ${input.subject ?? '-'} ${input.slug} <revision> --reason <reason> --expect ${current}`
      : `${docWriteCommand(input, verb)} --expect ${current}`
  return operation === 'create'
    ? `read the doc, then write it with ${command}`
    : `re-read the doc, then re-apply the edit with ${command}`
}

/**
 * Hosted services have no checkout inventory, so they skip reference rules. They also skip shape
 * guards until hosted writes can pass a refusal through the universal override. Form stays in the
 * accepted row shape so this boundary can verify that those otherwise-applicable guards are skipped.
 */
export function recordDocLintRefusal(
  next: Pick<LintableDoc, 'scope' | 'subject' | 'slug' | 'body' | 'kind' | 'status' | 'form'>,
  current?: Pick<LintableDoc, 'scope' | 'subject' | 'slug' | 'body' | 'kind' | 'status' | 'form'>,
): string | null {
  const lintHostedDoc = (doc: LintableDoc) =>
    lintDoc(doc).filter(({ rule }) => !isDocShapeRule(rule))
  const findings = lintHostedDoc(next)
  const introduced = current ? introducedDocFindings(lintHostedDoc(current), findings) : findings
  return docLintRefusal(next, introduced)
}

export function refuseProjectOrGlobalInject(scope: string, delivery: DocDelivery): string | null {
  if ((scope === 'project' || scope === 'global') && delivery === 'inject') {
    return (
      `refusing inject ${scope} document: inject operator docs describe this estate; software-building instructions are canon\n` +
      'cleared by: make the instruction canon, or write the operator document with delivery demand'
    )
  }
  return null
}

export function refuseOversizedInject(input: {
  scope: string
  delivery: DocDelivery
  body: string
  packBytes: number
  refusalSubject?: { kind: string; id: string }
}): Refusal | null {
  if (!isOversizedInject(input)) return null
  const bytes = Buffer.byteLength(input.body)
  const headroom = DEFAULT_PACK_BYTES - input.packBytes
  return refusal(
    'doc.oversized-inject',
    `inject document is ${bytes} bytes; threshold is ${MAX_INJECT_DOC_BYTES} bytes; ` +
      `current pack is ${input.packBytes} bytes with ${headroom} bytes headroom\n` +
      'invariant: oversized narrative belongs on demand so an accepted write cannot break the canon pack gate',
    [
      { kind: 'edit', text: 'use --delivery demand or shorten the document' },
      overrideRemedy('doc.oversized-inject', input.refusalSubject),
    ],
  )
}

export type InjectPackSection = {
  identity: string
  title: string
  body: string
}

/** Decides whether one proposed injected document fits in one affected pack. */
export function injectPackBudgetRefusal(input: {
  job: string
  project: string
  ceiling: number
  canonMarkdown: string
  canonTiers?: readonly { label: string; bytes: number }[]
  current: readonly InjectPackSection[]
  proposed?: InjectPackSection
}): string | null {
  const docs = input.proposed
    ? [...input.current.filter((doc) => doc.identity !== input.proposed!.identity), input.proposed]
    : [...input.current]
  const operatorMarkdown = joinPackSections(...docs.map(renderPackDocSection))
  const markdown = joinPackSections(input.canonMarkdown, operatorMarkdown)
  const bytes = Buffer.byteLength(markdown)
  if (bytes <= input.ceiling) return null
  const tiers = [
    ...(input.canonTiers ?? []),
    ...docs.map((doc) => ({
      label: doc.identity,
      bytes: Buffer.byteLength(renderPackDocSection(doc)),
    })),
  ]
  const remedy = input.proposed
    ? `shorten the document with ${PLATFORM_SLUG} doc set, or set the named largest sections to delivery demand`
    : `shorten the canon row with ${PLATFORM_SLUG} doc set, or demote the named largest tier; never raise the pack budget (orchestrator/src/canon/pack-budget.ts)`
  return renderPackBudgetBreach({
    header: `canon pack ${input.job}/${input.project} would be ${bytes} bytes; ceiling is ${input.ceiling} bytes`,
    tiers,
    remedy: renderRemedyLine({ kind: 'edit', text: remedy }),
  })
}

function refuseCanonPathCollision(input: {
  scope: string
  subject: string | null
  slug: string
  globalSlugs: string[]
  projectSlugs: string[]
}): string | null {
  if (input.scope !== 'canon') return null
  try {
    composeCanonRows(
      input.globalSlugs
        .filter((slug) => input.subject !== null || slug !== input.slug)
        .map((slug) => ({ slug, body: '', subject: null })),
      [],
      input.projectSlugs
        .filter((slug) => input.subject === null || slug !== input.slug)
        .map((slug) => ({ slug, body: '', subject: input.subject ?? '' })),
    )
    if (input.subject === null) {
      composeCanonRows(
        [{ slug: input.slug, body: '', subject: null }],
        [],
        input.projectSlugs.map((slug) => ({ slug, body: '', subject: '' })),
      )
    } else {
      composeCanonRows(
        input.globalSlugs.map((slug) => ({ slug, body: '', subject: null })),
        [],
        [{ slug: input.slug, body: '', subject: input.subject }],
      )
    }
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
  return null
}

export function refuseCanonWrite(input: {
  current: CanonRow[]
  next: CanonRow[]
  trackedPaths?: string[]
  packageScripts?: string[]
  sourceTexts?: CanonSourceText[]
}): string | null {
  const findings = decideNextCanonSet({
    current: input.current,
    next: input.next,
    trackedPaths: input.trackedPaths,
    packageScripts: input.packageScripts,
    sourceTexts: input.sourceTexts,
  })
  return canonFindingsRefusal(findings)
}

export function refuseDocWrite(input: {
  scope: string
  subject: string | null
  slug: string
  body: string
  delivery: DocDelivery
  globalCanonSlugs: string[]
  projectCanonSlugs: string[]
  currentCanon: CanonRow[]
  nextCanon: CanonRow[]
  trackedPaths?: string[]
  packageScripts?: string[]
  sourceTexts?: CanonSourceText[]
  allowCanonBootstrap?: boolean
}): string | null {
  return (
    refuseProjectOrGlobalInject(input.scope, input.delivery) ??
    refuseSettingsBody(input.scope, input.body) ??
    refuseCanonPathCollision({
      scope: input.scope,
      subject: input.subject,
      slug: input.slug,
      globalSlugs: input.globalCanonSlugs,
      projectSlugs: input.projectCanonSlugs,
    }) ??
    (input.scope === 'canon' && !input.allowCanonBootstrap
      ? refuseCanonWrite({
          current: input.currentCanon,
          next: input.nextCanon,
          trackedPaths: input.trackedPaths,
          packageScripts: input.packageScripts,
          sourceTexts: input.sourceTexts,
        })
      : null)
  )
}

export function consumeDocBody(
  body: string,
  consumedAt: string,
  consumedBy: string,
): { body: string; alreadyConsumed: boolean } {
  const frontmatter = body.match(/^---(\r?\n)([\s\S]*?)(\r?\n)---(?=\r?\n|$)/)
  if (!frontmatter) throw new Error('document has no YAML frontmatter')
  const newline = frontmatter[1]!
  let yaml = frontmatter[2]!
  const field = (name: string) =>
    new RegExp(`(^|\\r?\\n)([ \\t]*${name}[ \\t]*:[ \\t]*)([^\\r\\n]*)(?=\\r?\\n|$)`, 'm')
  const resolvedStatus = () => resolveStatus(yaml)
  const status = resolvedStatus()
  if (!status) throw new Error('document has no status field in its YAML frontmatter')
  if (status.value === 'consumed') return { body, alreadyConsumed: true }

  yaml = `${yaml.slice(0, status.valueStart)}consumed${yaml.slice(status.valueEnd)}`
  const stamps = [
    ['consumed', consumedAt],
    ['consumed_by', consumedBy],
  ] as const
  const missing: string[] = []
  for (const [name, value] of stamps) {
    const pattern = field(name)
    if (pattern.test(yaml)) yaml = yaml.replace(pattern, `$1$2${value}`)
    else missing.push(`${name}: ${value}`)
  }
  if (missing.length) {
    const consumedStatus = resolvedStatus()!
    yaml =
      yaml.slice(0, consumedStatus.valueEnd) +
      newline +
      missing.join(newline) +
      yaml.slice(consumedStatus.valueEnd)
  }
  const contentStart = frontmatter.index! + 3 + newline.length
  return {
    body: body.slice(0, contentStart) + yaml + body.slice(contentStart + frontmatter[2]!.length),
    alreadyConsumed: false,
  }
}

function resolveStatus(yaml: string): {
  value: string
  valueStart: number
  valueEnd: number
} | null {
  const topLevel = /(^|\r?\n)(status[ \t]*:[ \t]*)([^\r\n]*)(?=\r?\n|$)/g
  const nested = /(^|\r?\n)([ \t]+status[ \t]*:[ \t]*)([^\r\n]*)(?=\r?\n|$)/g
  const matches = [...yaml.matchAll(topLevel)]
  const governing = matches.length ? matches : [...yaml.matchAll(nested)]
  let resolved: { value: string; valueStart: number; valueEnd: number } | null = null
  for (const match of governing) {
    const raw = match[3]!
    const valueStart = match.index! + match[1]!.length + match[2]!.length
    resolved = {
      value: raw.trim().replace(/^(?:"([\s\S]*)"|'([\s\S]*)')$/, '$1$2'),
      valueStart,
      valueEnd: valueStart + raw.length,
    }
  }
  return resolved
}
