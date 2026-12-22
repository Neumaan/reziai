import { deploymentEnvironments } from '@resume-studio/config/deployment'
import { sql } from 'drizzle-orm'
import { check, foreignKey, index, integer, jsonb, pgEnum, pgTable, primaryKey, text, timestamp, unique, uniqueIndex, uuid } from 'drizzle-orm/pg-core'

export const accountState = pgEnum('account_state', ['active', 'blocked', 'deletion_pending', 'erased'])

export const accounts = pgTable('accounts', {
  id: uuid('id').primaryKey().defaultRandom(),
  state: accountState('state').notNull().default('active'),
  market: text('market'),
  adultAttestedAt: timestamp('adult_attested_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
}, (table) => [
  index('accounts_pending_deletion_idx').on(table.updatedAt).where(sql`${table.state} = 'deletion_pending'`),
  check('accounts_deletion_state_check', sql`
    (${table.deletedAt} is null or ${table.state} in ('deletion_pending', 'erased')) and
    (${table.state} <> 'erased' or ${table.deletedAt} is not null)
  `),
])

export const authIdentities = pgTable('auth_identities', {
  id: uuid('id').primaryKey().defaultRandom(),
  accountId: uuid('account_id').notNull().references(() => accounts.id),
  provider: text('provider').notNull(),
  issuer: text('issuer').notNull(),
  subject: text('subject').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
}, (table) => [
  unique('auth_identities_provider_issuer_subject_key').on(table.provider, table.issuer, table.subject),
  index('auth_identities_account_idx').on(table.accountId),
])

export const governanceEnvironment = pgEnum('governance_environment', deploymentEnvironments)

export const privilegedRoleAssignments = pgTable('privileged_role_assignments', {
  id: uuid('id').primaryKey().defaultRandom(),
  environment: governanceEnvironment('environment').notNull(),
  accountId: uuid('account_id').notNull().references(() => accounts.id),
  roleId: text('role_id').notNull(),
  roleKind: text('role_kind', { enum: ['founder', 'operator'] }).notNull(),
  grantedBy: uuid('granted_by').notNull().references(() => accounts.id),
  grantedAt: timestamp('granted_at', { withTimezone: true }).notNull().defaultNow(),
  revokedBy: uuid('revoked_by').references(() => accounts.id),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
}, (table) => [
  uniqueIndex('privileged_roles_one_active').on(table.environment, table.accountId, table.roleId)
    .where(sql`${table.revokedAt} is null`),
  index('privileged_roles_environment_history').on(table.environment, table.roleId),
  index('privileged_roles_account_idx').on(table.accountId),
  check('privileged_roles_known_kind', sql`${table.roleKind} in ('founder', 'operator')`),
  check('privileged_roles_revocation_pair', sql`(${table.revokedAt} is null) = (${table.revokedBy} is null)`),
])

export const releaseOwnerDesignations = pgTable('release_owner_designations', {
  environment: governanceEnvironment('environment').primaryKey(),
  accountId: uuid('account_id').notNull().references(() => accounts.id),
  version: integer('version').notNull(),
  assignedAt: timestamp('assigned_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [check('release_owner_positive_version', sql`${table.version} > 0`)])

export const operatorActions = pgTable('operator_actions', {
  id: uuid('id').primaryKey().defaultRandom(),
  environment: governanceEnvironment('environment').notNull(),
  actorId: uuid('actor_id').notNull().references(() => accounts.id),
  actionKind: text('action_kind').notNull(),
  targetId: uuid('target_id').notNull(),
  requestId: uuid('request_id').notNull(),
  requestDigest: text('request_digest').notNull(),
  reason: text('reason').notNull(),
  changeSummary: jsonb('change_summary').notNull(),
  resultCode: text('result_code').notNull(),
  occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  unique('operator_action_id_per_environment').on(table.environment, table.id),
  unique('operator_actions_request').on(table.environment, table.actorId, table.actionKind, table.requestId),
  uniqueIndex('operator_actions_single_bootstrap').on(table.environment).where(sql`${table.actionKind} = 'bootstrap'`),
  index('operator_actions_history').on(table.environment, table.occurredAt, table.id),
  index('operator_actions_actor_idx').on(table.actorId),
])

const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
const publicationEnvironment = () => governanceEnvironment('environment').notNull()

export const settingsVersions = pgTable('settings_versions', {
  id: uuid('id').primaryKey().defaultRandom(),
  environment: publicationEnvironment(),
  version: integer('version').notNull(),
  schemaVersion: integer('schema_version').notNull(),
  settings: jsonb('settings').notNull(),
  createdBy: uuid('created_by').notNull().references(() => accounts.id),
  createdAt: createdAt(),
  supersedesId: uuid('supersedes_id'),
}, (table) => [
  unique('settings_version_per_environment').on(table.environment, table.version),
  unique('settings_id_per_environment').on(table.environment, table.id),
  foreignKey({ name: 'settings_supersedes', columns: [table.environment, table.supersedesId], foreignColumns: [table.environment, table.id] }),
  check('settings_positive_versions', sql`${table.version} > 0 and ${table.schemaVersion} > 0`),
])

// RS-005 adds the typed offer rows. The initial catalog has no offers.
export const catalogVersions = pgTable('catalog_versions', {
  id: uuid('id').primaryKey().defaultRandom(),
  environment: publicationEnvironment(),
  version: integer('version').notNull(),
  createdBy: uuid('created_by').notNull().references(() => accounts.id),
  createdAt: createdAt(),
}, (table) => [
  unique('catalog_version_per_environment').on(table.environment, table.version),
  unique('catalog_id_per_environment').on(table.environment, table.id),
  check('catalog_positive_version', sql`${table.version} > 0`),
])

export const configPublications = pgTable('config_publications', {
  id: uuid('id').primaryKey().defaultRandom(),
  environment: publicationEnvironment(),
  version: integer('version').notNull(),
  settingsId: uuid('settings_id').notNull(),
  catalogId: uuid('catalog_id').notNull(),
  priorId: uuid('prior_id'),
  auditId: uuid('audit_id').notNull().unique(),
  createdAt: createdAt(),
}, (table) => [
  unique('publication_version_per_environment').on(table.environment, table.version),
  unique('publication_id_per_environment').on(table.environment, table.id),
  foreignKey({ name: 'publication_settings', columns: [table.environment, table.settingsId],
    foreignColumns: [settingsVersions.environment, settingsVersions.id] }),
  foreignKey({ name: 'publication_catalog', columns: [table.environment, table.catalogId],
    foreignColumns: [catalogVersions.environment, catalogVersions.id] }),
  foreignKey({ name: 'publication_prior', columns: [table.environment, table.priorId], foreignColumns: [table.environment, table.id] }),
  foreignKey({ name: 'publication_audit', columns: [table.environment, table.auditId],
    foreignColumns: [operatorActions.environment, operatorActions.id] }),
  check('publication_prior_required', sql`${table.version} > 0 and (${table.version} = 1) = (${table.priorId} is null)`),
])

export const activeConfigPublications = pgTable('active_config_publications', {
  environment: governanceEnvironment('environment').primaryKey(),
  publicationId: uuid('publication_id').notNull(),
}, (table) => [
  foreignKey({ name: 'active_publication', columns: [table.environment, table.publicationId],
    foreignColumns: [configPublications.environment, configPublications.id] }),
])

export const outboxEvents = pgTable('outbox_events', {
  id: uuid('id').primaryKey().defaultRandom(),
  environment: publicationEnvironment(),
  eventKind: text('event_kind').notNull(),
  aggregateId: uuid('aggregate_id').notNull(),
  dedupeKey: text('dedupe_key').notNull().unique(),
  state: text('state').notNull().default('pending'),
  availableAt: timestamp('available_at', { withTimezone: true }).notNull().defaultNow(),
  leaseUntil: timestamp('lease_until', { withTimezone: true }),
  attempts: integer('attempts').notNull().default(0),
  failureCode: text('failure_code'),
  createdAt: createdAt(),
  deliveredAt: timestamp('delivered_at', { withTimezone: true }),
}, (table) => [
  index('outbox_available').on(table.state, table.availableAt),
  index('outbox_leases').on(table.state, table.leaseUntil),
  unique('outbox_publication_event').on(table.environment, table.eventKind, table.aggregateId),
  foreignKey({ name: 'outbox_publication', columns: [table.environment, table.aggregateId],
    foreignColumns: [configPublications.environment, configPublications.id] }),
  check('outbox_publication_kind', sql`${table.eventKind} = 'configuration.published'`),
  check('outbox_delivery_state', sql`${table.state} in ('pending', 'leased', 'delivered', 'dead')`),
  check('outbox_attempt_bounds', sql`${table.attempts} >= 0 and ${table.attempts} <= 100`),
  check('outbox_failure_code', sql`${table.failureCode} is null or ${table.failureCode} in ('delivery_failed', 'publication_unavailable')`),
  check('outbox_state_shape', sql`(
    (${table.state} = 'leased' and ${table.leaseUntil} is not null and ${table.deliveredAt} is null and ${table.failureCode} is null) or
    (${table.state} = 'delivered' and ${table.leaseUntil} is null and ${table.deliveredAt} is not null and ${table.failureCode} is null) or
    (${table.state} = 'pending' and ${table.leaseUntil} is null and ${table.deliveredAt} is null) or
    (${table.state} = 'dead' and ${table.leaseUntil} is null and ${table.deliveredAt} is null and ${table.failureCode} is not null)
  )`),
])

export const bootstrapApprovals = pgTable('config_bootstrap_approvals', {
  environment: publicationEnvironment(),
  deploymentId: text('deployment_id').notNull(),
  requestId: uuid('request_id').notNull(),
  reference: text('reference').notNull(),
  approverId: uuid('approver_id').notNull().references(() => accounts.id),
  executor: text('executor').notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
  plan: jsonb('plan').notNull(),
  consumedAuditId: uuid('consumed_audit_id').unique(),
}, (table) => [
  primaryKey({ columns: [table.environment, table.deploymentId, table.requestId] }),
  unique('bootstrap_approval_reference').on(table.environment, table.deploymentId, table.reference),
  foreignKey({ name: 'bootstrap_approval_consumption', columns: [table.environment, table.consumedAuditId],
    foreignColumns: [operatorActions.environment, operatorActions.id] }),
  check('bootstrap_approval_local_only', sql`${table.environment} in ('test', 'development')`),
])

export const identityQualifications = pgTable('identity_qualifications', {
  environment: publicationEnvironment(),
  deploymentId: text('deployment_id').notNull(),
  id: text('id').notNull(),
  evidence: jsonb('evidence').notNull(),
}, (table) => [
  primaryKey({ columns: [table.environment, table.deploymentId, table.id] }),
  check('identity_qualification_local_only', sql`${table.environment} in ('test', 'development')`),
])

export const founderEligibility = pgTable('governance_founder_eligibility', {
  environment: publicationEnvironment(),
  deploymentId: text('deployment_id').notNull(),
  accountId: uuid('account_id').notNull().references(() => accounts.id),
  reference: text('reference').notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
}, (table) => [
  primaryKey({ columns: [table.environment, table.deploymentId, table.accountId] }),
  check('founder_eligibility_local_only', sql`${table.environment} in ('test', 'development')`),
])

export const consentEvents = pgTable('consent_events', {
  id: uuid('id').primaryKey().defaultRandom(),
  accountId: uuid('account_id').notNull(),
  purpose: text('purpose').notNull(),
  decision: text('decision').notNull(),
  policyVersion: text('policy_version'),
  requestId: uuid('request_id').notNull(),
  requestDigest: text('request_digest').notNull(),
  accountRevision: integer('account_revision').notNull(),
  priorEventId: uuid('prior_event_id'),
  occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  foreignKey({ name: 'consent_events_account_fk', columns: [table.accountId], foreignColumns: [accounts.id] }),
  check('consent_events_purpose_check', sql`${table.purpose} = 'optional-analytics'`),
  check('consent_events_decision_check', sql`${table.decision} in ('granted', 'withdrawn')`),
  check('consent_events_policy_version_shape', sql`(${table.decision} = 'granted' AND ${table.policyVersion} IS NOT NULL AND ${table.policyVersion} ~ '^[a-z0-9][a-z0-9.-]{0,63}$') OR (${table.decision} = 'withdrawn' AND ${table.policyVersion} IS NULL)`),
  check('consent_events_request_digest_shape', sql`${table.requestDigest} ~ '^[0-9a-f]{64}$'`),
  check('consent_events_account_revision_positive', sql`${table.accountRevision} > 0`),
  check('consent_events_prior_shape', sql`(${table.accountRevision} = 1) = (${table.priorEventId} IS NULL)`),
  unique('consent_events_request_unique').on(table.accountId, table.purpose, table.requestId),
  unique('consent_events_revision_unique').on(table.accountId, table.purpose, table.accountRevision),
  unique('consent_events_chain_unique').on(table.accountId, table.purpose, table.id),
  index('consent_events_prior_idx').on(table.accountId, table.purpose, table.priorEventId),
  foreignKey({
    name: 'consent_events_prior_fk',
    columns: [table.accountId, table.purpose, table.priorEventId],
    foreignColumns: [table.accountId, table.purpose, table.id],
  }),
])

export const eligibilityEvents = pgTable('eligibility_events', {
  id: uuid('id').primaryKey().defaultRandom(),
  accountId: uuid('account_id').notNull(),
  decision: text('decision').notNull(),
  market: text('market'),
  evidenceClass: text('evidence_class'),
  policyVersion: text('policy_version'),
  publicationId: uuid('publication_id'),
  qualificationId: text('qualification_id'),
  statementVersion: text('statement_version'),
  origin: text('origin').notNull(),
  requestId: uuid('request_id'),
  requestDigest: text('request_digest'),
  accountRevision: integer('account_revision').notNull(),
  priorEventId: uuid('prior_event_id'),
  occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  foreignKey({ name: 'eligibility_events_account_fk', columns: [table.accountId], foreignColumns: [accounts.id] }),
  foreignKey({ name: 'eligibility_events_publication_fk', columns: [table.publicationId], foreignColumns: [configPublications.id] }),
  check('eligibility_events_decision_check', sql`${table.decision} in ('attested', 'revoked')`),
  check('eligibility_events_origin_check', sql`${table.origin} in ('candidate', 'account-state')`),
  check('eligibility_events_shape_check', sql`(
    ${table.decision} = 'attested'
    AND ${table.origin} = 'candidate'
    AND ${table.market} IS NOT NULL AND char_length(${table.market}) BETWEEN 2 AND 32
    AND ${table.market} ~ '^[A-Z0-9]{2,16}(?:-[A-Z0-9]{1,16})*$'
    AND ${table.evidenceClass} = 'self-attestation'
    AND ${table.policyVersion} IS NOT NULL AND ${table.policyVersion} ~ '^[a-z0-9][a-z0-9.-]{0,63}$'
    AND ${table.publicationId} IS NOT NULL
    AND ${table.qualificationId} IS NOT NULL AND ${table.qualificationId} ~ '^[a-z0-9][a-z0-9.-]{0,63}$'
    AND ${table.statementVersion} IS NOT NULL AND ${table.statementVersion} ~ '^[a-z0-9][a-z0-9.-]{0,63}$'
    AND ${table.requestId} IS NOT NULL
    AND ${table.requestDigest} IS NOT NULL AND ${table.requestDigest} ~ '^[0-9a-f]{64}$'
  ) OR (
    ${table.decision} = 'revoked'
    AND ${table.origin} = 'candidate'
    AND ${table.market} IS NULL
    AND ${table.evidenceClass} IS NULL
    AND ${table.policyVersion} IS NULL
    AND ${table.publicationId} IS NULL
    AND ${table.qualificationId} IS NULL
    AND ${table.statementVersion} IS NULL
    AND ${table.requestId} IS NOT NULL
    AND ${table.requestDigest} IS NOT NULL AND ${table.requestDigest} ~ '^[0-9a-f]{64}$'
  ) OR (
    ${table.decision} = 'revoked'
    AND ${table.origin} = 'account-state'
    AND ${table.market} IS NULL
    AND ${table.evidenceClass} IS NULL
    AND ${table.policyVersion} IS NULL
    AND ${table.publicationId} IS NULL
    AND ${table.qualificationId} IS NULL
    AND ${table.statementVersion} IS NULL
    AND ${table.requestId} IS NULL
    AND ${table.requestDigest} IS NULL
  )`),
  check('eligibility_events_account_revision_positive', sql`${table.accountRevision} > 0`),
  check('eligibility_events_prior_shape', sql`(${table.accountRevision} = 1) = (${table.priorEventId} IS NULL)`),
  unique('eligibility_events_revision_unique').on(table.accountId, table.accountRevision),
  unique('eligibility_events_chain_unique').on(table.accountId, table.id),
  foreignKey({
    name: 'eligibility_events_prior_fk',
    columns: [table.accountId, table.priorEventId],
    foreignColumns: [table.accountId, table.id],
  }),
  uniqueIndex('eligibility_events_request_unique').on(table.accountId, table.requestId).where(sql`${table.requestId} is not null`),
  index('eligibility_events_prior_idx').on(table.accountId, table.priorEventId),
  index('eligibility_events_publication_idx').on(table.publicationId),
])
