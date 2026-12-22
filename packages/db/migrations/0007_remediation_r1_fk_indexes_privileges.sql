CREATE INDEX "consent_events_prior_idx" ON "consent_events" USING btree ("account_id","purpose","prior_event_id");--> statement-breakpoint
CREATE INDEX "eligibility_events_prior_idx" ON "eligibility_events" USING btree ("account_id","prior_event_id");--> statement-breakpoint
CREATE INDEX "eligibility_events_publication_idx" ON "eligibility_events" USING btree ("publication_id");--> statement-breakpoint
CREATE INDEX "operator_actions_actor_idx" ON "operator_actions" USING btree ("actor_id");--> statement-breakpoint
CREATE INDEX "privileged_roles_account_idx" ON "privileged_role_assignments" USING btree ("account_id");
--> statement-breakpoint
REVOKE ALL ON FUNCTION governance_access.guard_assignment_revocation() FROM PUBLIC;--> statement-breakpoint
REVOKE ALL ON FUNCTION governance_access.guard_bootstrap_consumption() FROM PUBLIC;
