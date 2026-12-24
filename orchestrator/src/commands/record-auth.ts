// concern: cli
/** Registers record authentication grammar. Must not own authentication behavior. */
import { type Command, Option } from 'commander'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { repeatable } from '../../../shared/cli-repeat-guard.ts'
import {
  isModerationHideReason,
  MODERATION_HIDE_REASONS,
  type ModerationHideReason,
} from '../../../shared/moderation-hide-reason.ts'
import { parseNoteLabel } from '../../../shared/note-label.ts'
import {
  isOutsidePauseHours,
  OUTSIDE_PAUSE_DEFAULT_HOURS,
  OUTSIDE_PAUSE_MAX_HOURS,
} from '../../../shared/outside-write-decision.ts'
import { isHttpAddress } from '../../../shared/record-client-addresses.ts'
import { hasRecordIdShape } from '../../../shared/record-id.ts'
import {
  decideRecordPassword,
  PASSWORD_PROMPT_EOF_REFUSAL,
  RECORD_PASSWORD_ENV,
} from '../record/record-password.ts'
import { promptHidden } from './hidden-prompt.ts'
import { requestedMachineNames } from './machine-name-options.ts'
import { collect, log } from './support.ts'

const presentation = {
  log,
  exitCode: (code: number) => {
    process.exitCode = code
  },
}

type RecordCommands = typeof import('../record/record-command.ts')
type RecordCommandName = {
  [Name in keyof RecordCommands]: RecordCommands[Name] extends (...args: never[]) => unknown
    ? Name
    : never
}[keyof RecordCommands]

function lazyRecordCommand<Name extends RecordCommandName>(name: Name) {
  return async (
    ...args: Parameters<RecordCommands[Name]>
  ): Promise<Awaited<ReturnType<RecordCommands[Name]>>> => {
    const commands = await import('../record/record-command.ts')
    return await (
      commands[name] as unknown as (
        ...values: Parameters<RecordCommands[Name]>
      ) => ReturnType<RecordCommands[Name]>
    )(...args)
  }
}

const recordAuditSecretsCommand = lazyRecordCommand('recordAuditSecretsCommand')
const recordDoctorCommand = lazyRecordCommand('recordDoctorCommand')
const recordMigrateCommand = lazyRecordCommand('recordMigrateCommand')
const recordOutboxShowCommand = lazyRecordCommand('recordOutboxShowCommand')
const recordPublicDocClearCommand = lazyRecordCommand('recordPublicDocClearCommand')
const recordPublicDocDesignateCommand = lazyRecordCommand('recordPublicDocDesignateCommand')
const recordPublicDocListCommand = lazyRecordCommand('recordPublicDocListCommand')
const recordRedactSyncedCommand = lazyRecordCommand('recordRedactSyncedCommand')
const recordSpaceAcceptCommand = lazyRecordCommand('recordSpaceAcceptCommand')
const recordSpaceAccessGrantCommand = lazyRecordCommand('recordSpaceAccessGrantCommand')
const recordSpaceAccessListCommand = lazyRecordCommand('recordSpaceAccessListCommand')
const recordSpaceAccessWithdrawCommand = lazyRecordCommand('recordSpaceAccessWithdrawCommand')
const recordSpaceCreateCommand = lazyRecordCommand('recordSpaceCreateCommand')
const recordSpaceDeleteCommand = lazyRecordCommand('recordSpaceDeleteCommand')
const recordSpaceDeleteTrialCommand = lazyRecordCommand('recordSpaceDeleteTrialCommand')
const recordSpaceHiddenCommand = lazyRecordCommand('recordSpaceHiddenCommand')
const recordSpaceHideCommand = lazyRecordCommand('recordSpaceHideCommand')
const recordSpaceIntakeBlockCommand = lazyRecordCommand('recordSpaceIntakeBlockCommand')
const recordSpaceIntakeBlocksCommand = lazyRecordCommand('recordSpaceIntakeBlocksCommand')
const recordSpaceIntakePauseCommand = lazyRecordCommand('recordSpaceIntakePauseCommand')
const recordSpaceIntakeResumeCommand = lazyRecordCommand('recordSpaceIntakeResumeCommand')
const recordSpaceIntakeSetCommand = lazyRecordCommand('recordSpaceIntakeSetCommand')
const recordSpaceIntakeShowCommand = lazyRecordCommand('recordSpaceIntakeShowCommand')
const recordSpaceIntakeUnblockCommand = lazyRecordCommand('recordSpaceIntakeUnblockCommand')
const recordSpaceInvitationsCommand = lazyRecordCommand('recordSpaceInvitationsCommand')
const recordSpaceInviteCommand = lazyRecordCommand('recordSpaceInviteCommand')
const recordSpaceListCommand = lazyRecordCommand('recordSpaceListCommand')
const recordSpaceMemberRemoveCommand = lazyRecordCommand('recordSpaceMemberRemoveCommand')
const recordSpaceMoveProjectCommand = lazyRecordCommand('recordSpaceMoveProjectCommand')
const recordSpaceSwitchCommand = lazyRecordCommand('recordSpaceSwitchCommand')
const recordSpaceUnhideCommand = lazyRecordCommand('recordSpaceUnhideCommand')

async function showOutboxCommand(rowId: string): Promise<void> {
  if (!/^\d+$/.test(rowId)) {
    throw new Error(
      `orchestrator outbox ids are decimal row numbers; run \`${PLATFORM_SLUG} record outbox\` to list them`,
    )
  }
  const parsed = Number(rowId)
  if (!Number.isSafeInteger(parsed)) {
    throw new Error(
      `orchestrator outbox ids are decimal row numbers; run \`${PLATFORM_SLUG} record outbox\` to list them`,
    )
  }
  await recordOutboxShowCommand(parsed, presentation)
}

export function httpAddress(value: string): string {
  if (!isHttpAddress(value)) throw new Error('address must be an http or https URL')
  const url = new URL(value)
  if (url.username || url.password)
    throw new Error('address must not contain credentials; remove them')
  if (url.search) throw new Error('address must not contain a query; remove it')
  if (url.hash) throw new Error('address must not contain a fragment; remove it')
  return value
}

export async function promptPassword(
  input: NodeJS.ReadableStream & { isTTY?: boolean } = process.stdin,
  output: NodeJS.WritableStream = process.stderr,
  passwordFromEnvironment: string | undefined = process.env[RECORD_PASSWORD_ENV],
): Promise<string> {
  const decision = decideRecordPassword(passwordFromEnvironment, input.isTTY === true)
  if (decision.action === 'use-environment') return decision.password
  if (decision.action === 'refuse') throw new Error(decision.message)

  return promptHidden('Record password: ', PASSWORD_PROMPT_EOF_REFUSAL, input, output)
}

async function hostedCommand<T>(command: string, action: () => T): Promise<Awaited<T>> {
  const { requireHostedRecord } = await import('../record/record-write-authority.ts')
  requireHostedRecord(command)
  return await action()
}

function hostedRecord<T>(verb: string, action: () => T): Promise<Awaited<T>> {
  return hostedCommand(`${PLATFORM_SLUG} record ${verb}`, action)
}

function registerUseCommand(record: Command): void {
  record
    .command('use')
    .description('bind this machine to a hosted record')
    .argument('<address>', 'public record API address', httpAddress)
    .action(async (address) =>
      (await import('../record/record-use.ts')).useHostedRecord(String(address), {
        log,
        warn: console.warn,
      }),
    )
}

function registerLocalCommand(record: Command): void {
  record
    .command('local')
    .description('mark this orchestrator store as deliberately local')
    .option('--off', 'clear the deliberately-local mark')
    .action(async (options) =>
      (await import('../record/record-local-command.ts')).recordLocalCommand(!options.off, { log }),
    )
}

function registerIdentityCommands(record: Command): void {
  const presentation = { log }
  record
    .command('sign-up')
    .description('create a hosted record account, sign in, and apply machine settings')
    .requiredOption('--email <email>', 'email address for the new account')
    .requiredOption('--name <name>', 'display name for the new account')
    .action((options) =>
      hostedCommand(`${PLATFORM_SLUG} record sign-up`, async () =>
        (await import('../record/record-auth-command.ts')).signUpCommand(
          String(options.email),
          String(options.name),
          promptPassword,
          { log },
        ),
      ),
    )
  record
    .command('sign-in')
    .description('sign in to the hosted record and apply machine settings')
    .option('--email <email>', 'email address of the account')
    .option('--machine', 'sign in non-interactively with this machine credential')
    .action((options) =>
      hostedCommand(`${PLATFORM_SLUG} record sign-in`, async () => {
        const commands = await import('../record/record-auth-command.ts')
        if (options.machine && options.email)
          throw new Error('record sign-in accepts either --machine or --email, not both')
        if (options.machine) return commands.machineSignInCommand({ log })
        if (!options.email) throw new Error('record sign-in requires --email <email> or --machine')
        return commands.signInCommand(
          String(options.email),
          promptPassword,
          { log },
          (await import('../database/db.ts')).withDatabaseForMigrationStep,
        )
      }),
    )
  record
    .command('whoami')
    .description('show the signed-in hosted record identity')
    .action(() =>
      hostedCommand(`${PLATFORM_SLUG} record whoami`, async () =>
        (await import('../record/record-auth-command.ts')).whoamiCommand({ log }),
      ),
    )
  record
    .command('verify-email')
    .description('send verification mail to the signed-in account')
    .action(() =>
      hostedCommand(`${PLATFORM_SLUG} record verify-email`, async () =>
        (await import('../record/record-auth-command.ts')).verifyEmailCommand({ log }),
      ),
    )
  record
    .command('migrate')
    .description('apply pending hosted record migrations')
    .action(() => hostedRecord('migrate', () => recordMigrateCommand(presentation)))
}

function registerPublicDocCommands(record: Command): void {
  const presentation = { log }
  const publicDoc = record.command('public-doc').description('manage public document projects')
  publicDoc
    .command('designate')
    .description('designate a project as the public document source')
    .argument('<space-slug>')
    .argument('<project-name>')
    .action((spaceSlug, projectName) =>
      hostedCommand(`${PLATFORM_SLUG} record public-doc designate`, () =>
        recordPublicDocDesignateCommand(String(spaceSlug), String(projectName), presentation),
      ),
    )
  publicDoc
    .command('list')
    .description('list public document project designations')
    .option('--json', 'write the designations as JSON')
    .action((options) =>
      hostedCommand(`${PLATFORM_SLUG} record public-doc list`, () =>
        recordPublicDocListCommand({ json: Boolean(options.json) }, presentation),
      ),
    )
  publicDoc
    .command('clear')
    .description('clear a public document project designation')
    .argument('<space-slug>')
    .argument('<project-name>')
    .action((spaceSlug, projectName) =>
      hostedCommand(`${PLATFORM_SLUG} record public-doc clear`, () =>
        recordPublicDocClearCommand(String(spaceSlug), String(projectName), presentation),
      ),
    )
}

function registerPushCommands(record: Command): void {
  record
    .command('push-docs')
    .description('push local documents to the hosted record')
    .option('--dry-run', 'report document changes without pushing them')
    .action((options) =>
      hostedCommand(`${PLATFORM_SLUG} record push-docs`, async () =>
        (await import('../record/record-push-docs.ts')).pushDocsCommand(
          { dryRun: Boolean(options.dryRun) },
          { log },
        ),
      ),
    )
  record
    .command('push-catalogues')
    .description('push local catalogues and port items to the hosted record')
    .option('--dry-run', 'report the import plan without writing')
    .action((options) =>
      hostedCommand(`${PLATFORM_SLUG} record push-catalogues`, async () =>
        (await import('../record/record-push-catalogues.ts')).pushCataloguesCommand(
          { dryRun: Boolean(options.dryRun) },
          { log },
        ),
      ),
    )
}

function registerSpaceCommands(record: Command): void {
  const space = record.command('space').description('manage hosted record spaces')
  space
    .command('list')
    .description('list spaces available to the signed-in account')
    .action(() => hostedRecord('space list', () => recordSpaceListCommand(presentation)))
  registerSpaceLifetimeCommands(space)
  space
    .command('switch')
    .description('select the active hosted record space')
    .argument('<slug-or-id>')
    .option('--short-name <name>', 'short machine name')
    .option('--display-name <name>', 'display machine name')
    .action((value, options) =>
      hostedCommand(`${PLATFORM_SLUG} record space switch`, async () =>
        recordSpaceSwitchCommand(String(value), presentation, await requestedMachineNames(options)),
      ),
    )
  space
    .command('invite')
    .description('invite an email address to a record space')
    .requiredOption('--email <email>', 'email address to invite')
    .option('--space <slug>', 'record space to invite into')
    .option('--role <role>', 'member, admin, or owner', 'member')
    .action((options) =>
      hostedCommand(`${PLATFORM_SLUG} record space invite`, () =>
        recordSpaceInviteCommand(
          String(options.email),
          String(options.role),
          options.space,
          presentation,
        ),
      ),
    )
  registerSpaceMemberCommands(space)
  space
    .command('invitations')
    .description('list invitations available to the signed-in account')
    .action(() =>
      hostedCommand(`${PLATFORM_SLUG} record space invitations`, () =>
        recordSpaceInvitationsCommand(presentation),
      ),
    )
  space
    .command('accept')
    .description('accept an invitation to a hosted record space')
    .argument('<invitation-id>')
    .option('--short-name <name>', 'short machine name')
    .option('--display-name <name>', 'display machine name')
    .action((value, options) =>
      hostedCommand(`${PLATFORM_SLUG} record space accept`, async () =>
        recordSpaceAcceptCommand(String(value), presentation, await requestedMachineNames(options)),
      ),
    )
  space
    .command('move-project')
    .description('move a registered project to another space')
    .argument('<project>')
    .requiredOption('--to <slug-or-id>', 'destination space slug or identifier')
    .option('--dry-run', 'report the project records that would move')
    .option('--confirm <count>', 'expected number of project records to move')
    .action((project, options) =>
      hostedCommand(`${PLATFORM_SLUG} record space move-project`, () =>
        recordSpaceMoveProjectCommand(
          String(project),
          String(options.to),
          {
            dryRun: Boolean(options.dryRun),
            ...(options.confirm === undefined ? {} : { confirm: Number(options.confirm) }),
          },
          presentation,
        ),
      ),
    )
  registerSpaceAccessCommands(space)
  registerSpaceIntakeCommands(space)
  registerSpaceModerationCommands(space)
}

function registerSpaceMemberCommands(space: Command): void {
  space
    .command('member')
    .description('manage hosted record space members')
    .command('remove')
    .description('remove a member from a hosted record space')
    .argument('<email>')
    .requiredOption('--space <slug>', 'record space to remove the member from')
    .action((email, options) =>
      hostedCommand(`${PLATFORM_SLUG} record space member remove`, () =>
        recordSpaceMemberRemoveCommand(String(email), String(options.space), presentation),
      ),
    )
}

function registerSpaceLifetimeCommands(space: Command): void {
  space
    .command('create')
    .description('create a hosted record space and report how to switch back')
    .requiredOption('--name <name>', 'display name for the new space')
    .requiredOption('--slug <slug>', 'URL slug for the new space')
    .option('--trial', 'mark this trial-prefixed space for trial teardown')
    .action((options) =>
      hostedCommand(`${PLATFORM_SLUG} record space create`, () =>
        recordSpaceCreateCommand(
          String(options.name),
          String(options.slug),
          presentation,
          Boolean(options.trial),
        ),
      ),
    )
  space
    .command('delete')
    .description('delete one hosted record space after confirmation')
    .argument('<slug>')
    .requiredOption('--confirm <slug>', 'repeat the space slug')
    .action((slug, options) =>
      hostedCommand(`${PLATFORM_SLUG} record space delete`, () =>
        recordSpaceDeleteCommand(String(slug), String(options.confirm), presentation),
      ),
    )
  space
    .command('delete-trial')
    .description('tear down one marked trial space and neutralize its trial accounts')
    .argument('<slug>')
    .action((slug) =>
      hostedCommand(`${PLATFORM_SLUG} record space delete-trial`, () =>
        recordSpaceDeleteTrialCommand(String(slug), presentation),
      ),
    )
}

function moderationTarget(value: string): { message: string } | { note: string } {
  if (hasRecordIdShape(value)) return { message: value }
  parseNoteLabel(value)
  return { note: value }
}

function moderationReason(value: string): ModerationHideReason {
  if (!isModerationHideReason(value))
    throw new Error(`reason must be one of: ${MODERATION_HIDE_REASONS.join(', ')}`)
  return value
}

function registerSpaceModerationCommands(space: Command): void {
  space
    .command('hide')
    .description('hide a board message or note; shared-space notices cannot be hidden (owner only)')
    .argument('<message-id|project#number>')
    .requiredOption('--space <slug>', 'record space containing the row')
    .requiredOption('--reason <reason>', 'moderation reason', moderationReason)
    .action((value, options) =>
      hostedCommand(`${PLATFORM_SLUG} record space hide`, () =>
        recordSpaceHideCommand(
          moderationTarget(String(value)),
          options.reason,
          options.space,
          presentation,
        ),
      ),
    )
  space
    .command('unhide')
    .description('unhide a board message or note (owner only)')
    .argument('<message-id|project#number>')
    .requiredOption('--space <slug>', 'record space containing the row')
    .action((value, options) =>
      hostedCommand(`${PLATFORM_SLUG} record space unhide`, () =>
        recordSpaceUnhideCommand(moderationTarget(String(value)), options.space, presentation),
      ),
    )
  space
    .command('hidden')
    .description('list hidden board messages and notes (owner only)')
    .action(() =>
      hostedCommand(`${PLATFORM_SLUG} record space hidden`, () =>
        recordSpaceHiddenCommand(presentation),
      ),
    )
}

function registerSpaceIntakeCommands(space: Command): void {
  const intake = space.command('intake').description('manage the outside intake project')
  intake
    .command('show')
    .description('show the active space outside intake project')
    .action(() =>
      hostedCommand(`${PLATFORM_SLUG} record space intake show`, () =>
        recordSpaceIntakeShowCommand(presentation),
      ),
    )
  intake
    .command('set')
    .description('set a record space outside intake project (owner only)')
    .argument('<project>')
    .requiredOption('--space <slug>', 'record space whose outside intake changes')
    .action((project, options) =>
      hostedCommand(`${PLATFORM_SLUG} record space intake set`, () =>
        recordSpaceIntakeSetCommand(String(project), options.space, presentation),
      ),
    )
  intake
    .command('pause')
    .description('pause outside writes to a record space (owner only)')
    .requiredOption('--space <slug>', 'record space whose outside intake changes')
    .option('--hours <n>', 'whole hours to pause', parseOutsideHours, OUTSIDE_PAUSE_DEFAULT_HOURS)
    .action((options) =>
      hostedCommand(`${PLATFORM_SLUG} record space intake pause`, () =>
        recordSpaceIntakePauseCommand(Number(options.hours), options.space, presentation),
      ),
    )
  intake
    .command('resume')
    .description('resume outside writes to a record space (owner only)')
    .requiredOption('--space <slug>', 'record space whose outside intake changes')
    .action((options) =>
      hostedCommand(`${PLATFORM_SLUG} record space intake resume`, () =>
        recordSpaceIntakeResumeCommand(options.space, presentation),
      ),
    )
  intake
    .command('blocks')
    .description('list outside-author blocks in the active space (owner only)')
    .option('--json', 'write the blocks as JSON')
    .action((options) =>
      hostedCommand(`${PLATFORM_SLUG} record space intake blocks`, () =>
        recordSpaceIntakeBlocksCommand({ json: Boolean(options.json) }, presentation),
      ),
    )
  intake
    .command('block')
    .description('block an outside author from a record space (owner only)')
    .requiredOption('--space <slug>', 'record space whose outside block changes')
    .option('--message <id>', 'identify the author by a board message')
    .option('--note <label>', 'identify the author by a project#number note')
    .option('--hours <n>', 'whole hours before the block ends', parseOutsideHours)
    .action((options) => {
      const message = options.message === undefined ? undefined : String(options.message)
      const note = options.note === undefined ? undefined : String(options.note)
      if ((message === undefined) === (note === undefined))
        throw new Error('exactly one of --message or --note is required')
      return hostedCommand(`${PLATFORM_SLUG} record space intake block`, () =>
        recordSpaceIntakeBlockCommand(
          {
            ...(message === undefined ? {} : { message }),
            ...(note === undefined ? {} : { note }),
            ...(options.hours === undefined ? {} : { hours: Number(options.hours) }),
          },
          options.space,
          presentation,
        ),
      )
    })
  intake
    .command('unblock')
    .description('remove an outside-author block from a record space (owner only)')
    .argument('<user-id>')
    .requiredOption('--space <slug>', 'record space whose outside block changes')
    .action((userId, options) =>
      hostedCommand(`${PLATFORM_SLUG} record space intake unblock`, () =>
        recordSpaceIntakeUnblockCommand(String(userId), options.space, presentation),
      ),
    )
}

function parseOutsideHours(value: string): number {
  const hours = Number(value)
  if (!isOutsidePauseHours(hours))
    throw new Error(`hours must be a whole number from 1 through ${OUTSIDE_PAUSE_MAX_HOURS}`)
  return hours
}

function registerSpaceAccessCommands(space: Command): void {
  const access = space.command('access').description('manage hosted config access')
  access
    .command('list')
    .description('list members and config access')
    .action(() =>
      hostedCommand(`${PLATFORM_SLUG} record space access list`, () =>
        recordSpaceAccessListCommand(presentation),
      ),
    )
  access
    .command('grant')
    .description('grant config access to a member')
    .argument('<email>')
    .option('--space <slug>', 'record space whose config access changes')
    .action((email, options) =>
      hostedCommand(`${PLATFORM_SLUG} record space access grant`, () =>
        recordSpaceAccessGrantCommand(String(email), options.space, presentation),
      ),
    )
  access
    .command('withdraw')
    .description('withdraw config access from a member')
    .argument('<email>')
    .option('--space <slug>', 'record space whose config access changes')
    .action((email, options) =>
      hostedCommand(`${PLATFORM_SLUG} record space access withdraw`, () =>
        recordSpaceAccessWithdrawCommand(String(email), options.space, presentation),
      ),
    )
}

async function retryOutboxCommand(
  rowId: string | undefined,
  matching: string | undefined,
): Promise<void> {
  if ((rowId === undefined) === (matching === undefined)) {
    throw new Error(
      `exactly one retry form is required: \`${PLATFORM_SLUG} record outbox retry <row-id>\` or \`${PLATFORM_SLUG} record outbox retry --matching <text>\``,
    )
  }
  if (rowId !== undefined) {
    const { retryOutboxRow } = await import('../record/outbox-quarantine.ts')
    retryOutboxRow(Number(rowId))
    log(`outbox row ${String(rowId)} will retry on the next sync`)
    return
  }
  // An empty needle matches every reason, which would retry the whole quarantine.
  if (matching!.trim() === '') {
    throw new Error(
      `--matching requires non-empty text; name part of an orchestrator quarantine reason shown by \`${PLATFORM_SLUG} record outbox\``,
    )
  }
  const { retryOutboxRowsMatching } = await import('../record/outbox-quarantine.ts')
  const count = retryOutboxRowsMatching(matching!)
  log(`${count} orchestrator outbox rows will retry on the next sync`)
}

function registerOutboxCommands(record: Command): void {
  const outbox = record.command('outbox').description('operate on orchestrator outbox rows')
  outbox
    .command('show')
    .description(
      'show an outbox entry: for a hub entry, any values kept after a hosted delete; for an orchestrator row, its state and payload field sizes, never values',
    )
    .argument('<row-id>')
    .action((rowId) => showOutboxCommand(String(rowId)))
  outbox
    .command('retry')
    .description('queue an outbox row for another delivery attempt')
    .argument('[row-id]')
    .option(
      '--matching <text>',
      'retry quarantined orchestrator rows whose reason contains the text',
    )
    .action((rowId, options) =>
      retryOutboxCommand(
        rowId,
        options.matching === undefined ? undefined : String(options.matching),
      ),
    )
  outbox
    .command('retire')
    .description('retire an outbox row after proving its dependencies')
    .argument('<row-id>')
    .requiredOption('--reason <text>', 'reason the outbox row is retired')
    .action(async (rowId, options) => {
      const { retireOutboxRowWithDependencyProof } = await import('../record/outbox-operator.ts')
      retireOutboxRowWithDependencyProof(Number(rowId), String(options.reason))
      log(`outbox row ${String(rowId)} retired`)
    })
  outbox
    .command('restore-questions')
    .description('restore retired question snapshots to their hosted record spaces')
    .option('--dry-run', "resolve each question snapshot's destination space without sending it")
    .action((options) =>
      hostedCommand(`${PLATFORM_SLUG} record outbox restore-questions`, async () =>
        (await import('../record/record-restore-questions.ts')).restoreQuestionsCommand(
          { dryRun: Boolean(options.dryRun) },
          {
            log,
            setExitCode: (code) => {
              process.exitCode = code
            },
          },
        ),
      ),
    )
}

function registerDocOwnerCommands(record: Command): void {
  record
    .command('doc-owners')
    .description(
      'report project-less docs per hosted space and local docs whose owner differs from their stored space',
    )
    .action(async () =>
      (await import('../record/record-doc-owner-command.ts')).recordDocOwnersCommand({
        log,
        exitCode: (code) => {
          process.exitCode = code
        },
      }),
    )
  record
    .command('doc-owners-repair')
    .description('move reported legacy project-less docs into the personal space')
    .option('--write', 'apply the reported moves; without this flag the command is a dry run')
    .addOption(
      repeatable(
        new Option(
          '--only <scope/subject-or-_/slug>',
          'limit the repair to this reported address (repeatable)',
        )
          .argParser(collect)
          .default([]),
      ),
    )
    .addHelpText(
      'after',
      `\nUse after \`${PLATFORM_SLUG} record doc-owners\` reports project-less docs in a non-personal hosted space. The dry run reads and lists the complete current rows but writes nothing. --write creates each current document in the personal space and then tombstones its source; source history stays with that tombstone. The command refuses unreadable or unwritable spaces, unsafe relationships, unreported --only addresses, and personal-space collisions with different content. Clear the named refusal and run the same command again.\n\nExample:\n  ${PLATFORM_SLUG} record doc-owners-repair --only settings/_/machine --write\n`,
    )
    .action(async (options) =>
      (await import('../record/record-doc-owner-repair-command.ts')).recordDocOwnersRepairCommand(
        {
          write: Boolean(options.write),
          only: Array.isArray(options.only) ? options.only.map(String) : [],
        },
        {
          log,
          exitCode: (code) => {
            process.exitCode = code
          },
        },
      ),
    )
}

export function register(program: Command): void {
  const record = program.command('record').description('manage the hosted record and its outbox')
  registerUseCommand(record)
  registerLocalCommand(record)
  registerIdentityCommands(record)
  registerPublicDocCommands(record)
  registerPushCommands(record)
  registerSpaceCommands(record)
  registerDocOwnerCommands(record)
  record
    .command('audit-secrets')
    .description('scan local outbox or hosted free text for secret material')
    .option('--json', 'write the audit findings as JSON')
    .option('--ids', 'include row identifiers in text output')
    .option('--hosted', 'scan hosted record free-text columns instead of the local outbox')
    .option('--rule <name>', 'include only matches from one named rule')
    .action((options) =>
      recordAuditSecretsCommand(
        {
          json: Boolean(options.json),
          ids: Boolean(options.ids),
          hosted: Boolean(options.hosted),
          ...(options.rule === undefined ? {} : { rule: String(options.rule) }),
        },
        presentation,
      ),
    )
  record
    .command('redact-synced')
    .description('redact secret material from synchronized record payloads')
    .option('--rules <comma-list>', 'comma-separated redaction rules to apply')
    .option('--dry-run', 'report redactions without writing them')
    .action((options) =>
      recordRedactSyncedCommand(
        {
          ...(options.rules === undefined ? {} : { rules: String(options.rules) }),
          dryRun: Boolean(options.dryRun),
        },
        presentation,
      ),
    )
  registerOutboxCommands(record)
  record
    .command('publish')
    .description('publish hosted record snapshots')
    .action(async () => {
      const [{ publishSnapshotsCommand }, { recordPublishAvailability }] = await Promise.all([
        import('../record/record-publish.ts'),
        import('../record/record-write-authority.ts'),
      ])
      return publishSnapshotsCommand(
        {
          log,
          setExitCode: (code) => {
            process.exitCode = code
          },
        },
        { availability: recordPublishAvailability() },
      )
    })
  record
    .command('doctor')
    .description('check hosted record configuration and access')
    .action(async () => {
      const { projects } = await import('../project/projects.ts')
      return recordDoctorCommand(
        {
          log,
          exitCode: (code) => {
            process.exitCode = code
          },
        },
        projects().map((project) => ({
          name: project.name,
          space: project.settings.space ?? null,
        })),
      )
    })
}
