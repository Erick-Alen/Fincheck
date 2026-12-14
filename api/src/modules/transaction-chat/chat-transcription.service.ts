import {
  BadRequestException, HttpException, HttpStatus, Injectable, Logger,
  OnModuleDestroy, OnModuleInit, PayloadTooLargeException, ServiceUnavailableException,
  UnsupportedMediaTypeException,
} from '@nestjs/common';
import type { Request, Response } from 'express';
// eslint-disable-next-line @typescript-eslint/no-var-requires
const multer = require('multer') as (options: object) => {
  single: (field: string) => (req: Request, res: Response, cb: (err?: unknown) => void) => void;
};
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { memoryStorage } = require('multer') as { memoryStorage: () => object };
import {
  decodeAndValidatePcm16k, matchesContainerSignature, MAX_AUDIO_BYTES, normalizeSupportedMime,
} from './audio-clip';
import { SpeechTranscriber } from './speech-transcriber';

const MINUTE = 60_000;
const ATTEMPTS_PER_MINUTE = 6;
const TRANSCRIPTION_TIMEOUT_MS = 20_000;
const MAX_TRANSCRIPT_LENGTH = 1_000;

type UploadedAudioFile = {
  buffer?: Buffer;
  mimetype?: string;
  size?: number;
};

type UploadRequest = Request & { file?: UploadedAudioFile };

const uploadSingleAudio = multer({
  storage: memoryStorage(),
  limits: { fileSize: MAX_AUDIO_BYTES, files: 1, fields: 4 },
}).single('audio');

function parseAudioUpload(req: UploadRequest, res: Response): Promise<UploadedAudioFile | undefined> {
  return new Promise((resolve, reject) => {
    uploadSingleAudio(req, res, (err?: unknown) => {
      if (!err) {
        resolve(req.file);
        return;
      }
      if (typeof err === 'object' && err !== null && (err as { code?: string }).code === 'LIMIT_FILE_SIZE') {
        reject(new PayloadTooLargeException('Audio file exceeds the 5 MiB limit.'));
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

@Injectable()
export class ChatTranscriptionService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ChatTranscriptionService.name);
  private readonly inFlight = new Set<string>();
  private readonly limits = new Map<string, { until: number; count: number }>();
  private cleanupTimer?: ReturnType<typeof setInterval>;

  constructor(private readonly transcriber: SpeechTranscriber) {}

  onModuleInit() {
    this.cleanupTimer = setInterval(() => {
      const now = Date.now();
      for (const [userId, quota] of this.limits) {
        if (quota.until <= now) {
          this.limits.delete(userId);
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
    let acquiredLock = false;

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
      try {
        file = await parseAudioUpload(req as UploadRequest, res);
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
        ({ pcm16k, durationMs } = await decodeAndValidatePcm16k(file.buffer, attemptAbort.signal));
      } catch (decodeErr) {
        outcome = clientClosed ? 'canceled' : 'invalid_audio';
        statusCode = 400;
        throw decodeErr;
      }

      this.acquireUserSlot(userId, Date.now());
      acquiredLock = true;

      if (this.transcriber.enabled === false) {
        outcome = 'disabled';
        statusCode = 503;
        throw new ServiceUnavailableException('Speech transcription is disabled.');
      }

      let timedOut = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let rawText: string;
      try {
        const timeoutPromise = new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            timedOut = true;
            attemptAbort.abort();
            reject(new ServiceUnavailableException('Speech transcription timed out.'));
          }, TRANSCRIPTION_TIMEOUT_MS);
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
      throw error;
    } finally {
      req.off('aborted', onDisconnect);
      res.off('close', onDisconnect);
      if (acquiredLock) {
        this.inFlight.delete(userId);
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

  private acquireUserSlot(userId: string, now: number) {
    if (this.inFlight.has(userId)) {
      throw new HttpException('A transcription is already in progress.', HttpStatus.TOO_MANY_REQUESTS);
    }
    const current = this.limits.get(userId);
    const active = current && current.until > now ? current : { until: now + MINUTE, count: 0 };
    if (active.count >= ATTEMPTS_PER_MINUTE) {
      throw new HttpException('Transcription limit reached. Try again shortly.', HttpStatus.TOO_MANY_REQUESTS);
    }
    active.count += 1;
    this.limits.set(userId, active);
    this.inFlight.add(userId);
  }
}
