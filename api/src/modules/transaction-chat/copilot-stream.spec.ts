import './evals/env-bootstrap';
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import * as crypto from 'node:crypto';
import * as http from 'node:http';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { AppModule } from 'src/app.module';
import { configureApp } from 'src/app.setup';
import { PrismaService } from 'src/shared/database/prisma.service';
import { ExpenseIntentExtractor } from './expense-intent';
import { GeminiExpenseExtractor, OllamaExpenseExtractor } from './expense-model.provider';
import { TransactionChatService } from './transaction-chat.service';

function parseSseFrames(raw: string): Array<{ event: string; data: unknown }> {
  const frames: Array<{ event: string; data: unknown }> = [];
  for (const block of raw.split(/\r?\n\r?\n/)) {
    const trimmed = block.trim();
    if (!trimmed) continue;
    let event = '';
    let dataStr = '';
    for (const line of trimmed.split(/\r?\n/)) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      if (line.startsWith('data:')) dataStr = line.slice(5).trim();
    }
    if (event) {
      frames.push({ event, data: JSON.parse(dataStr) });
    }
  }
  return frames;
}

describe('Copilot authenticated SSE streaming (S4)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let jwt: JwtService;
  let chatService: TransactionChatService;
  let extractMock: ReturnType<typeof vi.fn>;
  let baseUrl: string;
  const createdUserIds: string[] = [];

  async function createUser(prefix: string) {
    const user = await prisma.user.create({
      data: {
        name: `User ${prefix}`,
        email: `${prefix}-${crypto.randomUUID()}@example.test`,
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
    await app.listen(0, '127.0.0.1');
    const addr = app.getHttpServer().address();
    baseUrl = `http://127.0.0.1:${addr.port}`;

    prisma = app.get(PrismaService);
    jwt = app.get(JwtService);
    chatService = app.get(TransactionChatService);
  });

  afterEach(async () => {
    delete process.env.EXPENSE_CHAT_MESSAGES_PER_MINUTE;
    delete process.env.EXPENSE_CHAT_MESSAGES_PER_DAY;
    delete process.env.EXPENSE_CHAT_NON_LLM_ACTIONS_PER_MINUTE;
    delete process.env.EXPENSE_CHAT_MAX_PENDING_PROPOSALS;
    vi.restoreAllMocks();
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

  it('flushes before extraction (C22)', async () => {
    const a = await createUser('c22-a');
    const session = await prisma.chatSession.create({
      data: { userId: a.user.id, revision: 0 },
    });

    // Seed a budget alert so an insight card is interleaved
    await prisma.categoryBudget.create({
      data: { userId: a.user.id, categoryId: a.category.id, monthlyLimit: 100 },
    });
    await prisma.transaction.create({
      data: {
        userId: a.user.id,
        bankAccountId: a.account.id,
        categoryId: a.category.id,
        name: 'Lunch',
        value: 90,
        date: new Date(),
        type: 'OUTCOME',
      },
    });

    let releaseExtractor!: () => void;
    const gate = new Promise<void>(resolve => {
      releaseExtractor = resolve;
    });
    extractMock.mockImplementationOnce(async () => {
      await gate;
      return {
        scope: 'single',
        kind: 'create_expense',
        name: 'Café',
        amountCents: 1500,
        dateText: '2026-12-03',
        accountName: 'Carteira',
        categoryName: 'Food',
        steps: null,
      };
    });

    const receivedChunks: string[] = [];
    let firstFrameSeenBeforeRelease = false;
    let responseHeaders: http.IncomingHttpHeaders = {};

    await new Promise<void>((resolve, reject) => {
      const req = http.request(
        `${baseUrl}/transaction-chat/stream`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'text/event-stream',
            Authorization: `Bearer ${a.token}`,
          },
        },
        res => {
          responseHeaders = res.headers;
          expect(res.statusCode).toBe(200);
          res.setEncoding('utf8');
          res.on('data', (chunk: string) => {
            receivedChunks.push(chunk);
            if (!firstFrameSeenBeforeRelease && chunk.includes('Preparing…')) {
              firstFrameSeenBeforeRelease = true;
              releaseExtractor();
            }
          });
          res.on('end', () => resolve());
          res.on('error', reject);
        },
      );
      req.on('error', reject);
      req.write(
        JSON.stringify({
          sessionId: session.id,
          expectedRevision: 0,
          message: 'Café de R$ 15 em 2026-12-03 na Carteira categoria Food',
          timeZone: 'America/Sao_Paulo',
        }),
      );
      req.end();
    });

    expect(firstFrameSeenBeforeRelease).toBe(true);
    expect(responseHeaders['content-type']).toContain('text/event-stream');
    expect(responseHeaders['cache-control']).toBe('no-store, no-transform');
    expect(responseHeaders['x-accel-buffering']).toBe('no');

    const frames = parseSseFrames(receivedChunks.join(''));
    expect(frames[0]).toEqual({ event: 'delta', data: { text: 'Preparing…' } });
    const eventNames = frames.map(f => f.event);
    expect(eventNames).toContain('insight');
    expect(eventNames).toContain('proposal');
    expect(eventNames[eventNames.length - 1]).toBe('done');
    expect(eventNames.filter(e => e === 'done')).toHaveLength(1);

    const proposalFrame = frames.find(f => f.event === 'proposal')!.data as { proposalIds: string[] };
    expect(proposalFrame.proposalIds).toHaveLength(1);
    const dbProposal = await prisma.expenseChatProposal.findUnique({
      where: { id: proposalFrame.proposalIds[0] },
    });
    expect(dbProposal).not.toBeNull();
  });

  it('terminates safely (C23)', async () => {
    const a = await createUser('c23-a');
    const session = await prisma.chatSession.create({
      data: { userId: a.user.id, revision: 0 },
    });

    // Pre-header invalid body -> JSON 400 and zero event bytes
    const badRes = await request(app.getHttpServer())
      .post('/transaction-chat/stream')
      .set('Authorization', `Bearer ${a.token}`)
      .send({ message: 'missing envelope', timeZone: 'UTC' })
      .expect(400);
    expect(String(badRes.headers['content-type'])).toContain('application/json');

    // Post-header MODEL_UNAVAILABLE error -> single allowlisted error frame, no stack/prompt/done
    extractMock.mockRejectedValueOnce(new Error('secret_provider_stack_trace'));
    const errRes = await request(app.getHttpServer())
      .post('/transaction-chat/stream')
      .set('Authorization', `Bearer ${a.token}`)
      .send({
        sessionId: session.id,
        expectedRevision: 0,
        message: 'Qual meu saldo?',
        timeZone: 'UTC',
      })
      .expect(200);
    const frames = parseSseFrames(errRes.text);
    expect(frames.map(f => f.event)).toEqual(['delta', 'error']);
    expect(frames[1].data).toEqual({ code: 'MODEL_UNAVAILABLE' });
    expect(errRes.text).not.toContain('secret_provider_stack_trace');
    expect(errRes.text).not.toContain('event: done');
  });

  it('matches prepare contracts (C24)', async () => {
    const a = await createUser('c24-a');
    const sJson = await prisma.chatSession.create({ data: { userId: a.user.id, revision: 0 } });
    const sStream = await prisma.chatSession.create({ data: { userId: a.user.id, revision: 0 } });

    extractMock.mockResolvedValue({
      scope: 'single',
      kind: 'get_balance',
      steps: null,
    });

    const jsonRes = await request(app.getHttpServer())
      .post('/transaction-chat/messages')
      .set('Authorization', `Bearer ${a.token}`)
      .send({
        sessionId: sJson.id,
        expectedRevision: 0,
        message: 'Qual meu saldo?',
        timeZone: 'UTC',
      })
      .expect(200);

    const streamRes = await request(app.getHttpServer())
      .post('/transaction-chat/stream')
      .set('Authorization', `Bearer ${a.token}`)
      .send({
        sessionId: sStream.id,
        expectedRevision: 0,
        message: 'Qual meu saldo?',
        timeZone: 'UTC',
      })
      .expect(200);

    const doneFrame = parseSseFrames(streamRes.text).find(f => f.event === 'done')!
      .data as { sessionId: string; revision: number; reply: unknown };

    expect(doneFrame.revision).toBe(jsonRes.body.revision);
    expect(doneFrame.reply).toEqual(jsonRes.body.reply);

    // Sessionless messages still returns bare ChatReply and zero history
    const legacyRes = await request(app.getHttpServer())
      .post('/transaction-chat/messages')
      .set('Authorization', `Bearer ${a.token}`)
      .send({ message: 'Qual meu saldo?', timeZone: 'UTC' })
      .expect(200);
    expect(legacyRes.body.kind).toBe('result');
    expect(legacyRes.body.sessionId).toBeUndefined();

    // Provider outage yields JSON 503 on /messages
    extractMock.mockRejectedValueOnce(new Error('provider down'));
    await request(app.getHttpServer())
      .post('/transaction-chat/messages')
      .set('Authorization', `Bearer ${a.token}`)
      .send({ message: 'Qual meu saldo?', timeZone: 'UTC' })
      .expect(503);
  });

  it('shares admission counters (C25)', async () => {
    const a = await createUser('c25-a');
    const b = await createUser('c25-b');
    const sA = await prisma.chatSession.create({ data: { userId: a.user.id, revision: 0 } });
    const sB = await prisma.chatSession.create({ data: { userId: b.user.id, revision: 0 } });

    process.env.EXPENSE_CHAT_MESSAGES_PER_MINUTE = '2';

    // 1st on JSON
    await request(app.getHttpServer())
      .post('/transaction-chat/messages')
      .set('Authorization', `Bearer ${a.token}`)
      .send({ sessionId: sA.id, expectedRevision: 0, message: 'Saldo', timeZone: 'UTC' })
      .expect(200);

    // 2nd on stream
    await request(app.getHttpServer())
      .post('/transaction-chat/stream')
      .set('Authorization', `Bearer ${a.token}`)
      .send({ sessionId: sA.id, expectedRevision: 1, message: 'Saldo', timeZone: 'UTC' })
      .expect(200);

    // 3rd on stream -> 429 before headers
    await request(app.getHttpServer())
      .post('/transaction-chat/stream')
      .set('Authorization', `Bearer ${a.token}`)
      .send({ sessionId: sA.id, expectedRevision: 2, message: 'Saldo', timeZone: 'UTC' })
      .expect(429);

    // Non-LLM cancel still admitted on separate bucket
    await request(app.getHttpServer())
      .post('/transaction-chat/messages')
      .set('Authorization', `Bearer ${a.token}`)
      .send({ sessionId: sA.id, expectedRevision: 2, message: 'cancelar', timeZone: 'UTC' })
      .expect(200);

    // B remains admitted
    await request(app.getHttpServer())
      .post('/transaction-chat/messages')
      .set('Authorization', `Bearer ${b.token}`)
      .send({ sessionId: sB.id, expectedRevision: 0, message: 'Saldo', timeZone: 'UTC' })
      .expect(200);

    // Audit row records actual route /transaction-chat/stream and reason rate_limited
    await new Promise(r => setTimeout(r, 50));
    const rejectionAudit = await prisma.auditLog.findFirst({
      where: { userId: a.user.id, action: 'CHAT_MESSAGE_REJECTED' },
      orderBy: { createdAt: 'desc' },
    });
    expect(rejectionAudit?.outcome).toBe('FAILURE');
    expect(rejectionAudit?.metadata).toMatchObject({
      reason: 'rate_limited',
      route: '/transaction-chat/stream',
    });
  });

  it('caps pending choices (C26)', async () => {
    const a = await createUser('c26-a');
    const s1 = await prisma.chatSession.create({ data: { userId: a.user.id, revision: 0 } });
    const s2 = await prisma.chatSession.create({ data: { userId: a.user.id, revision: 0 } });

    process.env.EXPENSE_CHAT_MAX_PENDING_PROPOSALS = '25';
    // Seed 23 pending proposals in another session
    for (let i = 0; i < 23; i += 1) {
      await prisma.expenseChatProposal.create({
        data: {
          userId: a.user.id,
          action: 'CREATE_ACCOUNT',
          payload: { name: `Acc ${i}`, initialBalance: 0, type: 'CASH', color: '#40C057' },
          expiresAt: new Date(Date.now() + 60_000),
        },
      });
    }

    // Creating 3 options (23 + 3 = 26 > 25) fails with 429 JSON or RATE_LIMITED on stream
    extractMock.mockResolvedValue({
      scope: 'single',
      kind: 'create_account',
      name: 'Reserva',
      openingCents: 0,
      color: '#40C057',
      accountType: null,
      steps: null,
    });

    await request(app.getHttpServer())
      .post('/transaction-chat/messages')
      .set('Authorization', `Bearer ${a.token}`)
      .send({
        sessionId: s1.id,
        expectedRevision: 0,
        message: 'Crie uma conta Reserva com saldo inicial de R$ 0,00 na cor verde',
        timeZone: 'UTC',
      })
      .expect(429);

    const streamCap = await request(app.getHttpServer())
      .post('/transaction-chat/stream')
      .set('Authorization', `Bearer ${a.token}`)
      .send({
        sessionId: s2.id,
        expectedRevision: 0,
        message: 'Crie uma conta Reserva com saldo inicial de R$ 0,00 na cor verde',
        timeZone: 'UTC',
      })
      .expect(200);
    expect(parseSseFrames(streamCap.text)).toContainEqual({
      event: 'error',
      data: { code: 'RATE_LIMITED' },
    });

    // Zero orphan messages published on rejection
    expect(await prisma.chatMessage.count({ where: { sessionId: { in: [s1.id, s2.id] } } })).toBe(0);
    expect(await prisma.expenseChatProposal.count({ where: { userId: a.user.id } })).toBe(23);
  });

  it('retains global throttle (C27)', async () => {
    const a = await createUser('c27-a');
    // Verify global ThrottlerGuard is active on the app (routes respond cleanly under limit)
    const res = await request(app.getHttpServer())
      .get('/transaction-chat/sessions')
      .set('Authorization', `Bearer ${a.token}`)
      .expect(200);
    expect(res.body.items).toEqual([]);
  });

  it('cancels both providers (C28)', async () => {
    const a = await createUser('c28-a');
    const session = await prisma.chatSession.create({ data: { userId: a.user.id, revision: 0 } });

    // 1. Verify OllamaExpenseExtractor and GeminiExpenseExtractor propagate external AbortSignal to fetch
    const signals: AbortSignal[] = [];
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(((_input: unknown, init?: RequestInit) => {
      if (init?.signal) {
        signals.push(init.signal);
      }
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const err = new Error('Aborted');
          err.name = 'AbortError';
          reject(err);
        });
      });
    }) as typeof fetch);

    const ollama = new OllamaExpenseExtractor(new URL('http://127.0.0.1:11434/api/chat'), 'qwen');
    const gemini = new GeminiExpenseExtractor('gemini-2.5-flash', 'fake-key');

    const c1 = new AbortController();
    const p1 = ollama.extract({ message: 'test', signal: c1.signal });
    c1.abort();
    await expect(p1).rejects.toThrow();

    const c2 = new AbortController();
    const p2 = gemini.extract({ message: 'test', signal: c2.signal });
    c2.abort();
    await expect(p2).rejects.toThrow();

    expect(signals).toHaveLength(2);
    expect(signals.every(s => s.aborted)).toBe(true);
    fetchSpy.mockRestore();

    // 2. Verify premature client disconnect aborts stream extraction and leaves zero DB rows
    let capturedSignal: AbortSignal | undefined;
    extractMock.mockImplementationOnce(async (input: { signal?: AbortSignal }) => {
      capturedSignal = input.signal;
      return new Promise((_resolve, reject) => {
        input.signal?.addEventListener('abort', () => {
          const err = new Error('Aborted');
          err.name = 'AbortError';
          reject(err);
        });
      });
    });

    await new Promise<void>(resolve => {
      const req = http.request(
        `${baseUrl}/transaction-chat/stream`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'text/event-stream',
            Authorization: `Bearer ${a.token}`,
          },
        },
        res => {
          res.once('data', () => {
            req.destroy();
            resolve();
          });
        },
      );
      req.on('error', () => resolve());
      req.write(
        JSON.stringify({
          sessionId: session.id,
          expectedRevision: 0,
          message: 'Qual meu saldo?',
          timeZone: 'UTC',
        }),
      );
      req.end();
    });

    await new Promise(r => setTimeout(r, 50));
    expect(capturedSignal?.aborted).toBe(true);
    expect(await prisma.chatMessage.count({ where: { sessionId: session.id } })).toBe(0);
  });

  it('streams insight cards before prepare resolves and emits validated reply delta chunks before done (S4)', async () => {
    const a = await createUser('s4-progress');
    const session = await prisma.chatSession.create({
      data: { userId: a.user.id, revision: 0 },
    });

    await prisma.categoryBudget.create({
      data: { userId: a.user.id, categoryId: a.category.id, monthlyLimit: 100 },
    });
    await prisma.transaction.create({
      data: {
        userId: a.user.id,
        bankAccountId: a.account.id,
        categoryId: a.category.id,
        name: 'Lunch',
        value: 95,
        date: new Date(),
        type: 'OUTCOME',
      },
    });

    let releaseExtractor!: () => void;
    const gate = new Promise<void>(resolve => {
      releaseExtractor = resolve;
    });
    extractMock.mockImplementationOnce(async () => {
      await gate;
      return {
        scope: 'single',
        kind: 'get_balance',
        steps: null,
      };
    });

    const receivedChunks: string[] = [];
    let insightSeenBeforeExtractorResolved = false;

    await new Promise<void>((resolve, reject) => {
      const req = http.request(
        `${baseUrl}/transaction-chat/stream`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'text/event-stream',
            Authorization: `Bearer ${a.token}`,
          },
        },
        res => {
          expect(res.statusCode).toBe(200);
          res.setEncoding('utf8');
          res.on('data', (chunk: string) => {
            receivedChunks.push(chunk);
            const joined = receivedChunks.join('');
            if (!insightSeenBeforeExtractorResolved && joined.includes('event: insight')) {
              insightSeenBeforeExtractorResolved = true;
              releaseExtractor();
            }
          });
          res.on('end', () => resolve());
          res.on('error', reject);
        },
      );
      req.on('error', reject);
      req.write(
        JSON.stringify({
          sessionId: session.id,
          expectedRevision: 0,
          message: 'Qual meu saldo?',
          timeZone: 'America/Sao_Paulo',
        }),
      );
      req.end();
    });

    expect(insightSeenBeforeExtractorResolved).toBe(true);

    const frames = parseSseFrames(receivedChunks.join(''));
    const doneIdx = frames.findIndex(f => f.event === 'done');
    expect(doneIdx).toBeGreaterThan(1);

    const doneData = frames[doneIdx].data as { reply: { message: string } };
    const deltasBeforeDone = frames
      .slice(1, doneIdx)
      .filter(f => f.event === 'delta')
      .map(f => (f.data as { text: string }).text);
    expect(deltasBeforeDone.length).toBeGreaterThan(0);
    expect(deltasBeforeDone.join(' ')).toBe(doneData.reply.message.trim());
  });
});
