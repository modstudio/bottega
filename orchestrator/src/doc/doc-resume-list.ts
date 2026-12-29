// concern: resume document listing
/** Lists open resume briefs for the project containing one checkout path. */

import { projectAt } from '../project/projects.ts'
import { checkCommandProjectSpace } from '../record/record-command-space.ts'
import { type DocWriteSpace, readDoc, readDocs } from './doc-authoritative-read.ts'
import { parseResumeFrontmatter, resumeAge } from './doc-resume-frontmatter.ts'
import { resumeTimestampMs } from './doc-resume-write.ts'

export type OpenResumeList = {
  open: Array<{
    slug: string
    title: string
    age: string
    at: number
    writtenWithoutSession?: true
  }>
  unreadable: Array<{
    slug: string
    reason: 'no-frontmatter' | 'no-readable-status' | 'unrecognized-status'
  }>
}

/** Reads only the replacement guard needed by the external session-brief writer. */
export async function readOpenResumeAtAddress(
  subject: string,
  slug: string,
  selectedSpace?: DocWriteSpace,
) {
  const stored = await readDoc('resume', subject, slug, null, { selectedSpace })
  if (!stored) return null
  const frontmatter = parseResumeFrontmatter(stored.body)
  if (frontmatter?.status !== 'open') return null
  return { writtenWithoutSession: frontmatter.written_without_session === 'true' }
}

export async function readOpenResumes(
  cwd: string,
  now = Date.now(),
  selected?: DocWriteSpace,
): Promise<OpenResumeList> {
  const project = projectAt(cwd)
  if (selected) await checkCommandProjectSpace(project)
  if (!project) return { open: [], unreadable: [] }
  const open: OpenResumeList['open'] = []
  const unreadable: OpenResumeList['unreadable'] = []
  for (const doc of await readDocs(
    { scope: 'resume', subject: project.name },
    undefined,
    selected,
  )) {
    const fm = parseResumeFrontmatter(doc.body)
    if (!fm) unreadable.push({ slug: doc.slug, reason: 'no-frontmatter' })
    else if (!fm.status) unreadable.push({ slug: doc.slug, reason: 'no-readable-status' })
    else if (fm.status !== 'open' && fm.status !== 'consumed')
      unreadable.push({ slug: doc.slug, reason: 'unrecognized-status' })
    else if (fm.status === 'open') {
      const at = resumeTimestampMs(doc.updated_at, doc.created_at)
      open.push({
        slug: doc.slug,
        title: doc.title,
        age: resumeAge(at, now),
        at,
        ...(fm.written_without_session === 'true' ? { writtenWithoutSession: true as const } : {}),
      })
    }
  }
  open.sort((a, b) => b.at - a.at || a.slug.localeCompare(b.slug))
  return { open, unreadable }
}
