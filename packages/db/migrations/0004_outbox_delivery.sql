ALTER TABLE "outbox_events" ADD COLUMN "failure_code" text;--> statement-breakpoint
CREATE INDEX "outbox_leases" ON "outbox_events" USING btree ("state","lease_until");--> statement-breakpoint
ALTER TABLE "outbox_events" ADD CONSTRAINT "outbox_delivery_state" CHECK ("outbox_events"."state" in ('pending', 'leased', 'delivered', 'dead'));--> statement-breakpoint
ALTER TABLE "outbox_events" ADD CONSTRAINT "outbox_attempt_bounds" CHECK ("outbox_events"."attempts" >= 0 and "outbox_events"."attempts" <= 100);--> statement-breakpoint
ALTER TABLE "outbox_events" ADD CONSTRAINT "outbox_failure_code" CHECK ("outbox_events"."failure_code" is null or "outbox_events"."failure_code" in ('delivery_failed', 'publication_unavailable'));--> statement-breakpoint
ALTER TABLE "outbox_events" ADD CONSTRAINT "outbox_state_shape" CHECK ((
    ("outbox_events"."state" = 'leased' and "outbox_events"."lease_until" is not null and "outbox_events"."delivered_at" is null and "outbox_events"."failure_code" is null) or
    ("outbox_events"."state" = 'delivered' and "outbox_events"."lease_until" is null and "outbox_events"."delivered_at" is not null and "outbox_events"."failure_code" is null) or
    ("outbox_events"."state" = 'pending' and "outbox_events"."lease_until" is null and "outbox_events"."delivered_at" is null) or
    ("outbox_events"."state" = 'dead' and "outbox_events"."lease_until" is null and "outbox_events"."delivered_at" is null and "outbox_events"."failure_code" is not null)
  ));--> statement-breakpoint
GRANT UPDATE (state, available_at, lease_until, attempts, failure_code, delivered_at)
  ON outbox_events TO resume_governance_runtime;
