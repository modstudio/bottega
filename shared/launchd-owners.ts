// concern: launchd installer ownership
/** Names launchd template owners and classifies checkout-only installers. */

import { PLATFORM_SLUG } from './brand.ts'
import type { CheckoutScheduleOwnerFact } from './schedule-policy.ts'

export const LAUNCHD_TEMPLATE_OWNERS = [
  { concern: 'hub', directory: 'launchd', command: 'hub/bin/install-launchd.sh' },
  { concern: 'ops', directory: 'launchd', command: 'ops/install.sh' },
] as const

/** Return the canonical launchd template owner for one installer concern. */
export function launchdOwnerCommand(concern: string): string {
  const owner = LAUNCHD_TEMPLATE_OWNERS.find((candidate) => candidate.concern === concern)
  if (!owner) throw new Error(`no launchd template owner for concern ${concern}`)
  return owner.command
}

export const SETUP_APPLY_COMMAND = `${PLATFORM_SLUG} machine setup apply`

/** Return the schedule installer command appropriate to the running platform. */
export function scheduleInstallerCommand(platform: NodeJS.Platform, ownerCommand: string): string {
  return platform === 'linux' ? SETUP_APPLY_COMMAND : ownerCommand
}

const CHECKOUT_ONLY_INSTALLERS = new Set<string>(
  LAUNCHD_TEMPLATE_OWNERS.map(({ command }) => command),
)

/** Answer whether an owner command exists only in a source checkout. */
export function isCheckoutOnlyLaunchAgentInstaller(command: string): boolean {
  return CHECKOUT_ONLY_INSTALLERS.has(command)
}

/** Normalize installer ownership into the plain facts schedule policy consumes. */
export function checkoutScheduleOwnerFacts(
  owners: readonly { label: string; command: string }[],
): CheckoutScheduleOwnerFact[] {
  return owners.map(({ label, command }) => ({
    label,
    checkoutOnly: isCheckoutOnlyLaunchAgentInstaller(command),
  }))
}
