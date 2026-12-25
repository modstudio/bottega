import type { Meta, StoryObj } from '@storybook/react-vite'
import { TaskState } from './task-state.tsx'

const meta = { title: 'Views/TaskState', component: TaskState } satisfies Meta<typeof TaskState>
export default meta

export const DecisionsAndWorkingState: StoryObj<typeof meta> = {
  args: {
    items: [
      {
        id: 'a',
        kind: 'ruling',
        body: 'Keep one home per type.',
        updatedAt: '2026-12-23T20:00:00Z',
      },
      { id: 'b', kind: 'position', body: 'Ship in two steps.', updatedAt: '2026-12-23T21:00:00Z' },
      {
        id: 'c',
        kind: 'fact',
        body: 'The layout task is open.',
        updatedAt: '2026-12-24T10:00:00Z',
      },
    ],
  },
}
