-- Abort if case-insensitive / whitespace-trimmed duplicates exist
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM "users"
    GROUP BY lower(btrim("email"))
    HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION 'users.email has case-insensitive duplicates; resolve before migrating';
  END IF;
END $$;

-- Normalize existing emails
UPDATE "users"
SET "email" = lower(btrim("email"))
WHERE "email" <> lower(btrim("email"));

-- Enforce normalized email storage at the database layer
ALTER TABLE "users"
  ADD CONSTRAINT "users_email_normalized_chk" CHECK ("email" = lower(btrim("email")));

-- Add email_verified_at (NULL for all existing users)
ALTER TABLE "users"
  ADD COLUMN "email_verified_at" TIMESTAMP(3);

-- Revoke existing sessions for password-authenticated users so passwords must be re-verified
UPDATE "users"
SET "token_version" = "token_version" + 1
WHERE "password" IS NOT NULL;
