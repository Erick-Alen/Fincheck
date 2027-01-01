import './evals/env-bootstrap';
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import * as crypto from 'node:crypto';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { AppModule } from 'src/app.module';
import { configureApp } from 'src/app.setup';
import { PrismaService } from 'src/shared/database/prisma.service';
import { ExpenseIntentExtractor } from './expense-intent';
import { TransactionChatService } from './transaction-chat.service';

const ALLOWED_SUMMARY_KEYS = new Set([
  'version',
  'intentKind',
  'replyKind',
  'action',
  'missingField',
  'amountCents',
  'localDate',
  'status',
]);

describe('Copilot history (S1)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let jwt: JwtService;
  let chatService: TransactionChatService;
  let extractMock: ReturnType<typeof vi.fn>;
  const createdUserIds: string[] = [];

  async function createUser(prefix: string) {
    const email = `${prefix}-${crypto.randomUUID()}@example.test`;
    const user = await prisma.user.create({
      data: {
        name: `User ${prefix}`,
        email,
        password: 'hashed-password',
        emailVerifiedAt: new Date(),
      },
    });
    createdUserIds.push(user.id);
    const token = await jwt.signAsync({
      sub: user.id,
      tokenVersion: user.tokenVersion,
      authTime: Math.floor(Date.now() / 1000),
    });
    const account = await prisma.bankAccount.create({
      data: {
        userId: user.id,
        name: 'Carteira',
        initialBalance: 500,
        type: 'CASH',
        color: '#40C057',
      },
    });
    const category = await prisma.category.create({
      data: {
        userId: user.id,
        name: 'Food',
        icon: 'food',
        type: 'OUTCOME',
      },
    });
    return { user, token, account, category };
  }

  beforeAll(async () => {
    process.env.JWT_SECRET = process.env.JWT_SECRET || 'fincheck-test-secret';
    extractMock = vi.fn().mockResolvedValue({
      scope: 'single',
      kind: 'get_balance',
      steps: null,
    });

    const mod = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(ExpenseIntentExtractor)
      .useValue({ extract: (...args: unknown[]) => extractMock(...args) })
      .compile();

    app = mod.createNestApplication();
    configureApp(app);
    await app.init();

    prisma = app.get(PrismaService);
    jwt = app.get(JwtService);
    chatService = app.get(TransactionChatService);
  });

  afterEach(async () => {
    chatService.resetRateLimits();
    extractMock.mockReset();
    extractMock.mockResolvedValue({
      scope: 'single',
      kind: 'get_balance',
      steps: null,
    });
    if (createdUserIds.length > 0) {
      await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
      createdUserIds.length = 0;
    }
  });

  afterAll(async () => {
    if (app) {
      await app.close();
    }
  });

  it('enforces scoped history keys (C1)', async () => {
    const a = await createUser('c1-a');
    const b = await createUser('c1-b');

    const session = await prisma.chatSession.create({
      data: { userId: a.user.id, revision: 0 },
    });

    const msg1 = await prisma.chatMessage.create({
      data: {
        userId: a.user.id,
        sessionId: session.id,
        sequence: 1,
        role: 'USER',
        summary: { version: 1, status: 'ANSWERED' },
      },
    });

    // Duplicate sequence rejected
    await expect(
      prisma.$executeRaw`
        INSERT INTO chat_messages (id, user_id, session_id, sequence, role, summary)
        VALUES (${crypto.randomUUID()}::uuid, ${a.user.id}::uuid, ${session.id}::uuid, 1, 'USER', '{"version":1,"status":"ANSWERED"}'::jsonb)
      `,
    ).rejects.toThrow();

    // Cross-owner message referencing A's session rejected by composite FK
    await expect(
      prisma.$executeRaw`
        INSERT INTO chat_messages (id, user_id, session_id, sequence, role, summary)
        VALUES (${crypto.randomUUID()}::uuid, ${b.user.id}::uuid, ${session.id}::uuid, 2, 'ASSISTANT', '{"version":1,"status":"ANSWERED"}'::jsonb)
      `,
    ).rejects.toThrow();

    // Cross-owner proposal referencing A's message rejected by composite FK
    await expect(
      prisma.$executeRaw`
        INSERT INTO expense_chat_proposals (id, user_id, message_id, action, expires_at)
        VALUES (${crypto.randomUUID()}::uuid, ${b.user.id}::uuid, ${msg1.id}::uuid, 'CREATE_EXPENSE', NOW() + interval '15 minutes')
      `,
    ).rejects.toThrow();

    // Missing parent rejected
    await expect(
      prisma.$executeRaw`
        INSERT INTO chat_messages (id, user_id, session_id, sequence, role, summary)
        VALUES (${crypto.randomUUID()}::uuid, ${a.user.id}::uuid, ${crypto.randomUUID()}::uuid, 1, 'USER', '{"version":1,"status":"ANSWERED"}'::jsonb)
      `,
    ).rejects.toThrow();

    // Legacy proposal with null messageId remains valid
    const legacyProposal = await prisma.expenseChatProposal.create({
      data: {
        userId: a.user.id,
        messageId: null,
        action: 'CREATE_ACCOUNT',
        payload: { name: 'Legacy', initialBalance: 0, type: 'CASH', color: '#40C057' },
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
    expect(legacyProposal.messageId).toBeNull();
  });

  it('pages complete turns (C2)', async () => {
    const a = await createUser('c2-a');

    // POST {} -> 201 revision 0
    const created = await request(app.getHttpServer())
      .post('/transaction-chat/sessions')
      .set('Authorization', `Bearer ${a.token}`)
      .send({})
      .expect(201);

    expect(created.body).toMatchObject({
      id: expect.any(String),
      revision: 0,
      createdAt: expect.any(String),
      updatedAt: expect.any(String),
    });

    // Seed 20 more sessions (total 21) with identical updatedAt to test deterministic ID tie-break
    const tieTime = new Date('2026-12-01T12:00:00.000Z');
    await prisma.chatSession.update({
      where: { id: created.body.id },
      data: { updatedAt: tieTime },
    });
    for (let i = 0; i < 20; i += 1) {
      await prisma.chatSession.create({
        data: { userId: a.user.id, revision: 0, updatedAt: tieTime },
      });
    }

    // Seed 21 complete turn pairs (sequences 1..42) in the first session
    const targetSessionId = created.body.id as string;
    for (let rev = 1; rev <= 21; rev += 1) {
      await prisma.chatMessage.create({
        data: {
          userId: a.user.id,
          sessionId: targetSessionId,
          sequence: 2 * rev - 1,
          role: 'USER',
          summary: { version: 1, intentKind: 'get_balance', status: 'ANSWERED' },
        },
      });
      await prisma.chatMessage.create({
        data: {
          userId: a.user.id,
          sessionId: targetSessionId,
          sequence: 2 * rev,
          role: 'ASSISTANT',
          summary: {
            version: 1,
            intentKind: 'get_balance',
            replyKind: 'result',
            status: 'ANSWERED',
          },
        },
      });
    }
    await prisma.chatSession.update({
      where: { id: targetSessionId },
      data: { revision: 21, updatedAt: new Date('2026-12-02T12:00:00.000Z') },
    });

    // List page 1 (default 20) and page 2 (1)
    const list1 = await request(app.getHttpServer())
      .get('/transaction-chat/sessions')
      .set('Authorization', `Bearer ${a.token}`)
      .expect(200);
    expect(list1.headers['cache-control']).toContain('no-store');
    expect(list1.body.total).toBe(21);
    expect(list1.body.items).toHaveLength(20);
    expect(list1.body.items[0].id).toBe(targetSessionId);

    const list2 = await request(app.getHttpServer())
      .get('/transaction-chat/sessions?page=2')
      .set('Authorization', `Bearer ${a.token}`)
      .expect(200);
    expect(list2.body.items).toHaveLength(1);

    // Detail page 1: latest 20 pairs (revisions 2..21, chronological ascending)
    const detail1 = await request(app.getHttpServer())
      .get(`/transaction-chat/sessions/${targetSessionId}`)
      .set('Authorization', `Bearer ${a.token}`)
      .expect(200);
    expect(detail1.body.total).toBe(21);
    expect(detail1.body.turns).toHaveLength(20);
    expect(detail1.body.turns[0].revision).toBe(2);
    expect(detail1.body.turns[19].revision).toBe(21);
    expect(detail1.body.turns[19].assistant.status).toBe('ANSWERED');

    const detail2 = await request(app.getHttpServer())
      .get(`/transaction-chat/sessions/${targetSessionId}?page=2`)
      .set('Authorization', `Bearer ${a.token}`)
      .expect(200);
    expect(detail2.body.turns).toHaveLength(1);
    expect(detail2.body.turns[0].revision).toBe(1);

    // Resume via POST /transaction-chat/messages -> revision 22 and two more rows
    const resumed = await request(app.getHttpServer())
      .post('/transaction-chat/messages')
      .set('Authorization', `Bearer ${a.token}`)
      .send({
        sessionId: targetSessionId,
        expectedRevision: 21,
        message: 'Qual meu saldo?',
        timeZone: 'America/Sao_Paulo',
      })
      .expect(200);
    expect(resumed.body.sessionId).toBe(targetSessionId);
    expect(resumed.body.revision).toBe(22);

    const msgCount = await prisma.chatMessage.count({ where: { sessionId: targetSessionId } });
    expect(msgCount).toBe(44);
  });

  it('rejects invalid contracts (C3)', async () => {
    const a = await createUser('c3-a');
    const session = await prisma.chatSession.create({
      data: { userId: a.user.id, revision: 0 },
    });

    // Extra create key
    await request(app.getHttpServer())
      .post('/transaction-chat/sessions')
      .set('Authorization', `Bearer ${a.token}`)
      .send({ extra: true })
      .expect(400);

    // page 0 / size 51 on both reads
    await request(app.getHttpServer())
      .get('/transaction-chat/sessions?page=0')
      .set('Authorization', `Bearer ${a.token}`)
      .expect(400);
    await request(app.getHttpServer())
      .get('/transaction-chat/sessions?pageSize=51')
      .set('Authorization', `Bearer ${a.token}`)
      .expect(400);
    await request(app.getHttpServer())
      .get(`/transaction-chat/sessions/${session.id}?page=0`)
      .set('Authorization', `Bearer ${a.token}`)
      .expect(400);
    await request(app.getHttpServer())
      .get(`/transaction-chat/sessions/${session.id}?pageSize=51`)
      .set('Authorization', `Bearer ${a.token}`)
      .expect(400);

    // Malformed UUIDs
    await request(app.getHttpServer())
      .get('/transaction-chat/sessions/not-a-uuid')
      .set('Authorization', `Bearer ${a.token}`)
      .expect(400);
    await request(app.getHttpServer())
      .delete('/transaction-chat/sessions/not-a-uuid')
      .set('Authorization', `Bearer ${a.token}`)
      .expect(400);
    await request(app.getHttpServer())
      .post('/transaction-chat/proposals/not-a-uuid/confirm')
      .set('Authorization', `Bearer ${a.token}`)
      .expect(400);

    // Invalid insights timeZone
    await request(app.getHttpServer())
      .get('/transaction-chat/insights?timeZone=Mars/Olympus')
      .set('Authorization', `Bearer ${a.token}`)
      .expect(400);

    // Missing stream envelope
    await request(app.getHttpServer())
      .post('/transaction-chat/stream')
      .set('Authorization', `Bearer ${a.token}`)
      .send({ message: 'Qual meu saldo?', timeZone: 'America/Sao_Paulo' })
      .expect(400);

    // Partial messages envelope
    await request(app.getHttpServer())
      .post('/transaction-chat/messages')
      .set('Authorization', `Bearer ${a.token}`)
      .send({ sessionId: session.id, message: 'Qual meu saldo?', timeZone: 'America/Sao_Paulo' })
      .expect(400);

    // Negative revision
    await request(app.getHttpServer())
      .post('/transaction-chat/messages')
      .set('Authorization', `Bearer ${a.token}`)
      .send({
        sessionId: session.id,
        expectedRevision: -1,
        message: 'Qual meu saldo?',
        timeZone: 'America/Sao_Paulo',
      })
      .expect(400);

    // Unexpected role field
    await request(app.getHttpServer())
      .post('/transaction-chat/messages')
      .set('Authorization', `Bearer ${a.token}`)
      .send({
        sessionId: session.id,
        expectedRevision: 0,
        role: 'system',
        message: 'Qual meu saldo?',
        timeZone: 'America/Sao_Paulo',
      })
      .expect(400);

    // 1001-char message -> 400
    await request(app.getHttpServer())
      .post('/transaction-chat/messages')
      .set('Authorization', `Bearer ${a.token}`)
      .send({
        sessionId: session.id,
        expectedRevision: 0,
        message: 'a'.repeat(1001),
        timeZone: 'America/Sao_Paulo',
      })
      .expect(400);

    // Size 50 and 1000-char valid input pass
    await request(app.getHttpServer())
      .get('/transaction-chat/sessions?pageSize=50')
      .set('Authorization', `Bearer ${a.token}`)
      .expect(200);
    await request(app.getHttpServer())
      .post('/transaction-chat/messages')
      .set('Authorization', `Bearer ${a.token}`)
      .send({
        sessionId: session.id,
        expectedRevision: 0,
        message: 'a'.repeat(1000),
        timeZone: 'America/Sao_Paulo',
      })
      .expect(200);
  });

  it('conceals foreign resources (C4)', async () => {
    const a = await createUser('c4-a');
    const b = await createUser('c4-b');

    const bSession = await prisma.chatSession.create({
      data: { userId: b.user.id, revision: 0 },
    });
    const bProposal = await prisma.expenseChatProposal.create({
      data: {
        userId: b.user.id,
        action: 'CREATE_ACCOUNT',
        payload: { name: 'B Acc', initialBalance: 0, type: 'CASH', color: '#40C057' },
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
    const unknownId = crypto.randomUUID();

    // A sees zero B sessions
    const listA = await request(app.getHttpServer())
      .get('/transaction-chat/sessions')
      .set('Authorization', `Bearer ${a.token}`)
      .expect(200);
    expect(listA.body.total).toBe(0);
    expect(listA.body.items).toEqual([]);

    // Detail, delete, JSON, stream, confirm all return 404 for both foreign and unknown UUIDs
    for (const targetId of [bSession.id, unknownId]) {
      await request(app.getHttpServer())
        .get(`/transaction-chat/sessions/${targetId}`)
        .set('Authorization', `Bearer ${a.token}`)
        .expect(404);
      await request(app.getHttpServer())
        .delete(`/transaction-chat/sessions/${targetId}`)
        .set('Authorization', `Bearer ${a.token}`)
        .expect(404);
      await request(app.getHttpServer())
        .post('/transaction-chat/messages')
        .set('Authorization', `Bearer ${a.token}`)
        .send({
          sessionId: targetId,
          expectedRevision: 0,
          message: 'Qual meu saldo?',
          timeZone: 'America/Sao_Paulo',
        })
        .expect(404);
      await request(app.getHttpServer())
        .post('/transaction-chat/stream')
        .set('Authorization', `Bearer ${a.token}`)
        .send({
          sessionId: targetId,
          expectedRevision: 0,
          message: 'Qual meu saldo?',
          timeZone: 'America/Sao_Paulo',
        })
        .expect(404);
    }

    for (const proposalId of [bProposal.id, unknownId]) {
      await request(app.getHttpServer())
        .post(`/transaction-chat/proposals/${proposalId}/confirm`)
        .set('Authorization', `Bearer ${a.token}`)
        .expect(404);
    }

    expect(extractMock).not.toHaveBeenCalled();
    expect(await prisma.chatSession.findUnique({ where: { id: bSession.id } })).not.toBeNull();
  });

  it('guards every route (C5)', async () => {
    const a = await createUser('c5-a');
    const session = await prisma.chatSession.create({
      data: { userId: a.user.id, revision: 0 },
    });
    const proposal = await prisma.expenseChatProposal.create({
      data: {
        userId: a.user.id,
        action: 'CREATE_ACCOUNT',
        payload: { name: 'A Acc', initialBalance: 0, type: 'CASH', color: '#40C057' },
        expiresAt: new Date(Date.now() + 60_000),
      },
    });

    // Absent bearer -> 401 on all 8 routes
    await request(app.getHttpServer()).post('/transaction-chat/sessions').send({}).expect(401);
    await request(app.getHttpServer()).get('/transaction-chat/sessions').expect(401);
    await request(app.getHttpServer()).get(`/transaction-chat/sessions/${session.id}`).expect(401);
    await request(app.getHttpServer()).delete(`/transaction-chat/sessions/${session.id}`).expect(401);
    await request(app.getHttpServer()).get('/transaction-chat/insights?timeZone=UTC').expect(401);
    await request(app.getHttpServer()).post('/transaction-chat/messages').send({ message: 'hi', timeZone: 'UTC' }).expect(401);
    await request(app.getHttpServer()).post('/transaction-chat/stream').send({ sessionId: session.id, expectedRevision: 0, message: 'hi', timeZone: 'UTC' }).expect(401);
    await request(app.getHttpServer()).post(`/transaction-chat/proposals/${proposal.id}/confirm`).expect(401);

    // Put user in 30-day deletion grace period
    const futurePurge = new Date(Date.now() + 15 * 24 * 60 * 60_000);
    await prisma.user.update({
      where: { id: a.user.id },
      data: { deletedAt: new Date(), scheduledPurgeAt: futurePurge },
    });

    // Valid grace: GETs -> 200
    await request(app.getHttpServer())
      .get('/transaction-chat/sessions')
      .set('Authorization', `Bearer ${a.token}`)
      .expect(200);
    await request(app.getHttpServer())
      .get(`/transaction-chat/sessions/${session.id}`)
      .set('Authorization', `Bearer ${a.token}`)
      .expect(200);
    await request(app.getHttpServer())
      .get('/transaction-chat/insights?timeZone=UTC')
      .set('Authorization', `Bearer ${a.token}`)
      .expect(200);

    // Valid grace: all 5 writes + transcription -> 403 ACCOUNT_PENDING_DELETION
    const writeFactories = [
      () => request(app.getHttpServer()).post('/transaction-chat/sessions').set('Authorization', `Bearer ${a.token}`).send({}),
      () => request(app.getHttpServer()).delete(`/transaction-chat/sessions/${session.id}`).set('Authorization', `Bearer ${a.token}`),
      () => request(app.getHttpServer()).post('/transaction-chat/messages').set('Authorization', `Bearer ${a.token}`).send({ sessionId: session.id, expectedRevision: 0, message: 'hi', timeZone: 'UTC' }),
      () => request(app.getHttpServer()).post('/transaction-chat/stream').set('Authorization', `Bearer ${a.token}`).send({ sessionId: session.id, expectedRevision: 0, message: 'hi', timeZone: 'UTC' }),
      () => request(app.getHttpServer()).post(`/transaction-chat/proposals/${proposal.id}/confirm`).set('Authorization', `Bearer ${a.token}`),
      () => request(app.getHttpServer()).post('/transaction-chat/transcriptions').set('Authorization', `Bearer ${a.token}`),
    ];
    for (const makeCall of writeFactories) {
      const res = await makeCall().expect(403);
      expect(res.body.code).toBe('ACCOUNT_PENDING_DELETION');
      expect(String(res.headers['content-type'] ?? '')).not.toContain('text/event-stream');
    }
    expect(extractMock).not.toHaveBeenCalled();

    // Revoked token during grace -> 401 first
    await prisma.user.update({
      where: { id: a.user.id },
      data: { tokenVersion: { increment: 1 } },
    });
    await request(app.getHttpServer())
      .get('/transaction-chat/sessions')
      .set('Authorization', `Bearer ${a.token}`)
      .expect(401);
  });

  it('serializes revision (C6)', async () => {
    const a = await createUser('c6-a');
    const session = await prisma.chatSession.create({
      data: { userId: a.user.id, revision: 0 },
    });

    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    let entered = 0;

    extractMock.mockImplementation(async () => {
      entered += 1;
      if (entered === 2) {
        release();
      }
      await gate;
      return {
        scope: 'single',
        kind: 'create_expense',
        name: 'Almoço',
        amountCents: 3000,
        dateText: '2026-12-03',
        accountName: 'Carteira',
        categoryName: 'Food',
        steps: null,
      };
    });

    const payload = {
      sessionId: session.id,
      expectedRevision: 0,
      message: 'Almoço de R$ 30 em 2026-12-03 na Carteira categoria Food',
      timeZone: 'America/Sao_Paulo',
    };

    const [jsonRes, streamRes] = await Promise.all([
      request(app.getHttpServer())
        .post('/transaction-chat/messages')
        .set('Authorization', `Bearer ${a.token}`)
        .send(payload),
      request(app.getHttpServer())
        .post('/transaction-chat/stream')
        .set('Authorization', `Bearer ${a.token}`)
        .send(payload),
    ]);

    const jsonSucceeded = jsonRes.status === 200;
    const streamSucceeded =
      streamRes.status === 200 && streamRes.text.includes('event: done');
    const streamStale =
      streamRes.status === 409 ||
      (streamRes.status === 200 && streamRes.text.includes('"STALE_SESSION"'));

    expect(Number(jsonSucceeded) + Number(streamSucceeded)).toBe(1);
    if (jsonSucceeded) {
      expect(streamStale).toBe(true);
    } else {
      expect(jsonRes.status).toBe(409);
      expect(jsonRes.body.code).toBe('STALE_SESSION');
    }

    const updated = await prisma.chatSession.findUniqueOrThrow({ where: { id: session.id } });
    expect(updated.revision).toBe(1);
    expect(await prisma.chatMessage.count({ where: { sessionId: session.id } })).toBe(2);
    expect(await prisma.expenseChatProposal.count({ where: { userId: a.user.id } })).toBe(1);

    // Known stale revision rejected with 409 on both transports before headers
    await request(app.getHttpServer())
      .post('/transaction-chat/messages')
      .set('Authorization', `Bearer ${a.token}`)
      .send(payload)
      .expect(409);
    await request(app.getHttpServer())
      .post('/transaction-chat/stream')
      .set('Authorization', `Bearer ${a.token}`)
      .send(payload)
      .expect(409);
  });

  it('rolls back publication (C7)', async () => {
    const a = await createUser('c7-a');
    const session = await prisma.chatSession.create({
      data: { userId: a.user.id, revision: 0 },
    });

    // Schedule deletion while extractor waits -> zero publication
    extractMock.mockImplementationOnce(async () => {
      await prisma.user.update({
        where: { id: a.user.id },
        data: {
          deletedAt: new Date(),
          scheduledPurgeAt: new Date(Date.now() + 86_400_000),
        },
      });
      return { scope: 'single', kind: 'get_balance', steps: null };
    });

    const res = await request(app.getHttpServer())
      .post('/transaction-chat/messages')
      .set('Authorization', `Bearer ${a.token}`)
      .send({
        sessionId: session.id,
        expectedRevision: 0,
        message: 'Qual meu saldo?',
        timeZone: 'America/Sao_Paulo',
      })
      .expect(403);
    expect(res.body.code).toBe('ACCOUNT_PENDING_DELETION');

    const unchanged = await prisma.chatSession.findUniqueOrThrow({ where: { id: session.id } });
    expect(unchanged.revision).toBe(0);
    expect(await prisma.chatMessage.count({ where: { sessionId: session.id } })).toBe(0);
    expect(await prisma.expenseChatProposal.count({ where: { userId: a.user.id } })).toBe(0);
  });

  it('clears without resurrection (C8)', async () => {
    const a = await createUser('c8-a');
    const session = await prisma.chatSession.create({
      data: { userId: a.user.id, revision: 0 },
    });

    let releaseExtractor!: () => void;
    let extractorStarted!: () => void;
    const startedPromise = new Promise<void>(r => {
      extractorStarted = r;
    });
    const gate = new Promise<void>(r => {
      releaseExtractor = r;
    });

    extractMock.mockImplementationOnce(async () => {
      extractorStarted();
      await gate;
      return { scope: 'single', kind: 'get_balance', steps: null };
    });

    const appendPromise = request(app.getHttpServer())
      .post('/transaction-chat/messages')
      .set('Authorization', `Bearer ${a.token}`)
      .send({
        sessionId: session.id,
        expectedRevision: 0,
        message: 'Qual meu saldo?',
        timeZone: 'America/Sao_Paulo',
      })
      .then(res => res);

    await startedPromise;

    await request(app.getHttpServer())
      .delete(`/transaction-chat/sessions/${session.id}`)
      .set('Authorization', `Bearer ${a.token}`)
      .expect(204);

    await request(app.getHttpServer())
      .delete(`/transaction-chat/sessions/${session.id}`)
      .set('Authorization', `Bearer ${a.token}`)
      .expect(404);

    releaseExtractor();
    const appendRes = await appendPromise;
    expect(appendRes.status).toBe(404);

    expect(await prisma.chatSession.findUnique({ where: { id: session.id } })).toBeNull();
    expect(await prisma.chatMessage.count({ where: { sessionId: session.id } })).toBe(0);
  });

  it('purges history (C9)', async () => {
    const a = await createUser('c9-a');
    const b = await createUser('c9-b');

    const aSession = await prisma.chatSession.create({
      data: { userId: a.user.id, revision: 0 },
    });
    const bSession = await prisma.chatSession.create({
      data: { userId: b.user.id, revision: 0 },
    });

    extractMock.mockResolvedValueOnce({
      scope: 'single',
      kind: 'create_expense',
      name: 'Café',
      amountCents: 1500,
      dateText: '2026-12-03',
      accountName: 'Carteira',
      categoryName: 'Food',
      steps: null,
    });

    await request(app.getHttpServer())
      .post('/transaction-chat/messages')
      .set('Authorization', `Bearer ${a.token}`)
      .send({
        sessionId: aSession.id,
        expectedRevision: 0,
        message: 'Café de R$ 15 em 2026-12-03 na Carteira categoria Food',
        timeZone: 'America/Sao_Paulo',
      })
      .expect(200);

    await prisma.auditLog.create({
      data: {
        userId: a.user.id,
        action: 'TEST_AUDIT_PRESERVE',
        outcome: 'SUCCESS',
      },
    });

    // Purge A
    await prisma.user.delete({ where: { id: a.user.id } });
    createdUserIds.splice(createdUserIds.indexOf(a.user.id), 1);

    expect(await prisma.chatSession.count({ where: { userId: a.user.id } })).toBe(0);
    expect(await prisma.chatMessage.count({ where: { userId: a.user.id } })).toBe(0);
    expect(await prisma.expenseChatProposal.count({ where: { userId: a.user.id } })).toBe(0);

    const preservedAudit = await prisma.auditLog.findFirst({
      where: { action: 'TEST_AUDIT_PRESERVE' },
    });
    expect(preservedAudit).not.toBeNull();
    expect(preservedAudit?.userId).toBeNull();

    // B untouched
    expect(await prisma.chatSession.findUnique({ where: { id: bSession.id } })).not.toBeNull();
  });

  it('projects only summary fields (C10)', async () => {
    const a = await createUser('c10-a');
    const session = await prisma.chatSession.create({
      data: { userId: a.user.id, revision: 0 },
    });

    const canary = 'CANARY_SECRET_TOKEN_987654';
    extractMock.mockResolvedValueOnce({
      scope: 'single',
      kind: 'create_expense',
      name: canary,
      amountCents: 3000,
      dateText: '2026-12-03',
      accountName: 'Carteira',
      categoryName: 'Food',
      steps: null,
    });

    await request(app.getHttpServer())
      .post('/transaction-chat/messages')
      .set('Authorization', `Bearer ${a.token}`)
      .send({
        sessionId: session.id,
        expectedRevision: 0,
        message: `${canary} de R$ 30 em 2026-12-03 na Carteira categoria Food`,
        timeZone: 'America/Sao_Paulo',
      })
      .expect(200);

    const rows = await prisma.chatMessage.findMany({
      where: { sessionId: session.id },
      orderBy: { sequence: 'asc' },
    });
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      const obj = row.summary as Record<string, unknown>;
      for (const key of Object.keys(obj)) {
        expect(ALLOWED_SUMMARY_KEYS.has(key)).toBe(true);
      }
      expect(JSON.stringify(obj)).not.toContain(canary);
      expect(JSON.stringify(obj)).not.toContain('Carteira');
      expect(JSON.stringify(obj)).not.toContain('proposalId');
    }

    const detail = await request(app.getHttpServer())
      .get(`/transaction-chat/sessions/${session.id}`)
      .set('Authorization', `Bearer ${a.token}`)
      .expect(200);
    expect(JSON.stringify(detail.body)).not.toContain(canary);
    expect(JSON.stringify(detail.body)).not.toContain(a.user.email);
    expect(JSON.stringify(detail.body)).not.toContain('proposalId');
  });
});
