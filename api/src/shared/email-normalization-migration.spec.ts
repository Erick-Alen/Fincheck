import { PrismaClient } from '@prisma/client';
import { randomBytes, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const MIGRATION_PATH = path.resolve(
  __dirname,
  '../../prisma/migrations/20261229200000_email_normalization_and_verification/migration.sql',
);

function splitSqlStatements(sql: string): string[] {
  const statements: string[] = [];
  let current = '';
  let inDollarBlock = false;
  const lines = sql.split('\n');
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('--') && !inDollarBlock) continue;
    current += `${line}\n`;
    const dollarMatches = line.match(/\$\$/g);
    if (dollarMatches && dollarMatches.length % 2 === 1) {
      inDollarBlock = !inDollarBlock;
    }
    if (!inDollarBlock && trimmed.endsWith(';')) {
      const stmt = current.trim();
      if (stmt.length > 0) {
        statements.push(stmt);
      }
      current = '';
    }
  }
  if (current.trim().length > 0) {
    statements.push(current.trim());
  }
  return statements;
}

describe('Email normalization & verification SQL migration', () => {
  let prisma: PrismaClient;
  let migrationSql: string;

  beforeAll(() => {
    const databaseUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL;
    if (!databaseUrl) {
      throw new Error('Set TEST_DATABASE_URL or DATABASE_URL for migration tests.');
    }
    prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
    migrationSql = fs.readFileSync(MIGRATION_PATH, 'utf8');
  });

  afterAll(async () => {
    await prisma?.$disconnect();
  });

  it('normalizes emails, adds verification column, bumps password token versions, and aborts on case duplicates', async () => {
    const statements = splitSqlStatements(migrationSql);

    // Case 1: Mixed-case & padded emails without case-insensitive duplicates
    const schemaOk = `email_mig_${randomBytes(4).toString('hex')}`;
    const idMixed = randomUUID();
    const idOAuth = randomUUID();
    const idPlain = randomUUID();

    try {
      await prisma.$executeRawUnsafe(`CREATE SCHEMA "${schemaOk}"`);
      await prisma.$executeRawUnsafe(`
        CREATE TABLE "${schemaOk}"."users" (
          "id" UUID NOT NULL PRIMARY KEY,
          "email" TEXT NOT NULL UNIQUE,
          "password" TEXT,
          "token_version" INTEGER NOT NULL DEFAULT 0
        )
      `);
      await prisma.$executeRawUnsafe(
        `INSERT INTO "${schemaOk}"."users" ("id", "email", "password", "token_version") VALUES
          ('${idMixed}', ' Mixed@X.com ', 'hashed-pw-1', 0),
          ('${idOAuth}', 'oauth@x.com', NULL, 0),
          ('${idPlain}', 'plain@x.com', 'hashed-pw-2', 2)
        `,
      );

      await prisma.$transaction(async tx => {
        await tx.$executeRawUnsafe(`SET LOCAL search_path TO "${schemaOk}"`);
        for (const stmt of statements) {
          await tx.$executeRawUnsafe(stmt);
        }
      });

      const rows = await prisma.$queryRawUnsafe<
        Array<{ id: string; email: string; password: string | null; token_version: number; email_verified_at: Date | null }>
      >(`SELECT id, email, password, token_version, email_verified_at FROM "${schemaOk}"."users" ORDER BY email ASC`);

      expect(rows).toEqual([
        { id: idMixed, email: 'mixed@x.com', password: 'hashed-pw-1', token_version: 1, email_verified_at: null },
        { id: idOAuth, email: 'oauth@x.com', password: null, token_version: 0, email_verified_at: null },
        { id: idPlain, email: 'plain@x.com', password: 'hashed-pw-2', token_version: 3, email_verified_at: null },
      ]);

      // Inserting an un-normalized email fails with SQLSTATE 23514 (check_violation)
      let insertErr: unknown;
      try {
        await prisma.$executeRawUnsafe(
          `INSERT INTO "${schemaOk}"."users" ("id", "email", "password", "token_version") VALUES ('${randomUUID()}', 'Upper@x.com', NULL, 0)`,
        );
      } catch (err) {
        insertErr = err;
      }
      expect(insertErr).toBeDefined();
      expect(String(insertErr)).toContain('23514');
    } finally {
      await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schemaOk}" CASCADE`);
    }

    // Case 2: Case-insensitive duplicates abort with an exception and leave rows unchanged
    const schemaDup = `email_mig_${randomBytes(4).toString('hex')}`;
    const idLower = randomUUID();
    const idUpper = randomUUID();

    try {
      await prisma.$executeRawUnsafe(`CREATE SCHEMA "${schemaDup}"`);
      await prisma.$executeRawUnsafe(`
        CREATE TABLE "${schemaDup}"."users" (
          "id" UUID NOT NULL PRIMARY KEY,
          "email" TEXT NOT NULL UNIQUE,
          "password" TEXT,
          "token_version" INTEGER NOT NULL DEFAULT 0
        )
      `);
      await prisma.$executeRawUnsafe(
        `INSERT INTO "${schemaDup}"."users" ("id", "email", "password", "token_version") VALUES
          ('${idLower}', 'a@x.com', 'pw-1', 0),
          ('${idUpper}', 'A@x.com', 'pw-2', 0)
        `,
      );

      let dupErr: unknown;
      try {
        await prisma.$transaction(async tx => {
          await tx.$executeRawUnsafe(`SET LOCAL search_path TO "${schemaDup}"`);
          for (const stmt of statements) {
            await tx.$executeRawUnsafe(stmt);
          }
        });
      } catch (err) {
        dupErr = err;
      }
      expect(dupErr).toBeDefined();
      expect(String(dupErr)).toContain('case-insensitive duplicates');

      const unchanged = await prisma.$queryRawUnsafe<
        Array<{ id: string; email: string; token_version: number }>
      >(`SELECT id, email, token_version FROM "${schemaDup}"."users" ORDER BY email ASC`);
      expect(unchanged).toEqual(
        expect.arrayContaining([
          { id: idLower, email: 'a@x.com', token_version: 0 },
          { id: idUpper, email: 'A@x.com', token_version: 0 },
        ]),
      );
    } finally {
      await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schemaDup}" CASCADE`);
    }
  });
});
