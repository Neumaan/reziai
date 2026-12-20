import { fileURLToPath } from 'node:url'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import type { DatabaseDeployment } from '@resume-studio/config/deployment'
import { connectDatabase } from './client.ts'

export async function migrateDatabase(settings: DatabaseDeployment) {
  const database = connectDatabase(settings)
  try {
    const folder = fileURLToPath(new URL('../migrations/', import.meta.url))
    await migrate(database.db, { migrationsFolder: folder })
  } finally {
    await database.close()
  }
}
