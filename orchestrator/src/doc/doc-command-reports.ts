// concern: document command lint reports
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { readDocs as authoritativeDocs } from './doc-authoritative-read.ts'
import { documentListSpace } from './doc-command-space.ts'
import { lintStoredDoc, storedDocWarnings, summarizeDocLint } from './docs.ts'

type DocFlags = { has(name: string): boolean }
type DocPresentation = { log(...values: unknown[]): void; exitCode?(code: number): void }

export async function lintDocs(
  flags: DocFlags,
  presentation: DocPresentation,
  address: { scope: string | undefined; subject: string | null; owner: string | null },
): Promise<void> {
  const linted = await listedLintedDocs(flags, lintStoredDoc, address)
  const findings = linted.flatMap(projectListedDocFindings)
  const summary = summarizeDocLint(
    linted.map(({ doc, findings: docFindings }) => ({
      kind: doc.kind,
      status: doc.status,
      findings: docFindings,
    })),
  )
  if (flags.has('json')) presentation.log(JSON.stringify({ findings, summary }))
  else {
    for (const finding of findings) {
      presentation.log(
        `${finding.scope}/${finding.subject ?? '_'}/${finding.slug}:${finding.line} ${finding.rule} ${finding.level} ${finding.message}`,
      )
      presentation.log(`  remedy: ${finding.remedy}`)
    }
    presentation.log('summary:')
    for (const row of summary) {
      presentation.log(
        `${row.kind}/${row.status} documents=${row.documents} errors=${row.errors} stale-reference-errors=${row.staleReferenceErrors} unverifiable-reference-errors=${row.unverifiableReferenceErrors}`,
      )
    }
  }
  if (findings.some(({ level }) => level === 'error')) presentation.exitCode?.(1)
}

async function listedLintedDocs(
  flags: DocFlags,
  lint: (
    doc: Awaited<ReturnType<typeof authoritativeDocs>>[number],
  ) => ReturnType<typeof lintStoredDoc>,
  address: { scope: string | undefined; subject: string | null; owner: string | null },
) {
  return (
    await authoritativeDocs(
      {
        scope: address.scope,
        ...(flags.has('subject') || flags.has('user') ? { subject: address.subject } : {}),
        owner: address.owner,
      },
      undefined,
      await documentListSpace(address.scope, address.subject),
    )
  ).map((doc) => ({
    doc,
    findings: lint(doc),
  }))
}

async function listedDocFindings(
  flags: DocFlags,
  lint: (
    doc: Awaited<ReturnType<typeof authoritativeDocs>>[number],
  ) => ReturnType<typeof lintStoredDoc>,
  address: { scope: string | undefined; subject: string | null; owner: string | null },
) {
  return (await listedLintedDocs(flags, lint, address)).flatMap(projectListedDocFindings)
}

function projectListedDocFindings({
  doc,
  findings,
}: Awaited<ReturnType<typeof listedLintedDocs>>[number]) {
  return findings.map((finding) => ({
    scope: doc.scope,
    subject: doc.subject,
    slug: doc.slug,
    ...finding,
  }))
}

function docWarningAddress(doc: { scope: string; subject: string | null; slug: string }) {
  return `${doc.scope}/${doc.subject ?? '_'}/${doc.slug}`
}

export async function listDocWarnings(
  flags: DocFlags,
  presentation: DocPresentation,
  address: { scope: string | undefined; subject: string | null; owner: string | null },
): Promise<void> {
  if (!address.scope)
    throw new Error(`${PLATFORM_SLUG} doc warnings --scope S [--subject X] [--user] [--json]`)
  const warnings = (await listedDocFindings(flags, storedDocWarnings, address)).map(
    ({ scope: warningScope, subject, slug, line, message, remedy }) => ({
      address: docWarningAddress({ scope: warningScope, subject, slug }),
      line,
      message,
      remedy,
    }),
  )
  if (flags.has('json')) {
    presentation.log(JSON.stringify(warnings))
    return
  }
  if (!warnings.length) {
    presentation.log('warnings: none')
    return
  }
  for (const warning of warnings)
    presentation.log(`${warning.address}:${warning.line} ${warning.message}; ${warning.remedy}`)
}
