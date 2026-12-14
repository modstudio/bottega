// concern: cli
/** Registers session lifecycle adapters. */

import { type Command, InvalidArgumentError, Option } from 'commander'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { repeatable } from '../../../shared/cli-repeat-guard.ts'
import { renderOverrideEntry } from '../../../shared/override-vocabulary.ts'
import { collect, HEARTBEAT_UNARMED_ENTRY, log } from './support.ts'

async function repairAskingTurnsBeforeServiceRead(): Promise<void> {
  const { db, storeWritesRefused } = await import('../database/db.ts')
  if (storeWritesRefused()) return
  const { repairAskingTurns } = await import('../run/run-liveness.ts')
  repairAskingTurns(db(), new Date().toISOString())
}

/**
 * A cosmetic label must never cost the Stop summary: an unreadable machine config yields no name,
 * as readCachedDisplayTimezone yields no zone.
 */
export async function readMachineShortName(env: Record<string, string | undefined>) {
  try {
    const { storedMachineNames } = await import('../../../shared/machine-config.ts')
    return storedMachineNames(env)?.shortName ?? null
  } catch {
    return null
  }
}

function stopSummaryBlockKey(value: string): string {
  if (!/^[0-9a-f]+$/i.test(value)) throw new InvalidArgumentError('block key must be hexadecimal')
  return value
}

function positivePid(value: string): number {
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed) || parsed <= 1)
    throw new InvalidArgumentError('harness pid must be a positive process id')
  return parsed
}

function registerStatus(session: Command): void {
  session
    .command('status')
    .description('summarize what is moving and what the calling session owes')
    .option('--stop', 'apply Stop-hook block-once state')
    .option('--session <id>', 'select the session to summarize')
    .addOption(
      new Option('--block-key <hex>', 'apply the previous Stop block key').argParser(
        stopSummaryBlockKey,
      ),
    )
    .option('--json', 'write the summary as JSON')
    .allowExcessArguments(false)
    .action(async (options) => {
      const [{ sessionId }, { sessionStopSummary }] = await Promise.all([
        import('../database/db.ts'),
        import('../session/stop-summary.ts'),
      ])
      if (options.blockKey && !options.stop)
        throw new Error('--block-key is only meaningful with --stop')
      const selectedSession = options.session ?? sessionId()
      if (!selectedSession) throw new Error('session identity is unavailable')
      const report = await sessionStopSummary({
        session: selectedSession,
        previousBlockKey: options.stop ? (options.blockKey ?? null) : null,
        machineShortName: await readMachineShortName(process.env),
      })
      log(options.json ? JSON.stringify(report) : report.lines.join('\n'))
    })
}

function registerReport(session: Command): void {
  session
    .command('report')
    .description(
      'measure task-cursor attribution and residue over a session window\n\nRuns in the window fall into four classes: bound runs carry a cursor id; admitted runs are unbound keyed runs whose task had an open cursor when the run started; keyless runs have no launch key; and keyed-uncovered runs had no matching open task cursor when they started. Bound and admitted runs count as on a cursor, while the "runs without a cursor" total is keyless plus keyed-uncovered. The report shows admitted runs separately as "on a task cursor but not bound" so the binding gap remains visible.\n\nHook output is grouped by event and kind. Its repeated-unchanged share compares each in-window fingerprint with every earlier fingerprint in the same session, event and kind, including emissions before the window. Detached recording child failures are appended to the per-user state file `orchestrator/hook-emission.log`.\n\nUnanswered questions use the durable open-question predicate: neither answered nor closed. This differs from question inbox, which lists its needs-attention subset. Past-window admitted runs, unscored runs, and open cursors are marked approximate.',
    )
    .addOption(
      repeatable(
        new Option('--session <id>', 'select one session; repeat to select more')
          .argParser(collect)
          .default([]),
      ),
    )
    .option('--all', 'select every recorded session')
    .option('--since <date>', 'start the current window at this ISO date')
    .option('--until <date>', 'end the current window at this ISO date')
    .option('--compare <since>..<until>', 'compare against this second window')
    .option('--json', 'write the report as JSON')
    .allowExcessArguments(false)
    .action(async (options) => {
      const [{ sessionReport }, { formatSessionReport }] = await Promise.all([
        import('../session-report/session-report-adapter.ts'),
        import('../session-report/session-report-format.ts'),
      ])
      const report = await sessionReport({
        sessions: options.session,
        all: Boolean(options.all),
        since: options.since,
        until: options.until,
        compare: options.compare,
      })
      log(options.json ? JSON.stringify(report) : formatSessionReport(report))
    })
}

function registerStart(session: Command): void {
  session
    .command('start')
    .description(
      'open explore for a session that holds no open cursor, name the explore it holds, or name its open task cursor and open none',
    )
    .addOption(
      new Option('--harness-pid <pid>', 'publish the harness process session').argParser(
        positivePid,
      ),
    )
    .option('--source <source>', 'name the SessionStart source')
    .allowExcessArguments(false)
    .action(async (options) => {
      const { safeStartSession } = await import('../session/session-start.ts')
      log((await safeStartSession({ harnessPid: options.harnessPid, source: options.source })).line)
    })
}

function registerHeartbeatStart(session: Command): void {
  session
    .command('heartbeat-start <session-id>')
    .description(
      `record that the heartbeat started for one session\n\nUse when ${PLATFORM_SLUG}'s heartbeat script starts, before it observes session work. Refuses with "heartbeat start marker could not be written" when the per-user state marker cannot be written; cleared by making the named state directory writable.\n\nExample: ${PLATFORM_SLUG} session heartbeat-start 01234567-89ab-cdef-0123-456789abcdef`,
    )
    .allowExcessArguments(false)
    .action(async (sessionId) => {
      const { HeartbeatStartMarkerWriteError, writeHeartbeatStartMarker } = await import(
        '../session/heartbeat-start-marker.ts'
      )
      try {
        writeHeartbeatStartMarker(sessionId)
      } catch (error) {
        if (!(error instanceof HeartbeatStartMarkerWriteError)) throw error
        const { refusal, renderRefusal } = await import('../../../shared/refusal.ts')
        throw new Error(
          renderRefusal(
            refusal(
              'session.heartbeat-marker-unwritable',
              `heartbeat start marker could not be written: ${error.path}: ${error.message}`,
              { kind: 'edit', text: `make the state directory writable: ${error.directory}` },
            ),
          ),
          { cause: error },
        )
      }
      log(`heartbeat start recorded for session ${sessionId}`)
    })
}

function registerBrief(session: Command): void {
  session
    .command('brief [session]')
    .description(
      `write one or every live session's resume brief without resuming it\n\nUse the session form for one session, or --all after announcing a user-present restart and waiting for running work to finish. The live harness publication is the open-session authority; today that registry publishes Claude Code sessions only. A brief is addressed to the session's presence project and task, or else to its newest open task cursor and that project's registered checkout. The single-session form refuses an unknown session, no open task cursor, a project with no registered checkout, empty inputs, agent failure, or document-write failure. The --all form refuses while any run is running and names every run; announce with ${PLATFORM_SLUG} board post, wait or use ${PLATFORM_SLUG} run stop <run>, then retry. Both forms name the command or state change that clears each refusal.\n\nExamples:\n  ${PLATFORM_SLUG} session brief 01234567-89ab-cdef-0123-456789abcdef\n  ${PLATFORM_SLUG} session brief --all`,
    )
    .option('--all', 'brief every open session before a user-present restart')
    .allowExcessArguments(false)
    .action(async (sessionId, options) => {
      if (Boolean(sessionId) === Boolean(options.all)) {
        throw new Error(
          `choose exactly one form: ${PLATFORM_SLUG} session brief <session> or ${PLATFORM_SLUG} session brief --all`,
        )
      }
      if (options.all) {
        const { briefAllOpenSessions } = await import('../session/session-brief-all.ts')
        const report = await briefAllOpenSessions()
        log(report.lines.join('\n'))
        if (report.exitCode) process.exitCode = report.exitCode
        return
      }
      const { writeSessionBrief } = await import('../session/session-brief.ts')
      const result = await writeSessionBrief(sessionId)
      log(
        `wrote resume brief ${result.brief.subject}/${result.brief.slug} without session ${sessionId}`,
      )
    })
}

export function register(program: Command): void {
  const session = program.command('session').description('manage the calling architect session')
  registerStatus(session)
  registerReport(session)
  registerStart(session)
  registerHeartbeatStart(session)
  registerBrief(session)
  session
    .command('losses')
    .description('measure losses around Claude transcript compaction boundaries')
    .addOption(
      repeatable(
        new Option('--session <id>', 'select one session; repeat to select more')
          .argParser(collect)
          .default([]),
      ),
    )
    .option('--all', 'select every readable transcript')
    .option('--since <date>', 'include rows at or after this ISO date')
    .option('--json', 'write the report as JSON')
    .option('--judge', 'dispatch blind semantic-loss judges without waiting')
    .allowExcessArguments(false)
    .action(async (options) => {
      const [{ sessionLosses }, { formatSessionLosses }] = await Promise.all([
        import('../session-losses/session-losses-adapter.ts'),
        import('../session-losses/session-losses-format.ts'),
      ])
      const report = await sessionLosses({
        sessions: options.session,
        all: Boolean(options.all),
        since: options.since,
        judge: Boolean(options.judge),
      })
      log(options.json ? JSON.stringify(report) : formatSessionLosses(report))
    })
  session
    .command('hold')
    .description('keep the heartbeat waiting for a board message to change')
    .option('--on <id>', 'hold for this board message')
    .option('--release <id>', 'release the hold on this board message')
    .option('--reason <text>', 'record why the hold was released')
    .allowExcessArguments(false)
    .action(async (options) => {
      const { formatSessionHold, sessionHold } = await import('../session/session-hold.ts')
      log(formatSessionHold(await sessionHold(options)))
    })
  session
    .command('close-out')
    .description(
      `release and verify everything one session owns\n\nRefuses when the session has live runs or queued or running landings but has neither an armed heartbeat nor a heartbeat start from the last 15 minutes. Arm the command supplied at session start, then retry. The refusal is passed only by the user's override entry: ${HEARTBEAT_UNARMED_ENTRY}.`,
    )
    .option('--session <id>', 'select a session other than the calling harness session')
    .option('--dry-run', 'report releases without changing anything')
    .option('--resume', 'keep session context items for a successor resume brief')
    .option('--json', 'write the close-out report as JSON')
    .allowExcessArguments(false)
    .action(async (options) => {
      await repairAskingTurnsBeforeServiceRead()
      const { closeOutSession, formatSessionCloseOut, SESSION_CLOSE_OUT_RESIDUE_EXIT_CODE } =
        await import('../session/session-close-out.ts')
      const report = await closeOutSession({
        session: options.session,
        dryRun: options.dryRun,
        resume: options.resume,
      })
      log(options.json ? JSON.stringify(report) : formatSessionCloseOut(report))
      if (!report.verdict.clean) process.exitCode = SESSION_CLOSE_OUT_RESIDUE_EXIT_CODE
    })
  session
    .command('adopt <session>')
    .description(
      `take over another session's run chains; an owner whose process cannot be established is passed only by the user's override entry: ${renderOverrideEntry({ bin: PLATFORM_SLUG, code: 'session.adopt-owner-unproven', ruling: 'optional', followedBy: 'session adopt <session> --reason <text>' })}`,
    )
    .requiredOption('--reason <text>', 'record why this session is taking ownership')
    .option('--cut-off', 'adopt when every owner process is gone but last_seen is recent')
    .option('--json', 'write the adoption report as JSON')
    .allowExcessArguments(false)
    .action(async (target, options) => {
      const { adoptSessionRuns, formatSessionAdoption } = await import(
        '../session/session-adopt.ts'
      )
      const report = adoptSessionRuns(target, options.reason, {
        consent: options.cutOff ? 'cut-off' : 'standard',
      })
      log(options.json ? JSON.stringify(report) : formatSessionAdoption(report))
    })
}
