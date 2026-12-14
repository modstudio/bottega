// concern: refusal pass port
/** The question a hub verb asks when a refusal might be passed by an override. Knows the question and its answer shape; must not know the override policy, the request or the store that records a pass. */
import { PLATFORM_SLUG } from '../../shared/brand.ts'
import { renderOverrideEntry } from '../../shared/override-vocabulary.ts'

export type RefusalPass = {
  pass(code: string, subject: { kind: string; id: string }): boolean
  remedy(code: string): { kind: 'edit'; text: string }
}

const unavailable: RefusalPass = {
  pass: () => false,
  remedy: () => ({
    kind: 'edit',
    text: `run the command through the ${PLATFORM_SLUG} binary: ${renderOverrideEntry({ bin: PLATFORM_SLUG, code: '<code>', followedBy: '<command>' })}`,
  }),
}

let installed: RefusalPass | null = null

/** Installs the pass the binary supplies, or clears it with null. */
export function installRefusalPass(pass: RefusalPass | null): void {
  installed = pass
}

/**
 * The installed pass, or one that never passes and says to run through the binary.
 * @public A hub refusal site asks it as that site adopts the override pass.
 */
export function refusalPass(): RefusalPass {
  return installed ?? unavailable
}
