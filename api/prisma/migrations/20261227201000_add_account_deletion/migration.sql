ALTER TABLE "users"
ADD COLUMN "deleted_at" TIMESTAMP(3),
ADD COLUMN "scheduled_purge_at" TIMESTAMP(3);

CREATE TABLE "account_deletion_codes" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "code_hash" TEXT NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "consumed_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "account_deletion_codes_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "account_deletion_codes_user_id_created_at_idx" ON "account_deletion_codes"("user_id", "created_at");
ALTER TABLE "account_deletion_codes" ADD CONSTRAINT "account_deletion_codes_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
