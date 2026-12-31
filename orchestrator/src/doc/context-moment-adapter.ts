// concern: context-service
/** Applies a verb's context effect without coupling its primary mutation to context storage. */
import type {
  ContextMomentEffect,
  ContextMomentHolder,
  ContextMomentOutput,
} from './context-moment.ts'
import { contextItemRevision, setContextItem } from './context-service.ts'
import { ContextWriteRefusalError } from './doc-context-write.ts'

export type ContextMomentPorts = {
  set(input: Parameters<typeof setContextItem>[0]): Promise<object | { warning: string | null }>
  revision: typeof contextItemRevision
}

const productionPorts: ContextMomentPorts = {
  set: setContextItem,
  revision: contextItemRevision,
}
const detail = (error: unknown) => (error instanceof Error ? error.message : String(error))
const resultWarning = (result: object) =>
  'warning' in result && typeof result.warning === 'string' ? result.warning : null
const writeLine = (line: string, json: boolean, output: ContextMomentOutput) =>
  json ? output.error(line) : output.log(line)

function momentSelection(holder: ContextMomentHolder, cursorProject?: string) {
  return holder.kind === 'task'
    ? { task: holder.value }
    : { cursor: holder.value, ...(cursorProject ? { cursorProject } : {}) }
}

/** Applies each mutation independently and reports storage failures without throwing. */
export async function applyContextMomentEffect(
  effect: ContextMomentEffect,
  json: boolean,
  output: ContextMomentOutput = { log: console.log, error: console.error },
  ports: ContextMomentPorts = productionPorts,
  cursorProject?: string,
): Promise<void> {
  for (const line of effect.reports) writeLine(line, json, output)
  for (const item of effect.writes) {
    const selection = momentSelection(item.holder, cursorProject)
    const target = item.holder.kind === 'task' ? item.holder.value : `cursor ${item.holder.value}`
    try {
      const expectedRevision = await ports.revision({ ...selection, id: item.id })
      const result = await ports.set({ ...selection, ...item, expectedRevision })
      writeLine(`context: wrote ${item.kind} ${item.id} on ${target}`, json, output)
      const warning = resultWarning(result)
      if (warning) writeLine(warning, json, output)
    } catch (error) {
      const retry =
        error instanceof ContextWriteRefusalError || !item.retry ? '' : `; retry: ${item.retry}`
      writeLine(
        `context: could not write ${item.kind} on ${target}: ${detail(error)}${retry}`,
        json,
        output,
      )
    }
  }
}

/** Applies one gathered moment through the common CLI report path. */
export function applyContextMoment(
  moment: {
    taskKey: string | null
    cursorRecordId: string | null
    effect: ContextMomentEffect
    cursorProject?: string
  },
  json: boolean,
  output: ContextMomentOutput = { log: console.log, error: console.error },
  ports?: ContextMomentPorts,
): Promise<void> {
  return applyContextMomentEffect(moment.effect, json, output, ports, moment.cursorProject)
}

/** Renders the non-fatal report for a moment that could not be gathered after an advance. */
export function workflowNextGatherFailure(
  taskKey: string | null,
  cursorRecordId: string,
  error: unknown,
): string {
  return `context: could not gather workflow-next on ${taskKey ?? `cursor ${cursorRecordId}`}: ${detail(error)}`
}
