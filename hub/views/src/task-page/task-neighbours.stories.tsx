import type { Meta, StoryObj } from '@storybook/react-vite'
import { expect, fn, userEvent, within } from 'storybook/test'
import { TaskNeighbours } from './task-neighbours'

const meta = {
  title: 'Views/TaskNeighbours',
  component: TaskNeighbours,
  args: {
    label: 'Project',
    onOpen: fn(),
    groups: [
      { label: 'Active', tasks: [{ key: 'DEV-1', title: 'Fix the export', current: true }] },
      { label: 'Open', tasks: [{ key: 'DEV-2', title: 'Name the report', current: false }] },
    ],
  },
} satisfies Meta<typeof TaskNeighbours>
export default meta

export const FilterAndStep: StoryObj<typeof meta> = {
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement)
    await userEvent.click(canvas.getByRole('button', { name: /Next task/ }))
    await expect(args.onOpen).toHaveBeenCalledWith('DEV-2')
    await userEvent.type(canvas.getByRole('textbox', { name: 'Filter tasks' }), 'zzz')
    await expect(canvas.getByText('No tasks match.')).toBeVisible()
  },
}
