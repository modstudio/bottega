// concern: release rung process
/** Source-mode executable for the hidden compiled rung-runner entry. */

import { runReleaseRung } from './release-rung-runner.ts'

process.exitCode = await runReleaseRung(process.argv.slice(2))
