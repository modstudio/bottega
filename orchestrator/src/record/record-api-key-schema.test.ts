import { expect, test } from 'bun:test'
import { apiKey } from '@better-auth/api-key'
import { getTableColumns } from 'drizzle-orm'
import { getTableConfig } from 'drizzle-orm/pg-core'
import { apikey } from '../../../shared/record/schema-auth.ts'

test('the apikey table matches the API-key 1.7.12 fields and indexes', () => {
  const plugin = apiKey({
    rateLimit: { enabled: false },
    keyExpiration: { defaultExpiresIn: null },
    enableMetadata: true,
    enableSessionForAPIKeys: false,
  })
  const fields = Object.keys(plugin.schema.apikey.fields)
  expect(Object.keys(getTableColumns(apikey)).sort()).toEqual(['id', ...fields].sort())
  expect(
    getTableConfig(apikey)
      .indexes.map((value) => value.config.name)
      .sort(),
  ).toEqual(['apikey_config_id_idx', 'apikey_key_idx', 'apikey_reference_id_idx'])
})
