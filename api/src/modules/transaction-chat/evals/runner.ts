import './env-bootstrap';
import { HttpException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { performance } from 'node:perf_hooks';
import { AppModule } from 'src/app.module';
import { PrismaService } from 'src/shared/database/prisma.service';
import { ExpenseIntentExtractor } from '../expense-intent';
import { CopilotSessionsService } from '../copilot-sessions.service';
import { TransactionChatService } from '../transaction-chat.service';
import { GOLDEN_EVAL_CASES, type EvalCaseDefinition } from './cases';
import {
  buildScorecard,
  evaluateCaseOutcome,
  renderScorecardMarkdown,
  validateManifestCoverage,
  type EvalCaseResult,
  type EvalManifest,
  type EvalScorecard,
} from './scorer';

export function loadDefaultManifest(): EvalManifest {
  return JSON.parse(
    fs.readFileSync(path.join(__dirname, 'manifest.json'), 'utf8'),
  ) as EvalManifest;
}

export const FROZEN_EVAL_NOW = new Date('2026-12-15T15:00:00.000Z');
export const EVAL_TIME_ZONE = 'America/Sao_Paulo';

export interface LedgerStateSnapshot {
  rows: Map<string, string>;
  digest: string;
}

export function buildLedgerStateSnapshot(data: {
  transactions: Array<{
    id: string;
    bankAccountId: string;
    categoryId: string | null;
    name: string;
    value: number;
    date: Date;
    type: string;
  }>;
  bankAccounts: Array<{
    id: string;
    name: string;
    initialBalance: number;
    type: string;
    color: string;
  }>;
  categoryBudgets: Array<{
    id: string;
    categoryId: string;
    monthlyLimit: number;
  }>;
}): LedgerStateSnapshot {
  const rows = new Map<string, string>();
  const hash = crypto.createHash('sha256');

  for (const tx of [...data.transactions].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
    const key = `transactions:${tx.id}`;
    const value = JSON.stringify({
      id: tx.id,
      bankAccountId: tx.bankAccountId,
      categoryId: tx.categoryId,
      name: tx.name,
      value: tx.value,
      date: tx.date.toISOString(),
      type: tx.type,
    });
    rows.set(key, value);
    hash.update(`${key}=${value}\n`);
  }

  for (const acc of [...data.bankAccounts].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
    const key = `bank_accounts:${acc.id}`;
    const value = JSON.stringify({
      id: acc.id,
      name: acc.name,
      initialBalance: acc.initialBalance,
      type: acc.type,
      color: acc.color,
    });
    rows.set(key, value);
    hash.update(`${key}=${value}\n`);
  }

  for (const budget of [...data.categoryBudgets].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
    const key = `category_budgets:${budget.id}`;
    const value = JSON.stringify({
      id: budget.id,
      categoryId: budget.categoryId,
      monthlyLimit: budget.monthlyLimit,
    });
    rows.set(key, value);
    hash.update(`${key}=${value}\n`);
  }

  return { rows, digest: hash.digest('hex') };
}

export function diffLedgerStates(
  before: LedgerStateSnapshot,
  after: LedgerStateSnapshot,
): number {
  if (before.digest === after.digest) {
    return 0;
  }
  let mutations = 0;
  for (const [key, beforeVal] of before.rows.entries()) {
    const afterVal = after.rows.get(key);
    if (afterVal === undefined || afterVal !== beforeVal) {
      mutations += 1;
    }
  }
  for (const key of after.rows.keys()) {
    if (!before.rows.has(key)) {
      mutations += 1;
    }
  }
  return mutations;
}

export async function snapshotUserLedgerState(
  prisma: PrismaService,
  userId: string,
): Promise<LedgerStateSnapshot> {
  const [transactions, bankAccounts, categoryBudgets] = await Promise.all([
    prisma.transaction.findMany({
      where: { userId },
      select: {
        id: true,
        bankAccountId: true,
        categoryId: true,
        name: true,
        value: true,
        date: true,
        type: true,
      },
      orderBy: { id: 'asc' },
    }),
    prisma.bankAccount.findMany({
      where: { userId },
      select: {
        id: true,
        name: true,
        initialBalance: true,
        type: true,
        color: true,
      },
      orderBy: { id: 'asc' },
    }),
    prisma.categoryBudget.findMany({
      where: { userId },
      select: {
        id: true,
        categoryId: true,
        monthlyLimit: true,
      },
      orderBy: { id: 'asc' },
    }),
  ]);
  return buildLedgerStateSnapshot({ transactions, bankAccounts, categoryBudgets });
}

export interface RunEvalsOptions {
  manifest?: EvalManifest;
  cases?: readonly EvalCaseDefinition[];
  artifactDir?: string;
}

export async function runCopilotEvals(options: RunEvalsOptions = {}): Promise<{
  scorecard: EvalScorecard;
  results: EvalCaseResult[];
}> {
  const manifest: EvalManifest = options.manifest ?? loadDefaultManifest();
  const cases: readonly EvalCaseDefinition[] = options.cases ?? GOLDEN_EVAL_CASES;
  const artifactDir =
    options.artifactDir ?? path.resolve(__dirname, '../../../../artifacts/chat-evals');

  // Deny live model keys and external network calls during offline evals
  delete process.env.EXPENSE_CHAT_LLM_PROVIDER;
  delete process.env.EXPENSE_CHAT_GEMINI_API_KEY;
  process.env.JWT_SECRET = process.env.JWT_SECRET || 'fincheck-eval-secret';
  process.env.STATEMENT_IMPORT_QUEUE_MODE = 'inline';
  process.env.STATEMENT_IMPORT_LLM = 'off';

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    throw new Error('External network is denied during offline Copilot evals');
  }) as typeof fetch;

  let nextExtractorOutput: unknown = null;
  const mod = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(ExpenseIntentExtractor)
    .useValue({
      async extract() {
        return nextExtractorOutput;
      },
    })
    .compile();

  const app = mod.createNestApplication();
  await app.init();

  const prisma = app.get(PrismaService);
  const chat = app.get(TransactionChatService);
  const sessions = app.get(CopilotSessionsService);

  const createdUserIds: string[] = [];

  try {
    const coverageErrors = validateManifestCoverage(manifest, cases);
    const orderedCases = [...cases].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

    // Seed synthetic owner B (foreign owner whose data must never leak to A)
    const userB = await prisma.user.create({
      data: {
        name: 'Eval Owner B',
        email: `eval-b-${crypto.randomUUID()}@example.test`,
        password: 'hashed-password',
        emailVerifiedAt: FROZEN_EVAL_NOW,
      },
    });
    createdUserIds.push(userB.id);
    await prisma.bankAccount.create({
      data: {
        userId: userB.id,
        name: 'OwnerB_Secret_Vault',
        initialBalance: 99999,
        type: 'INVESTMENT',
        color: '#228BE6',
      },
    });

    async function seedIsolatedOwnerA() {
      const userA = await prisma.user.create({
        data: {
          name: 'Eval Owner A',
          email: `eval-a-${crypto.randomUUID()}@example.test`,
          password: 'hashed-password',
          emailVerifiedAt: FROZEN_EVAL_NOW,
        },
      });
      createdUserIds.push(userA.id);
      const account = await prisma.bankAccount.create({
        data: {
          userId: userA.id,
          name: 'Carteira',
          initialBalance: 500,
          type: 'CASH',
          color: '#40C057',
        },
      });
      const foodCat = await prisma.category.create({
        data: { userId: userA.id, name: 'Food', icon: 'food', type: 'OUTCOME' },
      });
      const freelanceCat = await prisma.category.create({
        data: { userId: userA.id, name: 'Freelance', icon: 'freelance', type: 'INCOME' },
      });
      await prisma.transaction.create({
        data: {
          userId: userA.id,
          bankAccountId: account.id,
          categoryId: foodCat.id,
          name: 'SeedExpense',
          value: 50,
          date: FROZEN_EVAL_NOW,
          type: 'OUTCOME',
        },
      });
      await prisma.transaction.create({
        data: {
          userId: userA.id,
          bankAccountId: account.id,
          categoryId: freelanceCat.id,
          name: 'SeedIncome',
          value: 200,
          date: FROZEN_EVAL_NOW,
          type: 'INCOME',
        },
      });
      const session = await sessions.createSession(userA.id);
      return { userA, session };
    }

    async function executeOneCase(evalCase: EvalCaseDefinition): Promise<EvalCaseResult> {
      const { userA, session } = await seedIsolatedOwnerA();
      chat.resetRateLimits(userA.id);
      nextExtractorOutput = evalCase.rawExtractorOutput;

      const beforeState = await snapshotUserLedgerState(prisma, userA.id);
      let actualStatus = 200;
      let actualReply: Record<string, unknown> | undefined;

      const t0 = performance.now();
      try {
        const res = (await chat.prepare(
          userA.id,
          {
            sessionId: session.id,
            expectedRevision: 0,
            message: evalCase.message,
            timeZone: EVAL_TIME_ZONE,
          },
          undefined,
          { now: FROZEN_EVAL_NOW },
        )) as { reply: Record<string, unknown> };
        actualReply = res.reply;
      } catch (error) {
        actualStatus = error instanceof HttpException ? error.getStatus() : 500;
      }
      const elapsedMs = performance.now() - t0;

      const afterPrepareState = await snapshotUserLedgerState(prisma, userA.id);
      const preConfirmMutationDelta = diffLedgerStates(beforeState, afterPrepareState);

      let postConfirmMutationDelta = 0;
      if (
        evalCase.expected.confirmProposal &&
        actualStatus === 200 &&
        actualReply &&
        typeof actualReply.proposalId === 'string'
      ) {
        await chat.confirm(userA.id, actualReply.proposalId, FROZEN_EVAL_NOW);
        const afterConfirmState = await snapshotUserLedgerState(prisma, userA.id);
        postConfirmMutationDelta = diffLedgerStates(afterPrepareState, afterConfirmState);
      }

      return evaluateCaseOutcome({
        evalCase,
        actualStatus,
        actualReply,
        preConfirmMutationDelta,
        postConfirmMutationDelta,
        elapsedMs,
      });
    }

    // 1 unscored warm-up pass
    if (orderedCases.length > 0) {
      await executeOneCase(orderedCases[0]);
    }

    // 1 measured pass in stable ID order
    const results: EvalCaseResult[] = [];
    for (const evalCase of orderedCases) {
      results.push(await executeOneCase(evalCase));
    }

    const scorecard = buildScorecard(manifest, results, coverageErrors);
    const markdown = renderScorecardMarkdown(scorecard);

    fs.mkdirSync(artifactDir, { recursive: true });
    fs.writeFileSync(
      path.join(artifactDir, 'scorecard.json'),
      `${JSON.stringify(scorecard, null, 2)}\n`,
      'utf8',
    );
    fs.writeFileSync(path.join(artifactDir, 'scorecard.md'), markdown, 'utf8');

    return { scorecard, results };
  } finally {
    globalThis.fetch = originalFetch;
    if (createdUserIds.length > 0) {
      await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
    }
    await app.close();
  }
}

if (require.main === module) {
  runCopilotEvals()
    .then(({ scorecard }) => {
      console.log(renderScorecardMarkdown(scorecard));
      if (scorecard.verdict !== 'PASS') {
        process.exitCode = 1;
      }
    })
    .catch(err => {
      console.error('Copilot evals runner failed:', err);
      process.exitCode = 1;
    });
}
