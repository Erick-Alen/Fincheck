ALTER TABLE "users"
ADD COLUMN "token_version" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN "password_changed_at" TIMESTAMP(3);
