// concern: doc-lint
/** Gathers registered checkout trees for the pure stored-document lint decision. */
import { existsSync } from 'node:fs'
import type { DocForm, DocKind, DocStatus } from '../../../shared/docs.ts'
import { gitAt } from '../../../shared/git.ts'
import { type Refusal, refusal } from '../../../shared/refusal.ts'
import { canonGitRoot, collectCanonLintInput } from '../canon/canon-files.ts'
import { type Project, projects } from '../project/projects.ts'
import { overrideRemedy } from '../refusal-override/refusal-override-policy.ts'
import {
  type DocLintFinding,
  type DocReferenceProject,
  docHasRepositoryReferences,
  docLintRefusal,
  docShapeRefusal,
  introducedDocUpdateFindings,
  lintDoc,
} from './doc-lint.ts'
import { docRefusalSubject } from './doc-refusal-subject.ts'
import type { CanonWriteTree } from './doc-write-allowed.ts'

type StoredDoc = {
  scope: string
  subject: string | null
  slug: string
  body: string
  kind: DocKind
  status: DocStatus
  form?: DocForm | null
  summary?: string | null
}

const checkoutCache = new Map<string, DocReferenceProject['checkout']>()

export function docReferenceTargetProjects(
  doc: Pick<StoredDoc, 'scope' | 'subject'> & { owner?: string | null },
  registered: Project[],
): Project[] {
  if (doc.scope === 'canon') {
    if (doc.owner) return registered
    if (doc.subject) return registered.filter(({ name }) => name === doc.subject)
    return registered.filter(({ settings }) => settings.managedContext === true)
  }
  if (doc.scope === 'project') return registered.filter(({ name }) => name === doc.subject)
  if (doc.scope === 'stack') return registered.filter(({ stack }) => stack === doc.subject)
  return registered
}

function gitHead(root: string): string {
  const args = ['rev-parse', 'HEAD']
  const result = gitAt(root, args)
  if (result.timedOut) {
    throw new Error(`git ${args.join(' ')} exceeded its bounded-call deadline`)
  }
  if (result.code !== 0) {
    throw new Error(`git rev-parse HEAD failed: ${result.stderr.trim() || 'no error output'}`)
  }
  return result.stdout.trim()
}

export function collectDocReferenceProjects(
  doc: Pick<StoredDoc, 'scope' | 'subject'> & { owner?: string | null },
  selectedTree?: CanonWriteTree,
): DocReferenceProject[] {
  return docReferenceTargetProjects(doc, projects()).map((project) => {
    const path = selectedTree?.project?.name === project.name ? selectedTree.root : project.path
    if (!existsSync(path)) return { name: project.name, stack: project.stack, checkout: null }
    try {
      const root = canonGitRoot(path)
      const head = gitHead(root)
      const cacheKey = `${root}\0${head}`
      let checkout = checkoutCache.get(cacheKey)
      if (checkout === undefined) {
        checkout = collectCanonLintInput(root)
        checkoutCache.set(cacheKey, checkout)
      }
      return { name: project.name, stack: project.stack, checkout }
    } catch (error) {
      return {
        name: project.name,
        stack: project.stack,
        checkout: null,
        unavailable: error instanceof Error ? error.message : String(error),
      }
    }
  })
}

export function lintStoredDoc(
  doc: StoredDoc,
  referenceProjects?: DocReferenceProject[],
): DocLintFinding[] {
  if (doc.scope === 'resume' || doc.scope === 'canon') return []
  return lintDoc({
    ...doc,
    ...(docHasRepositoryReferences(doc.body)
      ? { referenceProjects: referenceProjects ?? collectDocReferenceProjects(doc) }
      : {}),
  })
}

/** The non-refusing findings that remain on a stored document after a successful write. */
export function storedDocWarnings(
  doc: StoredDoc,
  referenceProjects?: DocReferenceProject[],
): DocLintFinding[] {
  const findings = lintStoredDoc(doc, referenceProjects).filter(({ level }) => level === 'warning')
  return findings
}

export function storedDocLintRefusal(
  next: Omit<StoredDoc, 'kind' | 'status'> & {
    kind?: StoredDoc['kind']
    status?: StoredDoc['status']
  },
  current: StoredDoc | null,
  selectedTree?: CanonWriteTree,
): Refusal | null {
  const doc = {
    ...next,
    kind: next.kind ?? current?.kind ?? 'working',
    status: next.status ?? current?.status ?? 'current',
    form: next.form === undefined ? (current?.form ?? null) : next.form,
  }
  const projects = docHasRepositoryReferences(doc.body)
    ? collectDocReferenceProjects(doc, selectedTree)
    : undefined
  const findings = lintStoredDoc(doc, projects)
  const currentProjects =
    current && docHasRepositoryReferences(current.body)
      ? collectDocReferenceProjects(current, selectedTree)
      : undefined
  const introduced = current
    ? introducedDocUpdateFindings(
        lintStoredDoc(current, currentProjects),
        findings,
        current.body,
        doc.body,
      )
    : findings
  const shapeRefusal = docShapeRefusal(doc, introduced)
  if (shapeRefusal) {
    return {
      ...shapeRefusal,
      remedies: [overrideRemedy(shapeRefusal.code, docRefusalSubject(doc))],
    }
  }
  const lintRefusal = docLintRefusal(doc, introduced)
  return lintRefusal ? refusal('doc.lint', lintRefusal, []) : null
}
