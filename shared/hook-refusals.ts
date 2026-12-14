// concern: hook-refusals
/** The one registry of hook refusals; the Python hooks read the same JSON file. Names the grant form for a subject; must not know the database. */
import registry from './hook-refusals.json' with { type: 'json' }
import { renderGrantForm } from './override-vocabulary.ts'

export type HookRefusal = {
  code: string
  hook: string
  subjectKind: string | null
  condition: string
  reason?: string
}

export const HOOK_REFUSALS: readonly HookRefusal[] = registry.entries as HookRefusal[]

/** Whether a hook code has a grant form: an entry with a subject kind does; one without has a `reason` and no grant form, and its default Override rule is deny. */
export function hasGrantForm(entry: HookRefusal): boolean {
  return entry.subjectKind !== null
}

/** The grant form of one passable entry for one subject id (shell-quoted), spelled with the command name `bin`; the JSON `grantForm` carries the same text for the Python hooks. */
export function hookGrantCommand(entry: HookRefusal, subjectId: string, bin: string): string {
  return renderGrantForm({ bin, code: entry.code, subjectKind: entry.subjectKind ?? '', subjectId })
}
