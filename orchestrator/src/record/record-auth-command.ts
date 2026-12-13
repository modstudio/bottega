// concern: record-auth-command
/** Owns record sign-in presentation and local bearer storage. Must not know run phases. */
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { ConfigClientError, machineConfigClient } from '../../../shared/config-client.ts'
import { readRecordMachineKey } from '../../../shared/record-machine-key.ts'
import { recordSignInRemedy } from '../../../shared/record-remedies.ts'
import { probeRecordSessionStore, writeRecordSessionToken } from '../../../shared/record-session.ts'
import { refusal } from '../../../shared/refusal.ts'
import { automaticallyAdoptHostedBoard } from '../board/board-auto-adoption.ts'
import { claimCurrentMachineKey } from '../config/machine-identity.ts'
import { retireUnusedDefaultLocalProject } from '../project/default-local-project-retirement.ts'
import { reportCheckedOutHostedProjects } from '../project/project-checkout-adoption.ts'
import { adoptAllHostedProjectIdentities, formatProjectRelink } from '../project/project-relink.ts'
import { RefusalError } from '../refusal-error.ts'
import {
  type MachineSettingsApplyResult,
  printMachineSettingsApplyResults,
  settingsApplyLockSkipped,
} from '../settings/settings-machine-apply.ts'
import { applyCurrentMachineSettings } from '../settings/settings-machine-apply-runtime.ts'
import { activeSpaceInvariant } from './active-space-invariant.ts'
import { rememberHostedRecord } from './install-binding-write.ts'
import {
  RecordApiRequestError,
  type RecordSessionResult,
  recordApiClient,
  recordApiSignIn,
  recordApiSignUp,
} from './record-api-client.ts'
import { recordApiSendVerificationEmail } from './record-email-verification-client.ts'
import {
  uploadLocalWorkflowHistory,
  type WithMaintenanceDatabase,
} from './record-history-upload.ts'
import { pushDocsCommand } from './record-push-docs.ts'

export {
  decideRecordPassword,
  PASSWORD_PROMPT_EOF_REFUSAL,
  RECORD_PASSWORD_ENV,
} from './record-password.ts'

import { RECORD_PASSWORD_ENV } from './record-password.ts'
import { rememberSignedInRecordUser } from './record-session.ts'
import { recordMemberships } from './record-space.ts'

type Presentation = { log(value: string): void }

type SignedInMachineSetupDependencies = {
  applySettings(): Promise<MachineSettingsApplyResult[]>
}

const signedInMachineSetupDependencies: SignedInMachineSetupDependencies = {
  applySettings: () => applyCurrentMachineSettings({ check: false }),
}

type VerificationEmailAction =
  | { action: 'already-verified'; email: string }
  | { action: 'send'; email: string }

type RecordAuthCommandDependencies = {
  probeSessionStore(): void
  signIn(email: string, password: string): Promise<RecordSessionResult>
  signUp(email: string, name: string, password: string): Promise<RecordSessionResult>
}

const recordAuthCommandDependencies: RecordAuthCommandDependencies = {
  probeSessionStore: probeRecordSessionStore,
  signIn: recordApiSignIn,
  signUp: recordApiSignUp,
}

export async function recordPassword(readPassword: () => Promise<string>): Promise<string> {
  const password = process.env[RECORD_PASSWORD_ENV] ?? (await readPassword())
  if (!password) throw new Error('record password is required')
  return password
}

export async function signUpCommand(
  email: string,
  name: string,
  readPassword: () => Promise<string>,
  presentation: Presentation,
  dependencies: RecordAuthCommandDependencies = recordAuthCommandDependencies,
  machineDependencies: SignedInMachineSetupDependencies = signedInMachineSetupDependencies,
): Promise<void> {
  const password = await recordPassword(readPassword)
  dependencies.probeSessionStore()
  let result: RecordSessionResult
  try {
    result = await dependencies.signUp(email, name, password)
  } catch (error) {
    existingAccountSignUpRefusal(error, email)
  }
  await completeRecordSessionCommand(result, presentation, 'signed up')
  await applySignedInMachineSettings(presentation, machineDependencies.applySettings)
}

function existingAccountSignUpRefusal(error: unknown, email: string): never {
  const message = error instanceof Error ? error.message : String(error)
  if (!(error instanceof RecordApiRequestError) || !error.existingAccount) throw error
  throw new RefusalError(
    refusal('record.account-already-exists', message, recordSignInRemedy(email)),
  )
}

async function completeRecordSessionCommand(
  result: RecordSessionResult,
  presentation: Presentation,
  completion: 'signed in' | 'signed up',
): Promise<void> {
  writeRecordSessionToken(result.token)
  rememberSignedInRecordUser(result.user)
  rememberHostedRecord()
  try {
    await retireUnusedDefaultLocalProject()
  } catch (error) {
    presentation.log(
      `default local project retirement failed: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  const identity = await recordMemberships()
  const active = activeSpaceInvariant(identity)
  if (!active.holds) throw new Error(active.message)
  presentation.log(`${completion} ${result.user.email}`)
  presentation.log(`active record space ${active.active?.slug ?? active.active?.spaceId ?? 'none'}`)
}

async function completeSignedInMachineSetup(
  presentation: Presentation,
  withDatabase: WithMaintenanceDatabase,
  dependencies: SignedInMachineSetupDependencies,
): Promise<void> {
  try {
    await claimCurrentMachineKey()
  } catch (error) {
    presentation.log(
      `machine key claim failed: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  await reportCheckedOutHostedProjects(presentation, `${PLATFORM_SLUG} record sign-in`)
  const adoptions = await adoptAllHostedProjectIdentities()
  for (const adoption of adoptions) {
    if (adoption.status === 'relinked') presentation.log(formatProjectRelink(adoption))
    else if (adoption.status === 'retired-namesake') presentation.log(adoption.message)
    else if (adoption.status === 'failed')
      presentation.log(
        `${adoption.name}: project identity adoption failed: ${adoption.message}; run \`${PLATFORM_SLUG} project relink ${adoption.name}\``,
      )
  }
  await uploadLocalWorkflowHistory(adoptions, presentation, { withDatabase })
  await pushDocsCommand({ dryRun: false }, presentation)
  await automaticallyAdoptHostedBoard(presentation, { signedIn: () => true })
  await applySignedInMachineSettings(presentation, dependencies.applySettings)
}

export async function applySignedInMachineSettings(
  presentation: Presentation,
  applySettings: SignedInMachineSetupDependencies['applySettings'],
): Promise<void> {
  const remedy = `run \`${PLATFORM_SLUG} machine settings apply\``
  try {
    const results = await applySettings()
    printMachineSettingsApplyResults(results, (value) => presentation.log(String(value)))
    if (results.some((result) => result.outcome === 'refused' || settingsApplyLockSkipped(result)))
      presentation.log(remedy)
  } catch (error) {
    presentation.log(
      `machine settings apply failed: ${error instanceof Error ? error.message : String(error)}`,
    )
    presentation.log(remedy)
  }
}

export async function signInCommand(
  email: string,
  readPassword: () => Promise<string>,
  presentation: Presentation,
  withDatabase: WithMaintenanceDatabase,
  dependencies: RecordAuthCommandDependencies = recordAuthCommandDependencies,
  machineDependencies: SignedInMachineSetupDependencies = signedInMachineSetupDependencies,
): Promise<void> {
  const password = await recordPassword(readPassword)
  dependencies.probeSessionStore()
  const result = await dependencies.signIn(email, password)
  await completeSignInCommand(result, presentation, withDatabase, machineDependencies)
}

type MachineSignInDependencies = {
  readKey(): string | null
  whoami(): ReturnType<ReturnType<typeof machineConfigClient>['whoami']>
}

const machineSignInDependencies: MachineSignInDependencies = {
  readKey: readRecordMachineKey,
  whoami: () => machineConfigClient().whoami(),
}

export async function machineSignInCommand(
  presentation: Presentation,
  dependencies: MachineSignInDependencies = machineSignInDependencies,
): Promise<void> {
  if (!dependencies.readKey())
    throw new Error(
      `no machine credential is stored; run \`${PLATFORM_SLUG} record sign-in --email <email>\`, then re-approve this machine`,
    )
  try {
    const identity = await dependencies.whoami()
    rememberSignedInRecordUser(identity.user)
    rememberHostedRecord()
    presentation.log(`signed in ${identity.machine ?? 'machine'}`)
  } catch (error) {
    if (
      !(
        error instanceof ConfigClientError &&
        error.reason === 'response' &&
        (error.status === 401 || error.status === 403)
      )
    )
      throw error
    throw new Error(
      `the stored machine credential was refused; run \`${PLATFORM_SLUG} record sign-in --email <email>\`, then re-approve this machine`,
    )
  }
}

export async function completeSignInCommand(
  result: RecordSessionResult,
  presentation: Presentation,
  withDatabase: WithMaintenanceDatabase,
  machineDependencies: SignedInMachineSetupDependencies = signedInMachineSetupDependencies,
): Promise<void> {
  await completeRecordSessionCommand(result, presentation, 'signed in')
  await completeSignedInMachineSetup(presentation, withDatabase, machineDependencies)
}

export async function whoamiCommand(presentation: Presentation): Promise<void> {
  const identity = await recordApiClient().whoami()
  rememberSignedInRecordUser(identity.user)
  presentation.log(JSON.stringify(identity))
}

export function verificationEmailAction(user: Record<string, unknown>): VerificationEmailAction {
  if (typeof user.email !== 'string' || typeof user.emailVerified !== 'boolean')
    throw new Error('record API returned an invalid identity')
  return user.emailVerified
    ? { action: 'already-verified', email: user.email }
    : { action: 'send', email: user.email }
}

export async function verifyEmailCommand(
  presentation: Presentation,
  dependencies = {
    identity: () => recordApiClient().whoami(),
    send: recordApiSendVerificationEmail,
  },
): Promise<void> {
  const decision = verificationEmailAction((await dependencies.identity()).user)
  if (decision.action === 'already-verified') {
    presentation.log(`${decision.email} is already verified`)
    return
  }
  await dependencies.send(decision.email)
  presentation.log(`verification mail sent to ${decision.email}`)
}
