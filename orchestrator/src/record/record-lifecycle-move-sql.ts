// concern: SQL statements shared by the lifecycle move adapters
export type MoveValue = string | number | boolean | null
export type MoveRow = Record<string, unknown>
export type MoveQuery = { sql: string; values: MoveValue[] }
export type MoveStatements<T> = Generator<MoveQuery, T, MoveRow[]>

export function* rows(sql: string, ...values: MoveValue[]): MoveStatements<MoveRow[]> {
  return yield { sql, values }
}

export function* one(sql: string, ...values: MoveValue[]): MoveStatements<MoveRow | undefined> {
  return (yield* rows(sql, ...values))[0]
}

export function moveSql(query: MoveQuery, sqlite: boolean) {
  let parameter = 0
  return query.sql.replace(/\?(::jsonb)?/g, (_, json) =>
    sqlite ? '?' : `$${++parameter}${json ? '::text::jsonb' : ''}`,
  )
}
