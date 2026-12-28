import { ArrowLeft, FileText } from 'lucide-react'
import type { ReactNode } from 'react'
import { groupTaskDocuments } from '../../../../shared/task-document-shape.ts'
import { ContentsList } from '../contents-list/contents-list.tsx'
import { DetailRail } from '../detail-rail/detail-rail.tsx'
import { secondLevelHeadings } from '../markdown/headings.ts'
import { RailSection } from '../rail-section/rail-section.tsx'
import { taskRailStyles } from './task-rail.styles.ts'

export type TaskPageFact = { label: string; value: ReactNode }

export type TaskPageDoc = {
  id: string
  label: string
  title: string
  role: string | null
  /** When it last changed, as the page words it. */
  updated: string
  body: string
  facts: TaskPageFact[]
  keyLine: { key: string; icon?: ReactNode; content: ReactNode }[]
}

export type TaskPageSection = { id: string; label: string }

/** A value the open document held before a change replaced it. */
export type TaskPageVersion = {
  version: string
  title: string
  body: string
  /** When it was replaced, as the page words it. */
  replaced: string
  author: string | null
}

export type TaskPageVersions = {
  items: TaskPageVersion[]
  loading: boolean
  error: string | null
  /** Present while older versions remain to be read. */
  more?: () => void
}

function VersionList({
  versions,
  current,
  onOpenVersion,
}: {
  versions: TaskPageVersions
  current: string | null
  onOpenVersion: (version: string) => void
}) {
  return (
    <RailSection label="Previous versions" count={versions.items.length} defaultOpen>
      <ContentsList
        label=""
        items={versions.items.map((item) => ({
          id: item.version,
          current: item.version === current,
          onSelect: () => onOpenVersion(item.version),
          label: (
            <span className={taskRailStyles().doc()}>
              <span className={taskRailStyles().docTitle()}>{item.replaced}</span>
              <span className={taskRailStyles().docUpdated()}>{item.author ?? 'unknown'}</span>
            </span>
          ),
        }))}
      />
      {versions.error ? <p className={taskRailStyles().nothing()}>{versions.error}</p> : null}
      {versions.loading ? <p className={taskRailStyles().nothing()}>Loading...</p> : null}
      {!versions.items.length && !versions.loading && !versions.error ? (
        <p className={taskRailStyles().nothing()}>No previous versions.</p>
      ) : null}
      {versions.more ? (
        <button type="button" className={taskRailStyles().back()} onClick={versions.more}>
          Show older versions
        </button>
      ) : null}
    </RailSection>
  )
}

/** The open page's facts, and under a document that keeps them its previous versions. */
export function TaskDetails({
  facts,
  versions,
  openVersion = null,
  onOpenVersion = () => {},
}: {
  facts: TaskPageFact[]
  versions?: TaskPageVersions
  openVersion?: string | null
  onOpenVersion?: (version: string) => void
}) {
  return (
    <div className={taskRailStyles().contents()}>
      <TaskFacts facts={facts} />
      {versions ? (
        <VersionList versions={versions} current={openVersion} onOpenVersion={onOpenVersion} />
      ) : null}
    </div>
  )
}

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

function documentItems(docs: TaskPageDoc[], onOpenDoc: (id: string) => void, current?: string) {
  return docs.map((doc) => ({
    id: doc.id,
    current: doc.id === current,
    onSelect: () => onOpenDoc(doc.id),
    label: (
      <span className={taskRailStyles().doc()} title={doc.title}>
        <FileText size={13} className={taskRailStyles().docIcon()} />
        <span className={taskRailStyles().docTitle()}>{doc.title}</span>
        <span className={taskRailStyles().docUpdated()}>{doc.updated}</span>
      </span>
    ),
  }))
}

/**
 * The typed documents in order, then the rest collapsed under Older. Copies a workflow step
 * attached are not listed unless one is open.
 */
function DocumentList({
  docs,
  current,
  onOpenDoc,
}: {
  docs: TaskPageDoc[]
  current?: string
  onOpenDoc: (id: string) => void
}) {
  const { typed, older } = groupTaskDocuments(
    docs.filter((doc) => doc.id === current || !doc.title.startsWith('attached-text:')),
  )
  return (
    <>
      <ContentsList label="Documents" items={documentItems(typed, onOpenDoc, current)} />
      {older.length ? (
        <RailSection
          label="Older"
          count={older.length}
          defaultOpen={older.some((doc) => doc.id === current)}
        >
          <ContentsList label="" items={documentItems(older, onOpenDoc, current)} />
        </RailSection>
      ) : null}
    </>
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
  versions,
  openVersion,
  onOpenVersion,
}: {
  doc: TaskPageDoc | null
  body: string
  sections?: readonly TaskPageSection[]
  relations?: ReactNode
  docs: TaskPageDoc[]
  details: TaskPageFact[]
  onOpenDoc: (id: string | null) => void
  /** The open document's previous versions; absent where it keeps none. */
  versions?: TaskPageVersions
  openVersion?: string | null
  onOpenVersion?: (version: string) => void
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
            content: (
              <TaskDetails
                facts={doc ? doc.facts : details}
                versions={doc ? versions : undefined}
                openVersion={openVersion}
                onOpenVersion={onOpenVersion}
              />
            ),
          },
        ]}
      />
    </div>
  )
}
