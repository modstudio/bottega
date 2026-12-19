// concern: config-refusals
/** Knows the refusals for machine config command flags, config keys and values, one builder and one code per condition; it must not know stores, rows or rendering. */
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { DISPLAY_TIMEZONE_KEY } from '../../../shared/machine-config.ts'
import { refusal } from '../../../shared/refusal.ts'
import { RefusalError } from '../refusal-error.ts'

/** The refusal for a user-only machine config write attempted from an orchestrator worker run; `command` is what the user runs. */
export function workerRunUserOnlyRefusal(command: string): RefusalError {
  return new RefusalError(
    refusal(
      'config.worker-run-user-only',
      'refusing user-only machine config write from an orchestrator worker run',
      { kind: 'edit', text: `ask the user to run ${command}` },
    ),
  )
}

/** The refusal for a config key outside every accepted family. */
export function configKeyFamilyRefusal(key: string): RefusalError {
  return new RefusalError(
    refusal(
      'config.key-family-unknown',
      `refusing config key ${key}: accepted registered setting key families are machine catalogue keys, ${DISPLAY_TIMEZONE_KEY}, autonomy.*, and subscription.<harness>.monthly_usd; configuration value paths have two or three lower-case slug segments separated by /`,
      {
        kind: 'edit',
        text: `use a key from an accepted family; ${PLATFORM_SLUG} config list --machine names the machine keys`,
      },
    ),
  )
}

/** The refusal for a config key addressed in a scope that is not its home; `remedy` is the edit that targets its home. */
export function configKeyHomeRefusal(
  key: string,
  chosenLabel: string,
  homeLabel: string,
  remedy: string,
): RefusalError {
  return new RefusalError(
    refusal(
      'config.key-wrong-home',
      `refusing config key ${key} in ${chosenLabel}: its home is ${homeLabel}`,
      { kind: 'edit', text: remedy },
    ),
  )
}

/** The refusal for a display time zone that is not an IANA name. */
export function displayTimezoneInvalidRefusal(key: string, value: string): RefusalError {
  return new RefusalError(
    refusal('config.timezone-invalid', `refusing ${key} ${value}: not an IANA time zone`, {
      kind: 'edit',
      text: `pass an IANA time zone, e.g. ${PLATFORM_SLUG} config set ${key} America/New_York`,
    }),
  )
}

/** The refusal for a subscription price that is not a non-negative number. */
export function subscriptionPriceInvalidRefusal(key: string): RefusalError {
  return new RefusalError(
    refusal(
      'config.subscription-price-invalid',
      `refusing config key ${key}: value must be a non-negative number`,
      { kind: 'edit', text: `pass a non-negative number as the value for ${key}` },
    ),
  )
}
