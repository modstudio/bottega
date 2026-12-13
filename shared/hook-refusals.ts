// concern: hook-refusals
/** The one registry of hook refusals; the Python hooks read the same JSON file. Fills each entry's remedy template for a subject; must not know the database. */
import registry from './hook-refusals.json' with { type: 'json' }

export type HookRefusal = {
  code: string
  hook: string
  subjectKind: string | null
  condition: string
  remedy?: string
  reason?: string
}

export const HOOK_REFUSALS: readonly HookRefusal[] = registry.entries as HookRefusal[]

/** The hook refusals with a grant form: every entry that names the subject kind it refuses on. An entry with no subject kind has a `reason` and no grant form, and its default rule is deny. */
export const GRANTABLE_HOOK_REFUSALS = HOOK_REFUSALS.filter(
  (entry): entry is HookRefusal & { subjectKind: string } => entry.subjectKind !== null,
)

/** One POSIX shell word for a value, so a pasted remedy keeps spaces, quotes and metacharacters inside the subject id. */
function shellWord(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`
}

/** The one command that records a pass of `code` on a subject through the override entry, spelled with the command name `bin`; the subject id is shell-quoted. */
export function grantPassCommand(input: {
  bin: string
  code: string
  subjectKind: string
  subjectId: string
}): string {
  return `${input.bin} --override ${input.code} --reason <why the refusal does not apply> override grant --code ${input.code} --subject-kind ${input.subjectKind} --subject-id ${shellWord(input.subjectId)}`
}

/** Fills the remedy template of one passable entry for one subject id (shell-quoted), spelled with the command name `bin`. */
export function hookGrantCommand(entry: HookRefusal, subjectId: string, bin: string): string {
  return (entry.remedy ?? '')
    .replaceAll('{bin}', bin)
    .replaceAll('{code}', entry.code)
    .replaceAll('{kind}', entry.subjectKind ?? '')
    .replaceAll('{id}', shellWord(subjectId))
}
