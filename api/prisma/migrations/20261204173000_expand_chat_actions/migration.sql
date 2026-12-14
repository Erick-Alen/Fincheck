ALTER TYPE "ExpenseChatAction" ADD VALUE 'CREATE_INCOME';
ALTER TYPE "ExpenseChatAction" ADD VALUE 'UPDATE_TRANSACTION';
ALTER TYPE "ExpenseChatAction" ADD VALUE 'DELETE_INCOME';
ALTER TYPE "ExpenseChatAction" ADD VALUE 'CREATE_ACCOUNT';
ALTER TYPE "ExpenseChatAction" ADD VALUE 'UPDATE_ACCOUNT';
ALTER TYPE "ExpenseChatAction" ADD VALUE 'DELETE_ACCOUNT';

ALTER TABLE "expense_chat_proposals"
    ALTER COLUMN "name" DROP NOT NULL,
    ALTER COLUMN "date" DROP NOT NULL,
    ALTER COLUMN "bank_account_id" DROP NOT NULL,
    ALTER COLUMN "bank_account_name" DROP NOT NULL,
    ADD COLUMN "payload" JSONB,
    DROP CONSTRAINT "expense_chat_proposals_action_payload_check",
    ADD CONSTRAINT "expense_chat_proposals_action_payload_check" CHECK (
        CASE "action"::text
            WHEN 'CREATE_EXPENSE' THEN "payload" IS NULL AND "name" IS NOT NULL AND "date" IS NOT NULL
                AND "bank_account_id" IS NOT NULL AND "bank_account_name" IS NOT NULL
                AND "amount_cents" IS NOT NULL AND "category_id" IS NOT NULL AND "category_name" IS NOT NULL
            WHEN 'DELETE_EXPENSE' THEN "payload" IS NULL AND "name" IS NOT NULL AND "date" IS NOT NULL
                AND "bank_account_id" IS NOT NULL AND "bank_account_name" IS NOT NULL
                AND "target_id" IS NOT NULL AND "target_value" IS NOT NULL
            ELSE "payload" IS NOT NULL
        END
    );
