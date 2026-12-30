import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { connectDatabase } from '../src/client.ts'
import type { settings } from './settings.ts'

// Legacy witness writers are valid only against the historical 12.1 contract.
export function migrateThrough0013(ownerSettings: typeof settings) {
  return migrateThrough(ownerSettings, 13)
}

export function migrateThrough0016(ownerSettings: typeof settings) {
  return migrateThrough(ownerSettings, 16)
}

async function migrateThrough(ownerSettings: typeof settings, index: number) {
  const folder = await mkdtemp(join(tmpdir(), `commerce-${index}-`))
  const source = fileURLToPath(new URL('../migrations/', import.meta.url))
  try {
    const journal = JSON.parse(await readFile(join(source, 'meta', '_journal.json'), 'utf8'))
    journal.entries = journal.entries.filter(({ idx }: { idx: number }) => idx <= index)
    await mkdir(join(folder, 'meta'))
    await writeFile(join(folder, 'meta', '_journal.json'), JSON.stringify(journal))
    await Promise.all(journal.entries.map(({ tag }: { tag: string }) =>
      cp(join(source, `${tag}.sql`), join(folder, `${tag}.sql`))))
    const owner = connectDatabase(ownerSettings)
    try {
      await migrate(owner.db, { migrationsFolder: folder })
    } finally {
      await owner.close()
    }
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
}
