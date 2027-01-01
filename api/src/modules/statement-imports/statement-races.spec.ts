import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createIntegrationApp } from '../../../test/create-integration-app';
import { createStatementTestUser, waitForBatchStatus } from './statement-test-helpers';

const hasDb = Boolean(process.env.TEST_DATABASE_URL);

const TWO_ROW_CSV = Buffer.from(
  'date,description,amount\n2026-12-01,Mercado,-15.00\n2026-12-02,Salário,100.00\n',
  'utf8',
);

describe.runIf(hasDb)('statement-races', () => {
  let integration: Awaited<ReturnType<typeof createIntegrationApp>>;
  const userIds: string[] = [];

  beforeAll(async () => {
    integration = await createIntegrationApp();
  });

  afterAll(async () => {
    if (userIds.length > 0) {
      await integration.prisma.user.deleteMany({ where: { id: { in: userIds } } });
    }
    await integration.close();
  });

  function http() {
    return request(integration.app.getHttpServer());
  }

  it('replays one batch', async () => {
    const owner = await createStatementTestUser(integration.prisma, integration.app);
    userIds.push(owner.id);

    const upload = await http()
      .post('/imports/statements')
      .set('Authorization', owner.token)
      .field('bankAccountId', owner.accountId)
      .field('timeZone', 'America/Sao_Paulo')
      .attach('file', TWO_ROW_CSV, { filename: 'race1.csv', contentType: 'text/csv' })
      .expect(202);
    await waitForBatchStatus(integration.prisma, upload.body.id, ['READY_FOR_REVIEW']);

    const [r1, r2] = await Promise.all([
      http()
        .post(`/imports/statements/${upload.body.id}/commit`)
        .set('Authorization', owner.token)
        .send({ confirm: true, revision: 0 }),
      http()
        .post(`/imports/statements/${upload.body.id}/commit`)
        .set('Authorization', owner.token)
        .send({ confirm: true, revision: 0 }),
    ]);

    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(r1.body.importedCount).toBe(2);
    expect(r2.body.importedCount).toBe(2);

    expect(await integration.prisma.transaction.count({ where: { userId: owner.id } })).toBe(2);
    expect(
      await integration.prisma.auditLog.count({
        where: { userId: owner.id, action: 'STATEMENT_IMPORT_COMMITTED' },
      }),
    ).toBe(1);
  });

  it('arbitrates independent batches', async () => {
    const owner = await createStatementTestUser(integration.prisma, integration.app);
    userIds.push(owner.id);

    const [up1, up2] = await Promise.all([
      http()
        .post('/imports/statements')
        .set('Authorization', owner.token)
        .field('bankAccountId', owner.accountId)
        .field('timeZone', 'America/Sao_Paulo')
        .attach('file', TWO_ROW_CSV, { filename: 'a.csv', contentType: 'text/csv' })
        .expect(202),
      http()
        .post('/imports/statements')
        .set('Authorization', owner.token)
        .field('bankAccountId', owner.accountId)
        .field('timeZone', 'America/Sao_Paulo')
        .attach('file', TWO_ROW_CSV, { filename: 'b.csv', contentType: 'text/csv' })
        .expect(202),
    ]);

    await Promise.all([
      waitForBatchStatus(integration.prisma, up1.body.id, ['READY_FOR_REVIEW']),
      waitForBatchStatus(integration.prisma, up2.body.id, ['READY_FOR_REVIEW']),
    ]);

    const [c1, c2] = await Promise.all([
      http()
        .post(`/imports/statements/${up1.body.id}/commit`)
        .set('Authorization', owner.token)
        .send({ confirm: true, revision: 0 }),
      http()
        .post(`/imports/statements/${up2.body.id}/commit`)
        .set('Authorization', owner.token)
        .send({ confirm: true, revision: 0 }),
    ]);

    expect(c1.status).toBe(200);
    expect(c2.status).toBe(200);
    expect([c1.body.importedCount, c2.body.importedCount].sort((a, b) => a - b)).toEqual([0, 2]);
    expect([c1.body.duplicateCount, c2.body.duplicateCount].sort((a, b) => a - b)).toEqual([0, 2]);

    const grouped = await integration.prisma.$queryRaw<Array<{ cnt: bigint }>>`
      SELECT COUNT(*) as cnt
      FROM "statement_import_items"
      WHERE "user_id" = ${owner.id}::uuid AND "import_fingerprint" IS NOT NULL
      GROUP BY "user_id", "bank_account_id", "import_fingerprint"
      HAVING COUNT(*) > 1
    `;
    expect(grouped).toHaveLength(0);

    expect(await integration.prisma.transaction.count({ where: { userId: owner.id } })).toBe(2);
    expect(
      await integration.prisma.auditLog.count({
        where: { userId: owner.id, action: 'TRANSACTION_CREATED' },
      }),
    ).toBe(2);
    expect(
      await integration.prisma.auditLog.count({
        where: { userId: owner.id, action: 'STATEMENT_IMPORT_COMMITTED' },
      }),
    ).toBe(2);
  });
});
