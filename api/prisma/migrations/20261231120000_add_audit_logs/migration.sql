-- CreateEnum
CREATE TYPE "audit_outcome" AS ENUM ('SUCCESS', 'FAILURE');

-- CreateTable
CREATE TABLE "audit_logs" (
    "id" UUID NOT NULL,
    "user_id" UUID,
    "action" TEXT NOT NULL,
    "outcome" "audit_outcome" NOT NULL,
    "resource_type" TEXT,
    "resource_id" TEXT,
    "ip_hash" TEXT,
    "user_agent" TEXT,
    "metadata" JSONB,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "audit_logs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "audit_logs_user_id_created_at_idx" ON "audit_logs"("user_id", "created_at");

-- CreateIndex
CREATE INDEX "audit_logs_action_created_at_idx" ON "audit_logs"("action", "created_at");

-- CreateIndex
CREATE INDEX "audit_logs_created_at_idx" ON "audit_logs"("created_at");

-- AddForeignKey
ALTER TABLE "audit_logs" ADD CONSTRAINT "audit_logs_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Append-only enforcement trigger:
-- Blocks all direct UPDATE and DELETE operations on audit_logs.
-- Allows only PostgreSQL's internal ON DELETE SET NULL FK cascade (pg_trigger_depth() > 1)
-- when user_id transitions from non-null to NULL and every other column is unchanged.
CREATE OR REPLACE FUNCTION prevent_audit_log_mutation()
RETURNS trigger AS $$
BEGIN
    IF TG_OP = 'UPDATE'
       AND pg_trigger_depth() > 1
       AND OLD.id = NEW.id
       AND OLD.user_id IS NOT NULL
       AND NEW.user_id IS NULL
       AND OLD.action = NEW.action
       AND OLD.outcome = NEW.outcome
       AND OLD.resource_type IS NOT DISTINCT FROM NEW.resource_type
       AND OLD.resource_id IS NOT DISTINCT FROM NEW.resource_id
       AND OLD.ip_hash IS NOT DISTINCT FROM NEW.ip_hash
       AND OLD.user_agent IS NOT DISTINCT FROM NEW.user_agent
       AND OLD.metadata IS NOT DISTINCT FROM NEW.metadata
       AND OLD.created_at = NEW.created_at
    THEN
        RETURN NEW;
    END IF;

    RAISE EXCEPTION 'audit_logs is append-only: % is not permitted', TG_OP
        USING ERRCODE = '55000';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_audit_logs_append_only
BEFORE UPDATE OR DELETE ON "audit_logs"
FOR EACH ROW
EXECUTE FUNCTION prevent_audit_log_mutation();
