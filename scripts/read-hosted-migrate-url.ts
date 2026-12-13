import { resolveOperatorCredential } from '../orchestrator/src/config/operator-credential.ts'
import { registerStandardRuntime } from '../orchestrator/src/runtime/runtime-registration.ts'
import { PLATFORM_SLUG } from '../shared/brand.ts'
import {
  operatorCredentialPath,
  operatorCredentialRevealArgv,
  RECORD_MIGRATE_OPERATOR_CREDENTIAL,
} from '../shared/operator-credentials.ts'
import { secretResolutionFailure } from '../shared/secret-resolution-failure.ts'

registerStandardRuntime()

const credential = RECORD_MIGRATE_OPERATOR_CREDENTIAL

type ReadHostedMigrateUrlDependencies = {
  outputIsTTY: boolean
  resolveCredential?: typeof resolveOperatorCredential
  writeError?: (message: string) => void
  writeValue?: (value: string) => void
}

export async function readHostedMigrateUrl({
  outputIsTTY,
  resolveCredential = resolveOperatorCredential,
  writeError = console.error,
  writeValue = (value) => process.stdout.write(value),
}: ReadHostedMigrateUrlDependencies): Promise<number> {
  if (outputIsTTY) {
    writeError('REFUSE: this command writes a credential for command substitution only')
    return 1
  }

  let value: string | undefined
  try {
    value = await resolveCredential(credential.identity, credential.overrideVariable)
  } catch (error) {
    const cause = error instanceof Error ? error.message : String(error)
    const mappingCommand = [
      PLATFORM_SLUG,
      ...operatorCredentialRevealArgv(credential, ['<command>']),
    ].join(' ')
    writeError(
      secretResolutionFailure(error) ??
        `credential ${operatorCredentialPath(credential)} could not be resolved: ${cause}\nset ${credential.overrideVariable} without printing it: ${mappingCommand}`,
    )
    return 2
  }

  if (!value) return 1
  writeValue(value)
  return 0
}

if (import.meta.main) {
  const exitCode = await readHostedMigrateUrl({ outputIsTTY: process.stdout.isTTY === true })
  if (exitCode !== 0) process.exit(exitCode)
}
