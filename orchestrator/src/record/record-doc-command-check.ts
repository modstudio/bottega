// concern: record-doc-command-check
/** Applies the customer-guide command refusal through the hosted record error contract. */

import { checkDocCommands, docCommandRefusal } from '../doc/doc-command-check.ts'
import { assertWrite } from './record-doc-errors.ts'

export function checkRecordCommands(
  input: { body: string },
  scope: string,
  kind: string,
  form: string | null,
  audiences: readonly string[],
): void {
  const checked = checkDocCommands({ body: input.body, scope, kind, form, audiences })
  assertWrite(docCommandRefusal(scope, checked.findings))
}
