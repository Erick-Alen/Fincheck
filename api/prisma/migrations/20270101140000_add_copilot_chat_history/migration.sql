-- CreateEnum
CREATE TYPE "chat_message_role" AS ENUM ('USER', 'ASSISTANT');

-- AlterTable
ALTER TABLE "expense_chat_proposals" ADD COLUMN "message_id" UUID;

-- CreateTable
CREATE TABLE "chat_sessions" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "revision" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "chat_sessions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "chat_messages" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "session_id" UUID NOT NULL,
    "sequence" INTEGER NOT NULL,
    "role" "chat_message_role" NOT NULL,
    "summary" JSONB NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "chat_messages_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "chat_sessions_user_id_updated_at_id_idx" ON "chat_sessions"("user_id", "updated_at", "id");

-- CreateIndex
CREATE UNIQUE INDEX "chat_sessions_id_user_id_key" ON "chat_sessions"("id", "user_id");

-- CreateIndex
CREATE UNIQUE INDEX "chat_messages_id_user_id_key" ON "chat_messages"("id", "user_id");

-- CreateIndex
CREATE UNIQUE INDEX "chat_messages_session_id_sequence_key" ON "chat_messages"("session_id", "sequence");

-- CreateIndex
CREATE INDEX "expense_chat_proposals_message_id_user_id_idx" ON "expense_chat_proposals"("message_id", "user_id");

-- AddForeignKey
ALTER TABLE "chat_sessions" ADD CONSTRAINT "chat_sessions_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "chat_messages" ADD CONSTRAINT "chat_messages_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "chat_messages" ADD CONSTRAINT "chat_messages_session_id_user_id_fkey" FOREIGN KEY ("session_id", "user_id") REFERENCES "chat_sessions"("id", "user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "expense_chat_proposals" ADD CONSTRAINT "expense_chat_proposals_message_id_user_id_fkey" FOREIGN KEY ("message_id", "user_id") REFERENCES "chat_messages"("id", "user_id") ON DELETE CASCADE ON UPDATE CASCADE;
