CREATE TYPE "ExpenseChatAction" AS ENUM ('CREATE_EXPENSE', 'DELETE_EXPENSE');

ALTER TABLE "expense_chat_proposals"
    ADD COLUMN "action" "ExpenseChatAction" NOT NULL DEFAULT 'CREATE_EXPENSE',
    ADD COLUMN "target_id" UUID,
    ADD COLUMN "target_value" DOUBLE PRECISION,
    ALTER COLUMN "amount_cents" DROP NOT NULL,
    ALTER COLUMN "category_id" DROP NOT NULL,
    ALTER COLUMN "category_name" DROP NOT NULL,
    ADD CONSTRAINT "expense_chat_proposals_action_payload_check" CHECK (
        ("action" = 'CREATE_EXPENSE' AND "amount_cents" IS NOT NULL AND "category_id" IS NOT NULL AND "category_name" IS NOT NULL
            AND "target_id" IS NULL AND "target_value" IS NULL)
        OR ("action" = 'DELETE_EXPENSE' AND "amount_cents" IS NULL AND "target_id" IS NOT NULL AND "target_value" IS NOT NULL)
    );
