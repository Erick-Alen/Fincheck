import { BadRequestException } from '@nestjs/common';
import { spawn } from 'node:child_process';
import type { SupportedAudioMime } from './speech-transcriber';

export const MAX_AUDIO_BYTES = 5 * 1024 * 1024;
export const SAMPLE_RATE = 16_000;
export const BYTES_PER_SECOND = SAMPLE_RATE * 2;
export const MAX_DURATION_MS = 30_000;
export const MAX_PCM_BYTES = 30 * BYTES_PER_SECOND;

const MP4_BRANDS = new Set(['isom', 'iso2', 'mp41', 'mp42', 'M4A ', 'M4B ', 'dash', 'f4v ']);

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

function runDecoder(command: string, args: string[], audio: Buffer, signal?: AbortSignal): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const wipeChunks = () => {
      for (const chunk of chunks) chunk.fill(0);
      chunks.length = 0;
    };

    const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'ignore'] });

    const finishError = (err: Error) => {
      if (settled) return;
      settled = true;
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

    child.on('error', err => {
      signal?.removeEventListener('abort', onAbort);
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
        signal?.removeEventListener('abort', onAbort);
        finishError(new BadRequestException('Audio exceeds the 30-second limit.'));
      }
    });

    child.on('close', code => {
      signal?.removeEventListener('abort', onAbort);
      if (settled) return;
      settled = true;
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
): Promise<{ pcm16k: Buffer; durationMs: number }> {
  let pcm16k: Buffer;
  try {
    pcm16k = await runDecoder(
      'gst-launch-1.0',
      [
        '-q', 'fdsrc', 'fd=0', '!', 'decodebin', '!', 'audioconvert', '!', 'audioresample',
        '!', `audio/x-raw,format=S16LE,channels=1,rate=${SAMPLE_RATE}`, '!', 'fdsink', 'fd=1',
      ],
      audio,
      signal,
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      pcm16k = await runDecoder(
        'ffmpeg',
        ['-v', 'error', '-i', 'pipe:0', '-f', 's16le', '-ac', '1', '-ar', String(SAMPLE_RATE), 'pipe:1'],
        audio,
        signal,
      );
    } else if (error instanceof BadRequestException) {
      throw error;
    } else {
      throw new BadRequestException('Audio could not be decoded.');
    }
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
