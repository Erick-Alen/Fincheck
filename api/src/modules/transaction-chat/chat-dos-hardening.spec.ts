import {
  BadRequestException,
  HttpException,
  PayloadTooLargeException,
  ServiceUnavailableException,
  UnsupportedMediaTypeException,
  ValidationPipe,
} from '@nestjs/common';
import { EventEmitter } from 'node:events';
import { PassThrough, Readable } from 'node:stream';
import type { Request, Response } from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AuditLogService } from '../audit-log/audit-log.service';
import type { PrismaService } from 'src/shared/database/prisma.service';
import type { TransactionsService } from '../transactions/transactions.service';
import { UsersService } from '../users/users.service';
import * as audioClip from './audio-clip';
import {
  AudioDecodeTimeoutException,
  decodeAndValidatePcm16k,
  matchesContainerSignature,
  normalizeSupportedMime,
} from './audio-clip';
import { ChatActionsService } from './chat-actions.service';
import { ChatMessageDto } from './chat-message.dto';
import { ChatTranscriptionService } from './chat-transcription.service';
import type { ExpenseIntentExtractor } from './expense-intent';
import { PendingProposalLimitException } from './proposal-quota';
import type { SpeechTranscriber } from './speech-transcriber';
import { WhisperCppSpeechTranscriber } from './speech-transcriber.provider';
import {
  groundUpdateTransactionAmounts,
  TransactionChatService,
} from './transaction-chat.service';

function makeMultipartRequest(
  payload: Buffer,
  contentType: string,
  filename: string,
  overrideContentLength?: number,
): { req: Request; res: Response } {
  const boundary = '----FincheckTestBoundary';
  const body = Buffer.concat([
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="audio"; filename="${filename}"\r\nContent-Type: ${contentType}\r\n\r\n`,
    ),
    payload,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);

  const stream = Readable.from([body]) as unknown as Request;
  stream.headers = {
    'content-type': `multipart/form-data; boundary=${boundary}`,
    'content-length': String(overrideContentLength ?? body.length),
    'user-agent': 'vitest-agent',
  };
  (stream as unknown as { ip: string }).ip = '127.0.0.1';

  const res = new EventEmitter() as unknown as Response;
  (res as unknown as { writableEnded: boolean }).writableEnded = false;
  return { req: stream, res };
}

function makeFakeSpawn(mode: 'hang' | 'slow-ok' | 'enoent') {
  const killed: string[] = [];
  const spawnFn = vi.fn(() => {
    const child = new EventEmitter() as unknown as {
      stdin: PassThrough;
      stdout: PassThrough;
      kill: (sig?: string) => boolean;
      on: EventEmitter['on'];
      emit: EventEmitter['emit'];
    };
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.kill = (sig = 'SIGTERM') => {
      killed.push(sig);
      return true;
    };

    if (mode === 'enoent') {
      queueMicrotask(() => {
        const err = new Error('spawn ENOENT') as NodeJS.ErrnoException;
        err.code = 'ENOENT';
        child.emit('error', err);
      });
    } else if (mode === 'slow-ok') {
      // Write 100ms of audible 16kHz PCM after a short delay
      setTimeout(() => {
        const pcm = Buffer.alloc(3200);
        for (let i = 0; i < pcm.length; i += 2) {
          pcm.writeInt16LE(1000, i);
        }
        child.stdout.write(pcm);
        child.stdout.end();
        child.emit('close', 0);
      }, 40);
    }

    return child as unknown as ReturnType<audioClip.DecoderSpawnFn>;
  });

  return { spawnFn: spawnFn as unknown as audioClip.DecoderSpawnFn, killed };
}

describe('PR 1.4 — Transcription & Chat DoS + Quota Hardening (M4, L5, L6, L7)', () => {
  const savedEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...savedEnv };
    vi.restoreAllMocks();
  });

  describe('M4 — Audio upload, MIME/magic-byte validation, quota before decode, concurrency & timeouts', () => {
    it('enforces per-user rate limit BEFORE parsing upload or invoking decoder', async () => {
      process.env.EXPENSE_CHAT_STT_ATTEMPTS_PER_MINUTE = '2';
      const auditRecord = vi.fn().mockResolvedValue(undefined);
      const decodeSpy = vi.spyOn(audioClip, 'decodeAndValidatePcm16k');
      const transcriber: SpeechTranscriber = {
        enabled: true,
        providerName: 'mock',
        transcribe: vi.fn().mockResolvedValue('ok'),
      };
      const service = new ChatTranscriptionService(
        transcriber,
        { record: auditRecord } as unknown as AuditLogService,
      );

      // Two invalid/disguised uploads fail with 415 and consume the 2/min quota
      for (let i = 0; i < 2; i += 1) {
        const { req, res } = makeMultipartRequest(Buffer.from('not-a-webm-file'), 'audio/webm', 'fake.webm');
        await expect(service.transcribe('user-1', req, res)).rejects.toBeInstanceOf(UnsupportedMediaTypeException);
      }
      expect(decodeSpy).not.toHaveBeenCalled();

      // 3rd attempt is rejected with 429 BEFORE multer reads the stream or decoder runs
      const unreadStream = new EventEmitter() as unknown as Request;
      unreadStream.headers = { 'content-type': 'multipart/form-data; boundary=x', 'content-length': '999999999' };
      const res = new EventEmitter() as unknown as Response;
      await expect(service.transcribe('user-1', unreadStream, res)).rejects.toMatchObject({
        status: 429,
      });
      expect(decodeSpy).not.toHaveBeenCalled();
      expect(auditRecord).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: 'user-1',
          action: 'CHAT_TRANSCRIPTION_REJECTED',
          outcome: 'FAILURE',
          metadata: expect.objectContaining({ reason: 'rate_limited' }),
        }),
      );
    });

    it('rejects oversized uploads early via Content-Length and via multer limit (413)', async () => {
      process.env.EXPENSE_CHAT_STT_MAX_AUDIO_BYTES = '1024';
      const transcriber: SpeechTranscriber = {
        enabled: true,
        providerName: 'mock',
        transcribe: vi.fn().mockResolvedValue('ok'),
      };
      const service = new ChatTranscriptionService(transcriber);

      // Declared Content-Length exceeds maxAudioBytes + 64 KiB multipart overhead
      const early = makeMultipartRequest(Buffer.alloc(32), 'audio/webm', 'huge.webm', 1024 + 64 * 1024 + 1);
      await expect(service.transcribe('user-size-1', early.req, early.res)).rejects.toBeInstanceOf(
        PayloadTooLargeException,
      );

      // Actual file body exceeds 1024 bytes even when Content-Length is within overhead
      const actual = makeMultipartRequest(Buffer.alloc(2048, 0x1a), 'audio/webm', 'huge2.webm');
      await expect(service.transcribe('user-size-2', actual.req, actual.res)).rejects.toBeInstanceOf(
        PayloadTooLargeException,
      );
    });

    it('validates strict MIME allowlist and container magic bytes', () => {
      expect(normalizeSupportedMime('audio/webm;codecs=opus')).toBe('audio/webm');
      expect(normalizeSupportedMime('audio/mp4')).toBe('audio/mp4');
      expect(normalizeSupportedMime('audio/wav')).toBeUndefined();
      expect(normalizeSupportedMime('application/octet-stream')).toBeUndefined();

      const validWebmHeader = Buffer.concat([
        Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x82, 0x84]),
        Buffer.from('webm', 'ascii'),
        Buffer.alloc(16),
      ]);
      const validMp4Header = Buffer.concat([
        Buffer.from([0x00, 0x00, 0x00, 0x18]),
        Buffer.from('ftypisom\x00\x00\x02\x00isomiso2', 'ascii'),
      ]);

      expect(matchesContainerSignature(validWebmHeader, 'audio/webm')).toBe(true);
      expect(matchesContainerSignature(validWebmHeader, 'audio/mp4')).toBe(false);
      expect(matchesContainerSignature(validMp4Header, 'audio/mp4')).toBe(true);
      expect(matchesContainerSignature(validMp4Header, 'audio/webm')).toBe(false);
      expect(matchesContainerSignature(Buffer.from('RIFF0000WAVEfmt '), 'audio/webm')).toBe(false);
    });

    it('kills stalled decoder with SIGKILL and throws 504 AudioDecodeTimeoutException', async () => {
      const { spawnFn, killed } = makeFakeSpawn('hang');

      await expect(
        decodeAndValidatePcm16k(Buffer.from('audio'), undefined, {
          mimeType: 'audio/webm',
          timeoutMs: 30,
          spawnFn,
        }),
      ).rejects.toBeInstanceOf(AudioDecodeTimeoutException);

      expect(killed).toContain('SIGKILL');
      // Verify scoped matroskademux pipeline was requested for WebM
      expect(spawnFn).toHaveBeenCalledWith(
        'gst-launch-1.0',
        expect.arrayContaining(['matroskademux', 'decodebin']),
        expect.any(Object),
      );
    });

    it('enforces global decoder concurrency semaphore (503 when saturated)', async () => {
      const { spawnFn } = makeFakeSpawn('slow-ok');

      const first = decodeAndValidatePcm16k(Buffer.from('audio-1'), undefined, {
        mimeType: 'audio/mp4',
        timeoutMs: 2_000,
        maxConcurrent: 1,
        spawnFn,
      });

      await expect(
        decodeAndValidatePcm16k(Buffer.from('audio-2'), undefined, {
          mimeType: 'audio/mp4',
          timeoutMs: 2_000,
          maxConcurrent: 1,
          spawnFn,
        }),
      ).rejects.toBeInstanceOf(ServiceUnavailableException);

      const firstResult = await first;
      expect(firstResult.durationMs).toBeGreaterThan(0);
    });

    it('enforces AbortSignal.timeout on WhisperCppSpeechTranscriber fetch calls', async () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((_url, init) => {
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => reject(init.signal?.reason ?? new Error('aborted')),
            { once: true },
          );
        });
      });

      const transcriber = new WhisperCppSpeechTranscriber(
        new URL('http://127.0.0.1:51882/inference'),
        'ggml-medium.bin',
        30,
      );
      const controller = new AbortController();

      await expect(
        transcriber.transcribe({
          audio: Buffer.alloc(16),
          pcm16k: Buffer.alloc(32),
          mimeType: 'audio/webm',
          durationMs: 100,
          language: 'pt',
          signal: controller.signal,
        }),
      ).rejects.toThrow();

      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    it('enforces daily transcription quota (429)', async () => {
      process.env.EXPENSE_CHAT_STT_ATTEMPTS_PER_MINUTE = '10';
      process.env.EXPENSE_CHAT_STT_DAILY_LIMIT = '1';
      const transcriber: SpeechTranscriber = {
        enabled: true,
        providerName: 'mock',
        transcribe: vi.fn().mockResolvedValue('ok'),
      };
      const service = new ChatTranscriptionService(transcriber);

      const first = makeMultipartRequest(Buffer.from('bad'), 'audio/webm', 'bad.webm');
      await expect(service.transcribe('user-daily', first.req, first.res)).rejects.toBeInstanceOf(
        UnsupportedMediaTypeException,
      );

      const second = makeMultipartRequest(Buffer.from('bad'), 'audio/webm', 'bad.webm');
      await expect(service.transcribe('user-daily', second.req, second.res)).rejects.toMatchObject({
        status: 429,
      });
    });
  });

  describe('L6 — Universal chat prepare quota, DTO bounds, and pending proposal cap', () => {
    function createChatService(pendingCount = 0) {
      const auditRecord = vi.fn().mockResolvedValue(undefined);
      const prisma = {
        bankAccount: {
          findMany: vi.fn().mockResolvedValue([{ id: '11111111-1111-4111-8111-111111111111', name: 'Carteira' }]),
        },
        category: {
          findMany: vi.fn().mockResolvedValue([{ id: '22222222-2222-4222-8222-222222222222', name: 'Alimentação', icon: 'food' }]),
        },
        transaction: {
          findMany: vi.fn().mockResolvedValue([]),
        },
        expenseChatProposal: {
          count: vi.fn().mockResolvedValue(pendingCount),
          create: vi.fn().mockResolvedValue({ id: '33333333-3333-4333-8333-333333333333', action: 'CREATE_EXPENSE' }),
          deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
        },
      } as unknown as PrismaService;

      const extractor: ExpenseIntentExtractor = {
        extract: vi.fn(),
      };
      const actions = {
        prepare: vi.fn().mockResolvedValue({ kind: 'notice', message: 'ok' }),
        apply: vi.fn(),
      } as unknown as ChatActionsService;

      const service = new TransactionChatService(
        prisma,
        {} as unknown as TransactionsService,
        extractor,
        actions,
        { record: auditRecord } as unknown as AuditLogService,
      );

      return { service, prisma, extractor, actions, auditRecord };
    }

    it('applies per-user quota to draft-only, queuedStep, and deleteExpenseId prepare paths without blocking queuedStep on LLM quota', async () => {
      process.env.EXPENSE_CHAT_MESSAGES_PER_MINUTE = '1';
      process.env.EXPENSE_CHAT_NON_LLM_ACTIONS_PER_MINUTE = '2';
      const { service, auditRecord } = createChatService();

      // 1. Draft-only path consumes the LLM/draft quota (1/1)
      await service.prepare('user-l6', {
        timeZone: 'America/Sao_Paulo',
        draft: {
          name: 'Café',
          amountCents: 1200,
          dateText: '2026-12-05',
          bankAccountId: '11111111-1111-4111-8111-111111111111',
          categoryId: '22222222-2222-4222-8222-222222222222',
        },
      });

      // Next draft-only call hits LLM quota -> 429
      await expect(
        service.prepare('user-l6', {
          timeZone: 'America/Sao_Paulo',
          draft: {
            name: 'Café 2',
            amountCents: 1200,
            dateText: '2026-12-05',
            bankAccountId: '11111111-1111-4111-8111-111111111111',
            categoryId: '22222222-2222-4222-8222-222222222222',
          },
        }),
      ).rejects.toMatchObject({ status: 429 });

      // 2. queuedStep & deleteExpenseId still succeed via the non-LLM action bucket (1/2, 2/2)
      await service.prepare('user-l6', {
        timeZone: 'America/Sao_Paulo',
        queuedStep: { kind: 'list_accounts' },
      });
      await service.prepare('user-l6', {
        timeZone: 'America/Sao_Paulo',
        deleteExpenseId: '44444444-4444-4444-8444-444444444444',
      });

      // 3. Exceeding the non-LLM action bucket also fails with 429
      await expect(
        service.prepare('user-l6', {
          timeZone: 'America/Sao_Paulo',
          queuedStep: { kind: 'list_accounts' },
        }),
      ).rejects.toMatchObject({ status: 429 });

      expect(auditRecord).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: 'user-l6',
          action: 'CHAT_MESSAGE_REJECTED',
          outcome: 'FAILURE',
          metadata: expect.objectContaining({ reason: 'rate_limited' }),
        }),
      );
    });

    it('rejects new proposals with 429 when pending proposal cap is reached', async () => {
      process.env.EXPENSE_CHAT_MAX_PENDING_PROPOSALS = '5';
      const { service, auditRecord } = createChatService(5);

      await expect(
        service.prepare('user-cap', {
          timeZone: 'America/Sao_Paulo',
          draft: {
            name: 'Almoço',
            amountCents: 4590,
            dateText: '2026-12-05',
            bankAccountId: '11111111-1111-4111-8111-111111111111',
            categoryId: '22222222-2222-4222-8222-222222222222',
          },
        }),
      ).rejects.toBeInstanceOf(PendingProposalLimitException);

      expect(auditRecord).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: 'user-cap',
          action: 'CHAT_MESSAGE_REJECTED',
          metadata: expect.objectContaining({ reason: 'pending_proposals_limit' }),
        }),
      );
    });

    it('rejects oversized chat messages (> 1000 chars) with 400 BadRequestException', async () => {
      const pipe = new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true });
      await expect(
        pipe.transform(
          { message: 'a'.repeat(1001), timeZone: 'America/Sao_Paulo' },
          { type: 'body', metatype: ChatMessageDto },
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  describe('L7 — Ground update_transaction amounts against user message', () => {
    it('strips model-hallucinated amountCents and targetAmountCents when not in user message', () => {
      expect(
        groundUpdateTransactionAmounts('Mude o almoço para Jantar', {
          amountCents: 9999,
          targetAmountCents: 4590,
        }),
      ).toEqual({ amountCents: undefined, targetAmountCents: undefined });
    });

    it('preserves both targetAmountCents and amountCents when both are explicitly stated', () => {
      expect(
        groundUpdateTransactionAmounts('Mude o almoço de R$ 45,90 para R$ 60,00', {
          targetAmountCents: 4590,
          amountCents: 6000,
        }),
      ).toEqual({ amountCents: 6000, targetAmountCents: 4590 });
    });

    it('does not reuse targetAmountCents as new amountCents when only target amount was stated', () => {
      expect(
        groundUpdateTransactionAmounts('Mude o almoço de R$ 45,90 para Jantar', {
          targetAmountCents: 4590,
          amountCents: 9999,
        }),
      ).toEqual({ amountCents: undefined, targetAmountCents: 4590 });
    });

    it('passes only grounded amounts from TransactionChatService.prepare to ChatActionsService', async () => {
      const actionsPrepare = vi.fn().mockResolvedValue({ kind: 'notice', message: 'grounded' });
      const extractor: ExpenseIntentExtractor = {
        extract: vi.fn().mockResolvedValue({
          scope: 'single',
          kind: 'update_transaction',
          targetName: 'Almoço',
          targetAmountCents: 4590,
          amountCents: 9999,
          name: 'Jantar',
        }),
      };

      const service = new TransactionChatService(
        {} as unknown as PrismaService,
        {} as unknown as TransactionsService,
        extractor,
        { prepare: actionsPrepare } as unknown as ChatActionsService,
      );

      await service.prepare('user-l7', {
        message: 'Mude o almoço para Jantar',
        timeZone: 'America/Sao_Paulo',
      });

      expect(actionsPrepare).toHaveBeenCalledWith(
        'user-l7',
        'America/Sao_Paulo',
        expect.objectContaining({
          kind: 'update_transaction',
          name: 'Jantar',
          amountCents: undefined,
          targetAmountCents: undefined,
        }),
        expect.any(Date),
      );
    });
  });

  describe('L5 — UsersService.unlinkOAuthProvider locks user row FOR UPDATE', () => {
    it('executes SELECT ... FOR UPDATE on users before reading oAuthAccount rows', async () => {
      const callOrder: string[] = [];
      const tx = {
        $queryRaw: vi.fn(async (strings: TemplateStringsArray) => {
          const sql = strings.join(' ');
          callOrder.push(sql.trim());
          return [{ id: '11111111-1111-4111-8111-111111111111', password: null }];
        }),
        oAuthAccount: {
          findMany: vi.fn(async () => {
            callOrder.push('oAuthAccount.findMany');
            return [{ id: 'oa-1', provider: 'google' }];
          }),
          deleteMany: vi.fn(),
        },
      };
      const prisma = {
        $transaction: vi.fn(async (fn: (client: typeof tx) => Promise<void>) => fn(tx)),
      } as unknown as PrismaService;
      const oauthProviders = {
        get: vi.fn().mockReturnValue({ provider: 'google' }),
      };

      const service = new UsersService(
        {} as never,
        prisma,
        {} as never,
        oauthProviders as never,
        {} as never,
        { record: vi.fn() } as unknown as AuditLogService,
      );

      await expect(
        service.unlinkOAuthProvider('11111111-1111-4111-8111-111111111111', 'google'),
      ).rejects.toBeInstanceOf(BadRequestException);

      expect(callOrder[0]).toContain('FOR UPDATE');
      expect(callOrder[1]).toBe('oAuthAccount.findMany');
      expect(tx.oAuthAccount.deleteMany).not.toHaveBeenCalled();
    });
  });
});
