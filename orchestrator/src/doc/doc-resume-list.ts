// concern: resume document listing
/** Lists open resume briefs for the project containing one checkout path. */

import { projectAt } from '../project/projects.ts'
import { readDocs } from './doc-authoritative-read.ts'
import { parseResumeFrontmatter, resumeAge } from './doc-resume-frontmatter.ts'
import { resumeTimestampMs } from './doc-resume-write.ts'

type OpenResume = {
  slug: string
  title: string
  age: string
  at: number
  writtenWithoutSession?: true
}
type UnreadableResume = {
  slug: string
  reason: 'no-frontmatter' | 'no-readable-status' | 'unrecognized-status'
}
type OpenResumeList = { open: OpenResume[]; unreadable: UnreadableResume[] }

export async function readOpenResumes(cwd: string, now = Date.now()): Promise<OpenResumeList> {
  const project = projectAt(cwd)
  if (!project) return { open: [], unreadable: [] }
  const open: OpenResume[] = []
  const unreadable: UnreadableResume[] = []
  for (const doc of await readDocs({ scope: 'resume', subject: project.name })) {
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
