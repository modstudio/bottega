import type { Meta, StoryObj } from '@storybook/react-vite'
import { expect, fn, userEvent, within } from 'storybook/test'
import {
  TaskContents,
  TaskDetails,
  TaskFacts,
  type TaskPageDoc,
  type TaskPageVersions,
  TaskRail,
} from './task-rail'

const docs: TaskPageDoc[] = [
  {
    id: 'd1',
    label: 'DEV-1386/1',
    title: 'Survey: inventory and migration shape for UUID identity',
    role: 'research',
    updated: '3 days ago',
    body: '## Phases\n\nOne.\n\n## Risks\n\nTwo.',
    facts: [
      { label: 'Document', value: 'DEV-1386/1' },
      { label: 'Role', value: 'research' },
    ],
    keyLine: [],
  },
  {
    id: 'd2',
    label: 'DEV-1386/2',
    title: 'Plan',
    role: null,
    updated: 'yesterday',
    body: 'No sections.',
    facts: [{ label: 'Document', value: 'DEV-1386/2' }],
    keyLine: [],
  },
]

const details = [
  { label: 'Status', value: 'Active' },
  { label: 'Assignee', value: 'Unassigned' },
]

const body = '## Objective\n\nText.\n\n## Context\n\nMore.'

const meta: Meta = {
  title: 'Views/TaskRail',
  component: TaskRail,
  parameters: { layout: 'padded' },
  args: { openDoc: null, onOpenDoc: fn(), onHeading: fn() },
  render: (args) => {
    const doc = docs.find((candidate) => candidate.id === args.openDoc) ?? null
    const rail = { doc, docs, details, onOpenDoc: args.onOpenDoc }
    return (
      <>
        <TaskRail {...rail} body={body} />
        {/* The phone tabs show the rail's two panels on their own. */}
        <TaskContents
          body={body}
          docs={docs}
          current={doc?.id}
          onOpenDoc={args.onOpenDoc}
          onHeading={args.onHeading}
        />
        <TaskFacts facts={doc ? doc.facts : details} />
      </>
    )
  },
}
export default meta
type Story = StoryObj<typeof meta>

export const Task: Story = {
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement)
    await userEvent.click(canvas.getAllByRole('button', { name: /Survey: inventory/ })[0]!)
    await expect(args.onOpenDoc).toHaveBeenCalledWith('d1')
    const older = canvas.getAllByRole('button', { name: /^Older/ })[0]!
    await expect(older).toHaveAttribute('aria-expanded', 'false')
    await userEvent.click(older)
    await expect(older).toHaveAttribute('aria-expanded', 'true')
  },
}

/** Where the page is not beside the contents, a section asks to bring it back. */
export const PhoneSections: Story = {
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement)
    await userEvent.click(canvas.getAllByRole('button', { name: 'Context' })[0]!)
    await expect(args.onHeading).toHaveBeenCalledWith('context')
  },
}

const versions: TaskPageVersions = {
  items: [
    { version: 'b2', title: 'Plan', body: 'Second.', replaced: 'yesterday', author: 'Ada' },
    { version: 'a1', title: 'Plan', body: 'First.', replaced: '3 days ago', author: null },
  ],
  loading: false,
  error: null,
  more: fn(),
}

const onOpenVersion = fn()

export const PreviousVersions: Story = {
  render: () => <TaskDetails facts={details} versions={versions} onOpenVersion={onOpenVersion} />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await userEvent.click(canvas.getByRole('button', { name: /3 days ago/ }))
    await expect(onOpenVersion).toHaveBeenCalledWith('a1')
    await userEvent.click(canvas.getByRole('button', { name: 'Show older versions' }))
    await expect(versions.more).toHaveBeenCalled()
  },
}

export const NoPreviousVersions: Story = {
  render: () => (
    <TaskDetails facts={details} versions={{ items: [], loading: false, error: null }} />
  ),
}

export const Dark: Story = { globals: { theme: 'dark' } }
