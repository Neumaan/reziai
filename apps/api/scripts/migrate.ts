import { readDatabaseDeployment } from '@resume-studio/config/deployment'
import { migrateDatabase } from '@resume-studio/db/migrate'

try {
  await migrateDatabase(readDatabaseDeployment(process.env))
  console.info('Database migrations applied.')
} catch {
  console.error('Database migration failed. Check the deployment bindings and database migration state.')
  process.exitCode = 1
}
