import { JwtService } from '@nestjs/jwt';
import type { PrismaClient, UserRole } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';

export interface StatementTestUser {
  id: string;
  email: string;
  token: string;
  accountId: string;
  groceriesCategoryId: string;
  foodCategoryId: string;
  salaryCategoryId: string;
}

export async function createStatementTestUser(
  prisma: PrismaClient,
  app: INestApplication,
  options: {
    role?: UserRole;
    deletedAt?: Date | null;
    scheduledPurgeAt?: Date | null;
    tokenVersion?: number;
    passwordChangedAt?: Date | null;
  } = {},
): Promise<StatementTestUser> {
  const email = `stmt-${randomUUID()}@example.test`;
  const user = await prisma.user.create({
    data: {
      name: 'Statement Test User',
      email,
      password: 'hashed-password',
      role: options.role ?? 'USER',
      emailVerifiedAt: new Date(),
      deletedAt: options.deletedAt ?? null,
      scheduledPurgeAt: options.scheduledPurgeAt ?? null,
      tokenVersion: options.tokenVersion ?? 0,
      passwordChangedAt: options.passwordChangedAt ?? null,
      bankAccounts: {
        create: [
          {
            name: 'Checking',
            initialBalance: 1000,
            type: 'CHECKING',
            color: '#16836b',
          },
        ],
      },
      categories: {
        create: [
          { name: 'Groceries', icon: 'grocery', type: 'OUTCOME' },
          { name: 'Food', icon: 'food', type: 'OUTCOME' },
          { name: 'Salary', icon: 'salary', type: 'INCOME' },
        ],
      },
    },
    include: { bankAccounts: true, categories: true },
  });

  const jwt = app.get(JwtService);
  const token = `Bearer ${jwt.sign({ sub: user.id, tokenVersion: user.tokenVersion })}`;

  return {
    id: user.id,
    email,
    token,
    accountId: user.bankAccounts[0].id,
    groceriesCategoryId: user.categories.find(c => c.name === 'Groceries')!.id,
    foodCategoryId: user.categories.find(c => c.name === 'Food')!.id,
    salaryCategoryId: user.categories.find(c => c.name === 'Salary')!.id,
  };
}

export async function waitForBatchStatus(
  prisma: PrismaClient,
  batchId: string,
  expectedStatuses: string[],
  timeoutMs = 5_000,
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const batch = await prisma.statementImportBatch.findUnique({ where: { id: batchId } });
    if (batch && expectedStatuses.includes(batch.status)) {
      return batch;
    }
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  const latest = await prisma.statementImportBatch.findUnique({ where: { id: batchId } });
  throw new Error(
    `Timed out waiting for batch ${batchId} to reach ${expectedStatuses.join('/')}; got ${latest?.status}`,
  );
}
