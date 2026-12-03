-- CreateTable
CREATE TABLE "expense_chat_proposals" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "amount_cents" INTEGER NOT NULL,
    "date" TIMESTAMP(3) NOT NULL,
    "bank_account_id" UUID NOT NULL,
    "bank_account_name" TEXT NOT NULL,
    "category_id" UUID NOT NULL,
    "category_name" TEXT NOT NULL,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "transaction_id" UUID,
    "receipt_expires_at" TIMESTAMP(3),

    CONSTRAINT "expense_chat_proposals_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "expense_chat_proposals_expires_at_idx" ON "expense_chat_proposals"("expires_at");

-- CreateIndex
CREATE INDEX "expense_chat_proposals_receipt_expires_at_idx" ON "expense_chat_proposals"("receipt_expires_at");

-- AddForeignKey
ALTER TABLE "expense_chat_proposals" ADD CONSTRAINT "expense_chat_proposals_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
