DROP INDEX IF EXISTS "heartbeat_runs_company_issue_coalesce_idx";--> statement-breakpoint
DROP INDEX IF EXISTS "heartbeat_runs_company_recovery_action_idx";--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "heartbeat_runs_company_issue_coalesce_idx" ON "heartbeat_runs" USING btree ("company_id",(coalesce("native_issue_id"::text, "context_snapshot"->>'issueId')),"created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "heartbeat_runs_company_recovery_action_idx" ON "heartbeat_runs" USING btree ("company_id",("context_snapshot"->>'recoveryActionId'),"created_at" DESC NULLS LAST);
