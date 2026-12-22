import { sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { Pool } from 'pg'
import type { DatabaseDeployment } from '@resume-studio/config/deployment'
import * as schema from './schema.ts'

export function connectDatabase(settings: DatabaseDeployment) {
  const pool = new Pool({
    connectionString: settings.connectionUrl,
    connectionTimeoutMillis: settings.timeoutMs,
    query_timeout: settings.timeoutMs,
    max: settings.poolMax ?? 4,
  })
  pool.on('error', () => console.error('Idle database connection failed'))

  const db = drizzle(pool, { schema })
  return {
    db,
    async checkReadiness() {
      await db.execute(sql`select 1 from ${schema.accounts}, ${schema.authIdentities} limit 0`)
    },
    close: () => pool.end(),
  }
}
