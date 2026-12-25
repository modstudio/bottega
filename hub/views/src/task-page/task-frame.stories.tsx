import type { Meta, StoryObj } from '@storybook/react-vite'
import { expect, fn, userEvent, within } from 'storybook/test'
import { TaskFrame } from './task-frame'

const meta = {
  title: 'Views/TaskFrame',
  component: TaskFrame,
  parameters: { layout: 'fullscreen' },
  args: {
    list: <p>Neighbouring tasks</p>,
    document: <p>The task</p>,
    detail: <p>Its details</p>,
    onClose: fn(),
  },
} satisfies Meta<typeof TaskFrame>
export default meta

export const Panes: StoryObj<typeof meta> = {
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement)
    await userEvent.click(canvas.getByRole('button', { name: 'Hide details' }))
    await expect(canvas.queryByText('Its details')).toBeNull()
    await userEvent.click(canvas.getByRole('button', { name: 'Show details' }))
    await userEvent.click(canvas.getByRole('button', { name: 'Close task' }))
    await expect(args.onClose).toHaveBeenCalled()
  },
}
