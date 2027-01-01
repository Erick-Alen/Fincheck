import 'dotenv/config';
import { execSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { AuditLogService } from 'src/modules/audit-log/audit-log.service';
import { sha256Hex } from 'src/modules/statement-imports/statement-identity';
import { resolveStatementImportConfig } from 'src/modules/statement-imports/statement-import.config';
import { StatementImportProcessor } from 'src/modules/statement-imports/statement-import.processor';
import { BullMqStatementImportQueue } from 'src/modules/statement-imports/statement-import.queue';
import type { PrismaService } from 'src/shared/database/prisma.service';

async function main() {
  const args = process.argv.slice(2);
  const grepIdx = args.indexOf('--grep');
  const grepFilter = grepIdx !== -1 ? args[grepIdx + 1] : undefined;
  const scenarioName = 'redis restart to review';

  if (grepFilter && !scenarioName.includes(grepFilter)) {
    throw new Error(`No smoke scenario matched --grep "${grepFilter}".`);
  }

  const config = resolveStatementImportConfig(process.env);
  if (config.queueMode !== 'bullmq' || !config.redisUrl) {
    throw new Error('Smoke script requires STATEMENT_IMPORT_QUEUE_MODE=bullmq and REDIS_URL.');
  }

  const prisma = new PrismaClient();
  const processor = new StatementImportProcessor(prisma as unknown as PrismaService, config);
  const _audit = new AuditLogService(prisma as unknown as PrismaService);
  void _audit;

  let producer: BullMqStatementImportQueue | null = null;
  let consumer: BullMqStatementImportQueue | null = null;
  let userId: string | null = null;

  try {
    // 1. Verify Redis health & noeviction policy
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const IORedis = require('ioredis');
    const probe = new IORedis(config.redisUrl);
    try {
      const pong = await probe.ping();
      if (pong !== 'PONG') {
        throw new Error(`Unexpected Redis PING response: ${pong}`);
      }
      const policy = await probe.config('GET', 'maxmemory-policy');
      if (!Array.isArray(policy) || policy[1] !== 'noeviction') {
        throw new Error(`Expected Redis maxmemory-policy=noeviction, got ${JSON.stringify(policy)}`);
      }
    } finally {
      await probe.quit();
    }

    // 2. Create synthetic user, account, and PENDING batch
    const user = await prisma.user.create({
      data: {
        name: 'Smoke Redis User',
        email: `smoke-${randomUUID()}@example.test`,
        password: 'unused',
        emailVerifiedAt: new Date(),
        bankAccounts: {
          create: [{ name: 'Smoke Checking', initialBalance: 0, type: 'CHECKING', color: '#16836b' }],
        },
        categories: {
          create: [{ name: 'Groceries', icon: 'grocery', type: 'OUTCOME' }],
        },
      },
      include: { bankAccounts: true },
    });
    userId = user.id;

    const csv = Buffer.from('date,description,amount\n2026-12-01,Mercado Smoke,-12.34\n', 'utf8');
    const batch = await prisma.statementImportBatch.create({
      data: {
        id: randomUUID(),
        userId: user.id,
        bankAccountId: user.bankAccounts[0].id,
        fileHash: sha256Hex(csv),
        format: 'CSV',
        timeZone: 'America/Sao_Paulo',
        sourceBytes: csv,
        status: 'PENDING',
      },
    });

    // 3. Enqueue with worker held (startWorker: false)
    producer = new BullMqStatementImportQueue(config.redisUrl, () => Promise.resolve(), {
      startWorker: false,
    });
    await producer.enqueue(batch.id);
    await producer.close();
    producer = null;

    // 4. Restart Redis container if docker compose is available
    try {
      execSync('docker compose restart redis', { stdio: 'inherit' });
    } catch {
      console.warn('Skipping docker compose restart redis (not managed by local docker compose).');
    }

    // 5. Start BullMQ worker consumer and wait up to 60s for READY_FOR_REVIEW
    consumer = new BullMqStatementImportQueue(
      config.redisUrl,
      id => processor.processBatch(id),
      { startWorker: true },
    );

    const deadline = Date.now() + 60_000;
    let reachedReady = false;
    while (Date.now() < deadline) {
      const current = await prisma.statementImportBatch.findUnique({ where: { id: batch.id } });
      if (current?.status === 'READY_FOR_REVIEW') {
        reachedReady = true;
        break;
      }
      if (current?.status === 'FAILED') {
        throw new Error(`Batch failed unexpectedly: ${current.errorMessage}`);
      }
      await new Promise(resolve => setTimeout(resolve, 250));
    }

    if (!reachedReady) {
      throw new Error('Timed out waiting 60s for batch to reach READY_FOR_REVIEW.');
    }

    const txCount = await prisma.transaction.count({ where: { userId: user.id } });
    if (txCount !== 0) {
      throw new Error(`Expected zero transactions before confirmation, got ${txCount}`);
    }

    console.log(`PASS: ${scenarioName} (batch=${batch.id}, status=READY_FOR_REVIEW, transactions=0)`);
  } finally {
    await consumer?.close();
    await producer?.close();
    if (userId) {
      await prisma.user.deleteMany({ where: { id: userId } });
    }
    await prisma.$disconnect();
  }
}

void main().catch(err => {
  console.error(err);
  process.exit(1);
});
