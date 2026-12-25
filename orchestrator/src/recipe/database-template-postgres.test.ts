import { afterAll, describe, expect, test } from 'bun:test'
import { SQL } from 'bun'
import type { DatabaseCommand } from './database-provision-plan.ts'
import { databaseCommandPlan } from './database-provision-plan.ts'
import { databaseTemplatePlan } from './database-template-plan.ts'

const adminUrl = process.env.BOTTEGA_TEST_POSTGRES_URL
const postgres = adminUrl ? describe : describe.skip
const suffix = crypto.randomUUID().replaceAll('-', '').slice(0, 12)
const clone = `t_${suffix}_app`
const templatePlan = databaseTemplatePlan({
  engine: 'postgres',
  project: 'harness',
  databaseKey: 'app',
  hash: suffix.padEnd(64, '0'),
  dumpPath: '/unused',
})
const template = templatePlan.name
const dropTemplatePlan = databaseTemplatePlan({
  engine: 'postgres',
  project: 'drop-harness',
  databaseKey: 'app',
  hash: suffix.padEnd(64, '1'),
  dumpPath: '/unused',
})
const clonePlan = databaseCommandPlan({
  engine: 'postgres',
  name: clone,
  from: template,
  reuse: false,
  projectRoot: '/unused',
  treeRoot: '/unused',
})

function statement(command: DatabaseCommand): string {
  return command.argv.at(-1)!
}

function statements(command: DatabaseCommand): string[] {
  return command.argv.flatMap((argument, index) =>
    command.argv[index - 1] === '--command' ? [argument] : [],
  )
}

async function execute(admin: SQL, command: DatabaseCommand): Promise<void> {
  for (const sql of statements(command)) await admin.unsafe(sql)
}

postgres('Postgres schema templates', () => {
  const admin = new SQL(adminUrl!)

  afterAll(async () => {
    await admin.unsafe(statement(clonePlan.drop))
    await execute(admin, templatePlan.drop)
    await execute(admin, dropTemplatePlan.drop)
    await admin.close()
  })

  test('is sealed in pg_database and clones its migrated schema', async () => {
    await admin.unsafe(statement(templatePlan.create))
    const templateUrl = new URL(adminUrl!)
    templateUrl.pathname = `/${template}`
    const templateSql = new SQL(templateUrl.toString())
    await templateSql`CREATE TABLE migration_counter (invocations integer NOT NULL)`
    await templateSql`INSERT INTO migration_counter VALUES (1)`
    await templateSql.close()
    await admin.unsafe(statement(templatePlan.seal!))
    const rows = await admin`
      SELECT datistemplate,datallowconn FROM pg_database WHERE datname=${template}
    `
    expect([...rows]).toEqual([{ datistemplate: true, datallowconn: false }])
    await admin.unsafe(statement(clonePlan.create[0]!))
    const cloneUrl = new URL(adminUrl!)
    cloneUrl.pathname = `/${clone}`
    const cloneSql = new SQL(cloneUrl.toString())
    const migrated = await cloneSql`SELECT invocations FROM migration_counter`
    expect([...migrated]).toEqual([{ invocations: 1 }])
    await cloneSql.close()
  })

  test('drops a sealed template and succeeds again when it is absent', async () => {
    await admin.unsafe(statement(dropTemplatePlan.create))
    await admin.unsafe(statement(dropTemplatePlan.seal!))

    await execute(admin, dropTemplatePlan.drop)
    const rows = await admin`
      SELECT datname FROM pg_database WHERE datname=${dropTemplatePlan.name}
    `
    expect([...rows]).toEqual([])
    await execute(admin, dropTemplatePlan.drop)
  })
})
