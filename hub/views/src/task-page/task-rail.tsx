import { ArrowLeft, FileText } from 'lucide-react'
import type { ReactNode } from 'react'
import { ContentsList } from '../contents-list/contents-list.tsx'
import { DetailRail } from '../detail-rail/detail-rail.tsx'
import { secondLevelHeadings } from '../markdown/headings.ts'
import { taskRailStyles } from './task-rail.styles.ts'

export type TaskPageFact = { label: string; value: ReactNode }

export type TaskPageDoc = {
  id: string
  label: string
  title: string
  role: string | null
  body: string
  facts: TaskPageFact[]
  keyLine: { key: string; icon?: ReactNode; content: ReactNode }[]
}

export type TaskPageSection = { id: string; label: string }

export function TaskFacts({ facts }: { facts: TaskPageFact[] }) {
  return (
    <dl className={taskRailStyles().facts()}>
      {facts.map((fact) => (
        <div key={fact.label} className={taskRailStyles().fact()}>
          <dt className={taskRailStyles().factLabel()}>{fact.label}</dt>
          <dd className={taskRailStyles().factValue()}>{fact.value}</dd>
        </div>
      ))}
    </dl>
  )
}

function headingItems(body: string, onHeading?: (id: string) => void) {
  return secondLevelHeadings(body).map((heading) => ({
    id: heading.id,
    ...(onHeading ? { onSelect: () => onHeading(heading.id) } : { href: `#${heading.id}` }),
    label: heading.title.replace(/[`*]/g, ''),
  }))
}

const TYPE_ORDER = ['requirements', 'plan', 'research']

/** The task's own documents, typed ones first. Copies a workflow step attached are not listed. */
function shownDocuments(docs: TaskPageDoc[], current?: string) {
  const rank = (doc: TaskPageDoc) => {
    const at = TYPE_ORDER.indexOf(doc.role ?? doc.title.toLowerCase())
    return at < 0 ? TYPE_ORDER.length : at
  }
  return docs
    .filter((doc) => doc.id === current || !doc.title.startsWith('attached-text:'))
    .sort((a, b) => rank(a) - rank(b))
}

function DocumentList({
  docs,
  current,
  onOpenDoc,
}: {
  docs: TaskPageDoc[]
  current?: string
  onOpenDoc: (id: string) => void
}) {
  return (
    <ContentsList
      label="Documents"
      items={shownDocuments(docs, current).map((doc) => ({
        id: doc.id,
        current: doc.id === current,
        onSelect: () => onOpenDoc(doc.id),
        label: (
          <span className={taskRailStyles().doc()} title={doc.title}>
            <FileText size={13} className={taskRailStyles().docIcon()} />
            <span className={taskRailStyles().docTitle()}>{doc.title}</span>
          </span>
        ),
      }))}
    />
  )
}

/**
 * The open page's sections, then every task document, with the open one marked. Where the page
 * is not beside it, `onHeading` brings it back before going to a section.
 */
export function TaskContents({
  body,
  sections = [],
  relations,
  docs,
  current,
  onOpenDoc,
  onHeading,
}: {
  body: string
  /** Parts of the page after the body, listed with its headings. */
  sections?: readonly TaskPageSection[]
  relations?: ReactNode
  docs: TaskPageDoc[]
  current?: string
  onOpenDoc: (id: string) => void
  onHeading?: (id: string) => void
}) {
  const headings = [
    ...headingItems(body, onHeading),
    ...sections.map((section) => ({
      id: section.id,
      ...(onHeading ? { onSelect: () => onHeading(section.id) } : { href: `#${section.id}` }),
      label: section.label,
    })),
  ]
  return (
    <div className={taskRailStyles().contents()}>
      <ContentsList items={headings} />
      {relations}
      <DocumentList docs={docs} current={current} onOpenDoc={onOpenDoc} />
      {!docs.length && !headings.length ? (
        <p className={taskRailStyles().nothing()}>Nothing to list yet.</p>
      ) : null}
    </div>
  )
}

/** Contents and Details beside the task; an open document takes the rail over until Back. */
export function TaskRail({
  doc,
  body,
  sections,
  relations,
  docs,
  details,
  onOpenDoc,
}: {
  doc: TaskPageDoc | null
  body: string
  sections?: readonly TaskPageSection[]
  relations?: ReactNode
  docs: TaskPageDoc[]
  details: TaskPageFact[]
  onOpenDoc: (id: string | null) => void
}) {
  return (
    <div className={taskRailStyles().rail()}>
      <DetailRail
        band
        key={doc ? `doc:${doc.id}` : 'task'}
        label={doc ? 'Document' : 'Task'}
        defaultTab="contents"
        top={
          doc ? (
            <button
              type="button"
              className={taskRailStyles().back()}
              onClick={() => onOpenDoc(null)}
            >
              <ArrowLeft size={14} />
              Back to task
            </button>
          ) : undefined
        }
        tabs={[
          {
            value: 'contents',
            label: 'Contents',
            content: (
              <TaskContents
                body={doc ? doc.body : body}
                sections={doc ? [] : sections}
                relations={relations}
                docs={docs}
                current={doc?.id}
                onOpenDoc={onOpenDoc}
              />
            ),
          },
          {
            value: 'details',
            label: 'Details',
            content: <TaskFacts facts={doc ? doc.facts : details} />,
          },
        ]}
      />
    </div>
  )
}
