// concern: hook-refusals
/** The one registry of hook refusals and their bypass policy; the Python hooks read the same JSON file. Fills each entry's remedy template for a subject; must not know the database. */
import registry from './hook-refusals.json' with { type: 'json' }

type HookRefusalPolicy = 'bypassable' | 'user-only' | 'never'

export type HookRefusal = {
  code: string
  hook: string
  policy: HookRefusalPolicy
  subjectKind: string | null
  condition: string
  remedy?: string
  reason?: string
}

export const HOOK_REFUSALS: readonly HookRefusal[] = registry.entries as HookRefusal[]

/** The hook refusals a pass can admit: every entry whose policy is not `never`. */
export const PASSABLE_HOOK_REFUSALS = HOOK_REFUSALS.filter(
  (entry): entry is HookRefusal & { policy: 'bypassable' | 'user-only'; subjectKind: string } =>
    entry.policy !== 'never' && entry.subjectKind !== null,
)

/** One POSIX shell word for a value, so a pasted remedy keeps spaces, quotes and metacharacters inside the subject id. */
function shellWord(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`
}

/** Fills the remedy template of one passable entry for one subject id (shell-quoted), spelled with the command name `bin`. */
export function hookGrantCommand(entry: HookRefusal, subjectId: string, bin: string): string {
  return (entry.remedy ?? '')
    .replaceAll('{bin}', bin)
    .replaceAll('{code}', entry.code)
    .replaceAll('{kind}', entry.subjectKind ?? '')
    .replaceAll('{id}', shellWord(subjectId))
}
