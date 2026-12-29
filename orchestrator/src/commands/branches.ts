// concern: cli
/** Registers the run-minted branch report. Must not own report behavior. */

import type { Command } from 'commander'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { log } from './support.ts'

async function recordLanding(branch: string, pr: number) {
  const { recordBranchLanding } = await import('../branch/branch-landing-service.ts')
  return recordBranchLanding(branch, pr)
}

export function register(program: Command): void {
  const branches = program
    .command('branches')
    .description('report run-minted branches and their landing state')
    .option('--project <name>', 'limit the report to this project')
    .option('--key <KEY>', 'limit the report to this task key')
    .option('--all-local', 'include local branches not minted by runs')
    .option('--json', 'write the branch report as JSON')
    .passThroughOptions()
    .allowExcessArguments(false)
    .action(async (options) => {
      const { branchesReport, renderBranchesReport } = await import('../branch/branches.ts')
      const report = branchesReport({
        project: options.project,
        key: options.key,
        allLocal: options.allLocal,
        repairLandings: true,
      })
      log(options.json ? JSON.stringify(report) : renderBranchesReport(report))
      if (report.projects.some((project) => project.error)) process.exitCode = 1
    })

  branches
    .command('dispose <project-branch>')
    .description('archive and dispose a run-minted branch after a recorded ruling')
    .requiredOption('--reason <reason>', 'abandoned, superseded, or throwaway')
    .requiredOption('--note <why>', 'explain the disposal ruling')
    .option('--operator', 'authorize disposal of unique work for an open task')
    .option('--json', 'write the disposal record as JSON')
    .allowExcessArguments(false)
    .action(async (target, options) => {
      const { disposeBranch } = await import('../branch/branch-disposal.ts')
      const result = await disposeBranch({
        target,
        reason: options.reason,
        note: options.note,
        operator: options.operator,
      })
      log(
        options.json
          ? JSON.stringify(result)
          : `${result.project}:${result.branch}: archived at ${result.archiveRef} until ${result.archiveExpiresAt} and disposed`,
      )
      const { closeFinishedChanges } = await import('../workflow/workflow-change-close.ts')
      await closeFinishedChanges({
        project: result.project,
        branch: result.branch,
        automatic: true,
        print: (line) => console.error(line),
      })
    })

  branches
    .command('landed')
    .description('record the pull request that landed a branch')
    .argument('<branch>')
    .requiredOption('--pr <number>', 'name the merged pull request')
    .option('--json', 'write the landing record as JSON')
    .allowExcessArguments(false)
    .action(async (branch, options) => {
      const report = await recordLanding(branch, Number(options.pr))
      log(
        options.json
          ? JSON.stringify(report)
          : `${report.branch}: recorded PR #${report.number} (merge ${report.mergeCommit ?? 'none'}, ${report.mergedAt})${report.localTipDiffersFromPrHead ? '; local tip differs from PR headRefOid' : ''}`,
      )
    })

  branches
    .command('prune')
    .description('delete branches proven safe to reclaim')
    .requiredOption('--project <name>', 'prune branches in this project')
    .option('--key <KEY>', 'prune run-minted branches for this task')
    .option('--all-local', 'prune local branches not minted by runs')
    .option('--dry-run', 'report branches without deleting them')
    .option('--json', 'write the prune report as JSON')
    .allowExcessArguments(false)
    .action(async (options) => {
      if (Boolean(options.key) === Boolean(options.allLocal)) {
        throw new Error(
          `${PLATFORM_SLUG} tree branch prune requires exactly one of --key <KEY> or --all-local`,
        )
      }
      const { pruneOtherBranches, pruneBranches, renderBranchPruneReport } = await import(
        '../branch/branches.ts'
      )
      const report = options.allLocal
        ? pruneOtherBranches({ project: options.project, dryRun: options.dryRun })
        : pruneBranches({ project: options.project, key: options.key, dryRun: options.dryRun })
      log(options.json ? JSON.stringify(report) : renderBranchPruneReport(report))
      if (report.errors.length) process.exitCode = 1
    })
}
