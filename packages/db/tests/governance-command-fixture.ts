import { sql } from 'drizzle-orm'
import type { TestContext } from 'node:test'
import { connectDatabase } from '../src/client.ts'

import { createGovernanceAuthorityConnection } from '../src/governance-connection.ts'

type Database = ReturnType<typeof connectDatabase>['db']
type CommandGroup = 'resume_governance_bootstrap' | 'resume_governance_publish' | 'resume_governance_authority'

export async function bindGovernanceLogin(db: Database, login: string, group: CommandGroup,
  deployment: { environment: 'test' | 'development'; deploymentId: string; issuer: string }) {
  await db.execute(sql`
    insert into governance_access.command_logins(login_name, environment, deployment_id, command_role, issuer)
    values (${login}, ${deployment.environment}, ${deployment.deploymentId}, ${group}, ${deployment.issuer})
  `)
}

export async function bindGovernanceLogins(db: Database, logins: { bootstrap: string; governance: string; authority: string },
  deployment: { environment: 'test' | 'development'; deploymentId: string; issuer: string }) {
  await bindGovernanceLogin(db, logins.bootstrap, 'resume_governance_bootstrap', deployment)
  await bindGovernanceLogin(db, logins.governance, 'resume_governance_publish', deployment)
  await bindGovernanceLogin(db, logins.authority, 'resume_governance_authority', deployment)
}

export const verifiedGovernanceActor = (identityPolicyVersion: string, timeoutMs = 5_000) => ({
  identityPolicyVersion, sessionExpiresAt: Date.now() + timeoutMs,
})

export async function provisionGovernanceCommands(t: TestContext, db: Database, connectionUrl: string,
  bootstrap: string, deployment: Parameters<typeof bindGovernanceLogins>[2], existingPublisher?: string) {
  const authority = `${bootstrap}_auth`.slice(-62)
  const governance = existingPublisher ?? `${bootstrap}_pub`.slice(-62)
  if (!existingPublisher) {
    await db.execute(sql`create role ${sql.identifier(governance)} login password 'fixture-runtime' in role resume_governance_runtime`)
  }
  await db.execute(sql`grant resume_governance_publish to ${sql.identifier(governance)}`)
  await db.execute(sql`create role ${sql.identifier(authority)} login password 'fixture-runtime' in role resume_governance_authority`)
  await bindGovernanceLogins(db, { bootstrap, governance, authority }, deployment)
  const url = new URL(connectionUrl)
  url.password = 'fixture-runtime'
  url.username = authority
  const authorityUrl = url.href
  const authorityClient = createGovernanceAuthorityConnection({ connectionUrl: authorityUrl, timeoutMs: 5000 })
  url.username = governance
  const publisher = connectDatabase({ connectionUrl: url.href, timeoutMs: 5000 })
  // Create a separate cleanup connection since fixtures may have closed their setup pool.
  t.after(async () => {
    await Promise.all([authorityClient.close(), publisher.close()])
    const cleanup = connectDatabase({ connectionUrl, timeoutMs: 5000 })
    try {
      await cleanup.db.execute(sql`delete from governance_access.command_logins
        where login_name in (${bootstrap}, ${governance}, ${authority})`)
      await cleanup.db.execute(sql`drop role if exists ${sql.identifier(authority)}`)
      if (!existingPublisher) await cleanup.db.execute(sql`drop role if exists ${sql.identifier(governance)}`)
    } finally {
      await cleanup.close()
    }
  })
  return {
    publisherUrl: url.href, authorityUrl, publisher, publisherLogin: governance, authority: authorityClient, authorityLogin: authority,
    bindings: {
      GOVERNANCE_AUTHORITY_DATABASE_URL: authorityUrl,
      GOVERNANCE_AUTHORITY_CONNECTION_BUDGET: JSON.stringify({
        peakProcesses: 1, otherConnections: 5, reservedConnections: 3, connectionLimit: 100,
      }),
    },
  }
}
