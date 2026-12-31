import {
  BadRequestException,
  GatewayTimeoutException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
  PayloadTooLargeException,
  ServiceUnavailableException,
  UnsupportedMediaTypeException,
} from '@nestjs/common';
import type { Request, Response } from 'express';
// eslint-disable-next-line @typescript-eslint/no-var-requires
const multer = require('multer') as (options: object) => {
  single: (field: string) => (req: Request, res: Response, cb: (err?: unknown) => void) => void;
};
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { memoryStorage } = require('multer') as { memoryStorage: () => object };
import { extractAuditContext } from 'src/shared/http/request-context';
import { AuditLogService } from '../audit-log/audit-log.service';
import {
  AudioDecodeTimeoutException,
  decodeAndValidatePcm16k,
  getMaxAudioBytes,
  getMaxConcurrentTranscriptions,
  matchesContainerSignature,
  normalizeSupportedMime,
  parsePositiveIntEnv,
} from './audio-clip';
import { SpeechTranscriber } from './speech-transcriber';
import { getSttTimeoutMs } from './speech-transcriber.provider';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const DEFAULT_ATTEMPTS_PER_MINUTE = 6;
const DEFAULT_ATTEMPTS_PER_DAY = 120;
const MAX_TRANSCRIPT_LENGTH = 1_000;
const MULTIPART_OVERHEAD_BYTES = 64 * 1024;

type UploadedAudioFile = {
  buffer?: Buffer;
  mimetype?: string;
  size?: number;
};

type UploadRequest = Request & { file?: UploadedAudioFile };

type RateBucket = { until: number; count: number };

function createSingleAudioUploader(maxAudioBytes: number) {
  return multer({
    storage: memoryStorage(),
    limits: { fileSize: maxAudioBytes, files: 1, fields: 4 },
  }).single('audio');
}

function parseAudioUpload(
  req: UploadRequest,
  res: Response,
  maxAudioBytes: number,
): Promise<UploadedAudioFile | undefined> {
  const uploadSingleAudio = createSingleAudioUploader(maxAudioBytes);
  return new Promise((resolve, reject) => {
    uploadSingleAudio(req, res, (err?: unknown) => {
      if (!err) {
        resolve(req.file);
        return;
      }
      if (typeof err === 'object' && err !== null && (err as { code?: string }).code === 'LIMIT_FILE_SIZE') {
        reject(new PayloadTooLargeException('Audio file exceeds the maximum allowed size.'));
        return;
      }
      reject(new BadRequestException('Invalid audio upload.'));
    });
  });
}

function cleanTranscript(raw: string): string {
  const stripped = raw
    .replace(/\[(?:BLANK_AUDIO|SILENCE|INAUDIBLE)\]/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (stripped.length <= MAX_TRANSCRIPT_LENGTH) {
    return stripped;
  }
  return stripped.slice(0, MAX_TRANSCRIPT_LENGTH).trim();
}

const AUDITABLE_REJECTION_OUTCOMES = new Set([
  'rate_limited',
  'in_flight',
  'daily_quota',
  'concurrency_limit',
  'payload_too_large',
  'unsupported_media',
  'decoder_timeout',
  'timeout',
]);

@Injectable()
export class ChatTranscriptionService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ChatTranscriptionService.name);
  private readonly inFlight = new Set<string>();
  private readonly minuteLimits = new Map<string, RateBucket>();
  private readonly dailyLimits = new Map<string, RateBucket>();
  private activeGlobal = 0;
  private cleanupTimer?: ReturnType<typeof setInterval>;

  constructor(
    private readonly transcriber: SpeechTranscriber,
    @Optional() private readonly auditLog?: AuditLogService,
  ) {}

  onModuleInit() {
    this.cleanupTimer = setInterval(() => {
      const now = Date.now();
      for (const [userId, quota] of this.minuteLimits) {
        if (quota.until <= now) {
          this.minuteLimits.delete(userId);
        }
      }
      for (const [userId, quota] of this.dailyLimits) {
        if (quota.until <= now) {
          this.dailyLimits.delete(userId);
        }
      }
    }, MINUTE).unref();
  }

  onModuleDestroy() {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
    }
  }

  async transcribe(userId: string, req: Request, res: Response): Promise<{ text: string }> {
    const startedAt = performance.now();
    let outcome = 'ok';
    let statusCode = 200;
    let file: UploadedAudioFile | undefined;
    let pcm16k: Buffer | undefined;
    let acquiredUserLock = false;
    let acquiredGlobalSlot = false;

    const attemptAbort = new AbortController();
    let clientClosed = false;
    const onDisconnect = () => {
      if (!res.writableEnded) {
        clientClosed = true;
        attemptAbort.abort();
      }
    };
    req.on('aborted', onDisconnect);
    res.on('close', onDisconnect);

    try {
      // M4: Enforce per-user lock, minute/daily quotas, and global concurrency BEFORE buffering or decoding.
      const admission = this.acquireSlots(userId, Date.now());
      if (admission.ok === false) {
        outcome = admission.reason;
        statusCode = admission.statusCode;
        if (admission.statusCode === 503) {
          throw new ServiceUnavailableException(admission.message);
        }
        throw new HttpException(admission.message, HttpStatus.TOO_MANY_REQUESTS);
      }
      acquiredUserLock = true;
      acquiredGlobalSlot = true;

      if (this.transcriber.enabled === false) {
        outcome = 'disabled';
        statusCode = 503;
        throw new ServiceUnavailableException('Speech transcription is disabled.');
      }

      const maxAudioBytes = getMaxAudioBytes();
      const declaredLength = Number(req.headers['content-length']);
      if (Number.isFinite(declaredLength) && declaredLength > maxAudioBytes + MULTIPART_OVERHEAD_BYTES) {
        outcome = 'payload_too_large';
        statusCode = 413;
        throw new PayloadTooLargeException('Audio file exceeds the maximum allowed size.');
      }

      try {
        file = await parseAudioUpload(req as UploadRequest, res, maxAudioBytes);
      } catch (uploadErr) {
        if (uploadErr instanceof PayloadTooLargeException) {
          outcome = 'payload_too_large';
          statusCode = 413;
        } else {
          outcome = 'invalid_audio';
          statusCode = 400;
        }
        throw uploadErr;
      }

      if (!file || !file.buffer || file.size === 0) {
        outcome = 'invalid_audio';
        statusCode = 400;
        throw new BadRequestException('Attach one audio recording.');
      }

      const mimeType = normalizeSupportedMime(file.mimetype);
      if (!mimeType || !matchesContainerSignature(file.buffer, mimeType)) {
        outcome = 'unsupported_media';
        statusCode = 415;
        throw new UnsupportedMediaTypeException('Audio must be WebM or MP4.');
      }

      let durationMs: number;
      try {
        ({ pcm16k, durationMs } = await decodeAndValidatePcm16k(file.buffer, attemptAbort.signal, {
          mimeType,
        }));
      } catch (decodeErr) {
        if (decodeErr instanceof AudioDecodeTimeoutException || decodeErr instanceof GatewayTimeoutException) {
          outcome = 'decoder_timeout';
          statusCode = 504;
        } else if (decodeErr instanceof ServiceUnavailableException) {
          outcome = 'concurrency_limit';
          statusCode = 503;
        } else {
          outcome = clientClosed ? 'canceled' : 'invalid_audio';
          statusCode = 400;
        }
        throw decodeErr;
      }

      const timeoutMs = getSttTimeoutMs();
      let timedOut = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let rawText: string;
      try {
        const timeoutPromise = new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            timedOut = true;
            attemptAbort.abort();
            reject(new ServiceUnavailableException('Speech transcription timed out.'));
          }, timeoutMs);
        });

        rawText = await Promise.race([
          this.transcriber.transcribe({
            audio: file.buffer,
            pcm16k,
            mimeType,
            durationMs,
            language: 'pt',
            signal: attemptAbort.signal,
          }),
          timeoutPromise,
        ]);
      } catch {
        if (clientClosed) {
          outcome = 'canceled';
          statusCode = 499;
          throw new ServiceUnavailableException('Speech transcription canceled.');
        }
        outcome = timedOut ? 'timeout' : 'provider_unavailable';
        statusCode = 503;
        throw new ServiceUnavailableException('Speech transcription is unavailable.');
      } finally {
        if (timer) clearTimeout(timer);
      }

      const text = cleanTranscript(rawText);
      if (!text) {
        outcome = 'empty_speech';
        statusCode = 400;
        throw new BadRequestException('No speech detected in the recording.');
      }

      return { text };
    } catch (error) {
      if (error instanceof HttpException && statusCode === 200) {
        statusCode = error.getStatus();
        outcome = statusCode === 429 ? 'rate_limited' : 'failed';
      }
      if (AUDITABLE_REJECTION_OUTCOMES.has(outcome) && this.auditLog) {
        const auditCtx = extractAuditContext(req);
        void this.auditLog
          .record({
            userId,
            action: 'CHAT_TRANSCRIPTION_REJECTED',
            outcome: 'FAILURE',
            resourceType: 'chat_transcription',
            clientIp: auditCtx.clientIp,
            userAgent: auditCtx.userAgent,
            metadata: {
              reason: outcome,
              route: '/transaction-chat/transcriptions',
            },
          })
          .catch(() => {});
      }
      throw error;
    } finally {
      req.off('aborted', onDisconnect);
      res.off('close', onDisconnect);
      if (acquiredUserLock) {
        this.inFlight.delete(userId);
      }
      if (acquiredGlobalSlot) {
        this.activeGlobal = Math.max(0, this.activeGlobal - 1);
      }
      if (file?.buffer) {
        file.buffer.fill(0);
      }
      if (pcm16k) {
        pcm16k.fill(0);
      }
      const payload = JSON.stringify({
        event: 'chat_transcription',
        provider: this.transcriber.providerName ?? 'configured',
        outcome,
        statusCode,
        elapsedMs: Math.round(performance.now() - startedAt),
      });
      if (statusCode === 200) {
        this.logger.log(payload);
      } else {
        this.logger.warn(payload);
      }
    }
  }

  private acquireSlots(
    userId: string,
    now: number,
  ): { ok: true } | { ok: false; statusCode: 429 | 503; reason: string; message: string } {
    if (this.inFlight.has(userId)) {
      return {
        ok: false,
        statusCode: 429,
        reason: 'in_flight',
        message: 'A transcription is already in progress.',
      };
    }

    const attemptsPerMinute = parsePositiveIntEnv(
      process.env.EXPENSE_CHAT_STT_ATTEMPTS_PER_MINUTE,
      DEFAULT_ATTEMPTS_PER_MINUTE,
    );
    const currentMinute = this.minuteLimits.get(userId);
    const activeMinute = currentMinute && currentMinute.until > now ? currentMinute : { until: now + MINUTE, count: 0 };
    if (activeMinute.count >= attemptsPerMinute) {
      return {
        ok: false,
        statusCode: 429,
        reason: 'rate_limited',
        message: 'Transcription limit reached. Try again shortly.',
      };
    }

    const attemptsPerDay = parsePositiveIntEnv(
      process.env.EXPENSE_CHAT_STT_DAILY_LIMIT,
      DEFAULT_ATTEMPTS_PER_DAY,
    );
    const currentDay = this.dailyLimits.get(userId);
    const activeDay = currentDay && currentDay.until > now ? currentDay : { until: now + DAY, count: 0 };
    if (activeDay.count >= attemptsPerDay) {
      return {
        ok: false,
        statusCode: 429,
        reason: 'daily_quota',
        message: 'Daily transcription quota reached. Try again tomorrow.',
      };
    }

    const maxConcurrent = getMaxConcurrentTranscriptions();
    if (this.activeGlobal >= maxConcurrent) {
      return {
        ok: false,
        statusCode: 503,
        reason: 'concurrency_limit',
        message: 'Transcription service is busy. Try again shortly.',
      };
    }

    activeMinute.count += 1;
    activeDay.count += 1;
    this.minuteLimits.set(userId, activeMinute);
    this.dailyLimits.set(userId, activeDay);
    this.inFlight.add(userId);
    this.activeGlobal += 1;
    return { ok: true };
  }
}
