import { expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { newRecordId } from '../../../shared/record/schema.ts'
import { LANDED_PULL_REQUEST_EXIT_CODES } from '../pull-request/pr-landed-exit-codes.ts'
import { decideFloorSatisfaction, type Floor } from './workflow-floor.ts'
import { database, gather, identity, matchingCheckout } from './workflow-floor-evidence.fixture.ts'

const onlyOnChange = {
  resolveCheckout: (_cwd: string, head: string | null) => ({
    ...matchingCheckout,
    headIsTipOrAncestor: head === 'on-change',
  }),
}

async function close(argv: string[], exitCode: number, preHead: string | null, head = 'off') {
  const d = database()
  d.query(
    `INSERT INTO probe (record_id,number,command,cwd,head_commit,pre_command_head_commit,exit_code,output_tail,session_id,created_at,kind)
     VALUES (?,1,?,'/fixture/work',?,?,?,'','s','9999-01-01','exec')`,
  ).run(newRecordId(), JSON.stringify(argv), head, preHead, exitCode)
  const floor: Floor = {
    kind: 'command-exit',
    deferrable: false,
    expectedExitCode: exitCode,
    expectedStatus: 'done',
    requirePullRequest: false,
    operatorRuling: false,
  }
  return decideFloorSatisfaction({
    floors: [floor],
    evidence: await gather(d, { artifacts: ['exec:1'] }, onlyOnChange, identity, [floor]),
    enforcement: 'floors',
    finishing: false,
    openObligations: [],
  }).action
}

const refused = '--artifact exec:1 head_commit does not belong to'
const landingCommands = [
  [PLATFORM_SLUG, 'pr', 'merge', '15'],
  [PLATFORM_SLUG, 'workflow', 'land', 'merge', '15', '--cursor', '1'],
  [PLATFORM_SLUG, '--override', 'a.code', '--reason', 'why it does not apply', 'pr', 'merge', '15'],
  [
    PLATFORM_SLUG,
    '--override=a.code',
    '--reason=a=b',
    '--ruling=4',
    '--disposition',
    'false-positive',
    'pr',
    'merge',
    '15',
  ],
]

test('a landing exec is contained by the head it started from, at every landed exit code', async () => {
  for (const argv of landingCommands)
    for (const exitCode of LANDED_PULL_REQUEST_EXIT_CODES)
      expect(await close(argv, exitCode, 'on-change'), `${argv.join(' ')} ${exitCode}`).toBe(
        'allow',
      )
})

test('only a platform landing exec with a head on the change is contained', async () => {
  const merge = landingCommands[0]!
  const cases: [string, string[], string | null][] = [
    ['another platform verb', [PLATFORM_SLUG, 'pr', 'create'], 'on-change'],
    ['another command', ['git', 'rebase', 'origin/main'], 'on-change'],
    ['a look-alike executable', [`/tmp/${PLATFORM_SLUG}`, 'pr', 'merge'], 'on-change'],
    ['an unknown leading flag', [PLATFORM_SLUG, '--verbose', 'pr', 'merge'], 'on-change'],
    ['a verb swallowed as a flag value', [PLATFORM_SLUG, '--reason', 'pr', 'merge'], 'on-change'],
    ['neither head on the change', merge, 'also-off'],
    ['no pre-command head', merge, null],
  ]
  for (const [name, argv, preHead] of cases)
    await expect(close(argv, 0, preHead), name).rejects.toThrow(refused)
})
