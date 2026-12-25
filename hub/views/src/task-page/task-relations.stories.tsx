import type { Meta, StoryObj } from '@storybook/react-vite'
import { expect, fn, userEvent, within } from 'storybook/test'
import { TaskRelationsOutline, TaskRelationsTable } from './task-relations'

const task = (key: string, title: string, statusCategory: string) => ({
  key,
  recordId: key,
  title,
  statusCategory,
})

const relations = {
  ancestors: [task('DEV-1', 'Give writes a shape', 'open')],
  current: task('DEV-2', 'Show decisions on the page', 'active'),
  children: [task('DEV-3', 'Label temporary state', 'done')],
  mentioned: [task('DEV-4', 'Check document shape', 'review')],
}

const meta = {
  title: 'Views/TaskRelations',
  component: TaskRelationsTable,
  args: { relations, onOpen: fn() },
  render: (args) => (
    <>
      <TaskRelationsTable {...args} />
      <TaskRelationsOutline relations={relations} onOpen={args.onOpen} />
    </>
  ),
} satisfies Meta<typeof TaskRelationsTable>
export default meta

export const Related: StoryObj<typeof meta> = {
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement)
    await userEvent.click(canvas.getByRole('button', { name: 'DEV-3' }))
    await expect(args.onOpen).toHaveBeenCalledWith('DEV-3', 'DEV-3')
  },
}
