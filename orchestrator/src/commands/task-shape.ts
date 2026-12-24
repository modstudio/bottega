// concern: task-shape-judge-cli
/** Owns only the `bottega gate task-shape` grammar and presentation. */

import type { Command } from 'commander'
import { write } from './support.ts'

export function register(program: Command): void {
  program
    .command('task-shape')
    .description('judge whether a tracker task write keeps the task shape')
    .command('judge')
    .description('read and judge one task create or update payload from standard input')
    .option('--tool-input', 'read a tool payload')
    .action(async () => {
      const { taskShapeJudgeCommand } = await import('../task-shape-judge-commands.ts')
      write(`${JSON.stringify(taskShapeJudgeCommand(await Bun.stdin.text()))}\n`)
    })
}
