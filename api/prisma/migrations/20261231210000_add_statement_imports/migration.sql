-- CreateEnum
CREATE TYPE "statement_import_format" AS ENUM ('CSV', 'OFX');

-- CreateEnum
CREATE TYPE "statement_import_status" AS ENUM ('PENDING', 'PROCESSING', 'READY_FOR_REVIEW', 'COMMITTED', 'FAILED');

-- CreateEnum
CREATE TYPE "statement_import_suggestion_source" AS ENUM ('KEYWORD', 'MODEL', 'MANUAL', 'NONE');

-- CreateTable
CREATE TABLE "statement_import_batches" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "bank_account_id" UUID NOT NULL,
    "file_hash" TEXT NOT NULL,
    "format" "statement_import_format" NOT NULL,
    "time_zone" TEXT NOT NULL,
    "source_bytes" BYTEA,
    "status" "statement_import_status" NOT NULL DEFAULT 'PENDING',
    "revision" INTEGER NOT NULL DEFAULT 0,
    "total_rows" INTEGER NOT NULL DEFAULT 0,
    "duplicate_count" INTEGER NOT NULL DEFAULT 0,
    "skipped_count" INTEGER NOT NULL DEFAULT 0,
    "unresolved_count" INTEGER NOT NULL DEFAULT 0,
    "imported_count" INTEGER NOT NULL DEFAULT 0,
    "error_message" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "lease_token" UUID,
    "lease_until" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "statement_import_batches_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "statement_import_items" (
    "id" UUID NOT NULL,
    "batch_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "bank_account_id" UUID NOT NULL,
    "row_number" INTEGER NOT NULL,
    "day" TEXT NOT NULL,
    "signed_amount_cents" INTEGER NOT NULL,
    "source_hash" TEXT NOT NULL,
    "import_fingerprint" TEXT,
    "name" TEXT NOT NULL,
    "type" "transaction_type" NOT NULL,
    "category_id" UUID,
    "suggestion_source" "statement_import_suggestion_source" NOT NULL DEFAULT 'NONE',
    "skip" BOOLEAN NOT NULL DEFAULT false,
    "duplicate" BOOLEAN NOT NULL DEFAULT false,
    "transaction_id" UUID,

    CONSTRAINT "statement_import_items_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "statement_import_items_fingerprint_matches_source_check" CHECK ("import_fingerprint" IS NULL OR "import_fingerprint" = "source_hash")
);

-- CreateIndex
CREATE INDEX "statement_import_batches_status_created_at_idx" ON "statement_import_batches"("status", "created_at");

-- CreateIndex
CREATE INDEX "statement_import_batches_user_id_created_at_id_idx" ON "statement_import_batches"("user_id", "created_at", "id");

-- CreateIndex
CREATE UNIQUE INDEX "statement_import_batches_id_user_id_bank_account_id_key" ON "statement_import_batches"("id", "user_id", "bank_account_id");

-- CreateIndex
CREATE UNIQUE INDEX "statement_import_items_transaction_id_key" ON "statement_import_items"("transaction_id");

-- CreateIndex
CREATE UNIQUE INDEX "statement_import_items_batch_id_row_number_key" ON "statement_import_items"("batch_id", "row_number");

-- CreateIndex
CREATE UNIQUE INDEX "statement_import_items_user_id_bank_account_id_import_finge_key" ON "statement_import_items"("user_id", "bank_account_id", "import_fingerprint");

-- AddForeignKey
ALTER TABLE "statement_import_batches" ADD CONSTRAINT "statement_import_batches_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "statement_import_batches" ADD CONSTRAINT "statement_import_batches_bank_account_id_fkey" FOREIGN KEY ("bank_account_id") REFERENCES "bank_accounts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "statement_import_items" ADD CONSTRAINT "statement_import_items_batch_id_user_id_bank_account_id_fkey" FOREIGN KEY ("batch_id", "user_id", "bank_account_id") REFERENCES "statement_import_batches"("id", "user_id", "bank_account_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "statement_import_items" ADD CONSTRAINT "statement_import_items_category_id_fkey" FOREIGN KEY ("category_id") REFERENCES "categories"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "statement_import_items" ADD CONSTRAINT "statement_import_items_transaction_id_fkey" FOREIGN KEY ("transaction_id") REFERENCES "transactions"("id") ON DELETE SET NULL ON UPDATE CASCADE;
