import {
  BadRequestException,
  GatewayTimeoutException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { spawn, type ChildProcessByStdio } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import type { SupportedAudioMime } from './speech-transcriber';

export const DEFAULT_MAX_AUDIO_BYTES = 5 * 1024 * 1024;
export const MAX_AUDIO_BYTES = DEFAULT_MAX_AUDIO_BYTES;
export const SAMPLE_RATE = 16_000;
export const BYTES_PER_SECOND = SAMPLE_RATE * 2;
export const MAX_DURATION_MS = 30_000;
export const MAX_PCM_BYTES = 30 * BYTES_PER_SECOND;
export const DEFAULT_DECODE_TIMEOUT_MS = 10_000;
export const DEFAULT_MAX_CONCURRENT_DECODERS = 4;

const MP4_BRANDS = new Set(['isom', 'iso2', 'mp41', 'mp42', 'M4A ', 'M4B ', 'dash', 'f4v ']);

let activeDecoders = 0;

export function parsePositiveIntEnv(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

export function getMaxAudioBytes(): number {
  return parsePositiveIntEnv(process.env.EXPENSE_CHAT_STT_MAX_AUDIO_BYTES, DEFAULT_MAX_AUDIO_BYTES);
}

export function getDecodeTimeoutMs(): number {
  return parsePositiveIntEnv(process.env.EXPENSE_CHAT_STT_DECODE_TIMEOUT_MS, DEFAULT_DECODE_TIMEOUT_MS);
}

export function getMaxConcurrentTranscriptions(): number {
  return parsePositiveIntEnv(process.env.EXPENSE_CHAT_STT_MAX_CONCURRENT, DEFAULT_MAX_CONCURRENT_DECODERS);
}

export class AudioDecodeTimeoutException extends GatewayTimeoutException {
  constructor() {
    super('Audio decoding timed out.');
  }
}

export type DecoderSpawnFn = (
  command: string,
  args: readonly string[],
  options: { stdio: ['pipe', 'pipe', 'ignore'] },
) => Pick<ChildProcessByStdio<Writable, Readable, null>, 'stdin' | 'stdout' | 'kill' | 'on'>;

export interface DecodePcmOptions {
  mimeType?: SupportedAudioMime;
  timeoutMs?: number;
  maxConcurrent?: number;
  spawnFn?: DecoderSpawnFn;
}

export function normalizeSupportedMime(contentType?: string): SupportedAudioMime | undefined {
  const base = contentType?.split(';')[0]?.trim().toLowerCase();
  if (base === 'audio/webm' || base === 'audio/mp4') {
    return base;
  }
  return undefined;
}

export function matchesContainerSignature(buffer: Buffer, mimeType: SupportedAudioMime): boolean {
  if (mimeType === 'audio/webm') {
    if (buffer.length < 16) return false;
    if (buffer[0] !== 0x1a || buffer[1] !== 0x45 || buffer[2] !== 0xdf || buffer[3] !== 0xa3) {
      return false;
    }
    const headerSlice = buffer.subarray(0, Math.min(buffer.length, 96));
    return headerSlice.includes(Buffer.from([0x42, 0x82])) && headerSlice.includes(Buffer.from('webm', 'ascii'));
  }

  if (buffer.length < 16) return false;
  if (buffer.subarray(4, 8).toString('ascii') !== 'ftyp') return false;
  const ftypSize = buffer.readUInt32BE(0);
  if (ftypSize < 16 || ftypSize > buffer.length) return false;
  for (let offset = 8; offset + 4 <= Math.min(ftypSize, 64); offset += 4) {
    if (offset === 12) continue; // minor_version
    const brand = buffer.subarray(offset, offset + 4).toString('ascii');
    if (MP4_BRANDS.has(brand)) return true;
  }
  return false;
}

function hasAudibleSignal(pcm16k: Buffer): boolean {
  let sumSquares = 0;
  let peak = 0;
  const samples = Math.floor(pcm16k.length / 2);
  if (samples === 0) return false;
  for (let i = 0; i + 1 < pcm16k.length; i += 2) {
    const sample = Math.abs(pcm16k.readInt16LE(i));
    if (sample > peak) peak = sample;
    sumSquares += sample * sample;
  }
  const rms = Math.sqrt(sumSquares / samples);
  return peak >= 64 && rms >= 8;
}

function gstArgsForMime(mimeType?: SupportedAudioMime): string[] {
  const demuxer =
    mimeType === 'audio/webm'
      ? ['matroskademux', '!', 'decodebin']
      : mimeType === 'audio/mp4'
        ? ['qtdemux', '!', 'decodebin']
        : ['decodebin'];

  return [
    '-q', 'fdsrc', 'fd=0', '!', ...demuxer, '!', 'audioconvert', '!', 'audioresample',
    '!', `audio/x-raw,format=S16LE,channels=1,rate=${SAMPLE_RATE}`, '!', 'fdsink', 'fd=1',
  ];
}

function ffmpegArgsForMime(mimeType?: SupportedAudioMime): string[] {
  const formatArgs =
    mimeType === 'audio/webm'
      ? ['-f', 'matroska']
      : mimeType === 'audio/mp4'
        ? ['-f', 'mp4']
        : [];

  return [
    '-v', 'error', ...formatArgs, '-i', 'pipe:0', '-f', 's16le', '-ac', '1', '-ar', String(SAMPLE_RATE), 'pipe:1',
  ];
}

function runDecoder(
  command: string,
  args: string[],
  audio: Buffer,
  signal: AbortSignal | undefined,
  timeoutMs: number,
  spawnFn: DecoderSpawnFn,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const wipeChunks = () => {
      for (const chunk of chunks) chunk.fill(0);
      chunks.length = 0;
    };

    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      signal?.removeEventListener('abort', onAbort);
    };

    const child = spawnFn(command, args, { stdio: ['pipe', 'pipe', 'ignore'] });

    const finishError = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      wipeChunks();
      try { child.kill('SIGKILL'); } catch { /* noop */ }
      reject(err);
    };

    const onAbort = () => finishError(new BadRequestException('Audio transcription canceled.'));
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });

    timer = setTimeout(() => {
      finishError(new AudioDecodeTimeoutException());
    }, timeoutMs);
    timer.unref?.();

    child.on('error', err => {
      finishError(err);
    });

    child.stdin.on('error', () => {});

    child.stdout.on('data', (chunk: Buffer) => {
      if (settled) {
        chunk.fill(0);
        return;
      }
      totalBytes += chunk.length;
      chunks.push(chunk);
      if (totalBytes > MAX_PCM_BYTES + BYTES_PER_SECOND) {
        finishError(new BadRequestException('Audio exceeds the 30-second limit.'));
      }
    });

    child.on('close', code => {
      if (settled) return;
      settled = true;
      cleanup();
      if (code !== 0 || totalBytes < 2) {
        wipeChunks();
        reject(new BadRequestException('Audio could not be decoded.'));
        return;
      }
      const combined = Buffer.concat(chunks, totalBytes);
      wipeChunks();
      resolve(combined);
    });

    child.stdin.end(audio);
  });
}

export async function decodeAndValidatePcm16k(
  audio: Buffer,
  signal?: AbortSignal,
  options: DecodePcmOptions = {},
): Promise<{ pcm16k: Buffer; durationMs: number }> {
  const maxConcurrent = options.maxConcurrent ?? getMaxConcurrentTranscriptions();
  if (activeDecoders >= maxConcurrent) {
    throw new ServiceUnavailableException('Transcription service is busy. Try again shortly.');
  }

  const timeoutMs = options.timeoutMs ?? getDecodeTimeoutMs();
  const spawnFn = options.spawnFn ?? spawn;

  activeDecoders += 1;
  let pcm16k: Buffer;
  try {
    try {
      pcm16k = await runDecoder(
        'gst-launch-1.0',
        gstArgsForMime(options.mimeType),
        audio,
        signal,
        timeoutMs,
        spawnFn,
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        pcm16k = await runDecoder(
          'ffmpeg',
          ffmpegArgsForMime(options.mimeType),
          audio,
          signal,
          timeoutMs,
          spawnFn,
        );
      } else if (
        error instanceof BadRequestException ||
        error instanceof AudioDecodeTimeoutException ||
        error instanceof GatewayTimeoutException ||
        error instanceof ServiceUnavailableException
      ) {
        throw error;
      } else {
        throw new BadRequestException('Audio could not be decoded.');
      }
    }
  } finally {
    activeDecoders = Math.max(0, activeDecoders - 1);
  }

  if (pcm16k.length > MAX_PCM_BYTES) {
    pcm16k.fill(0);
    throw new BadRequestException('Audio exceeds the 30-second limit.');
  }

  if (!hasAudibleSignal(pcm16k)) {
    pcm16k.fill(0);
    throw new BadRequestException('No speech detected in the recording.');
  }

  const durationMs = Math.round((pcm16k.length / BYTES_PER_SECOND) * 1000);
  return { pcm16k, durationMs };
}

export function pcm16kToWav(pcm16k: Buffer): Buffer {
  const wav = Buffer.allocUnsafe(44 + pcm16k.length);
  wav.write('RIFF', 0, 'ascii');
  wav.writeUInt32LE(36 + pcm16k.length, 4);
  wav.write('WAVE', 8, 'ascii');
  wav.write('fmt ', 12, 'ascii');
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20); // PCM
  wav.writeUInt16LE(1, 22); // mono
  wav.writeUInt32LE(SAMPLE_RATE, 24);
  wav.writeUInt32LE(BYTES_PER_SECOND, 28);
  wav.writeUInt16LE(2, 32); // block align
  wav.writeUInt16LE(16, 34); // bits per sample
  wav.write('data', 36, 'ascii');
  wav.writeUInt32LE(pcm16k.length, 40);
  pcm16k.copy(wav, 44);
  return wav;
}
