import { randomBytes } from 'node:crypto';
import * as net from 'node:net';
import * as tls from 'node:tls';
import { parsePositiveIntEnv, pcm16kToWav, SAMPLE_RATE } from './audio-clip';
import { SpeechTranscriber, TranscribeAudioInput } from './speech-transcriber';

export const DEFAULT_STT_TIMEOUT_MS = 20_000;

export function getSttTimeoutMs(): number {
  return parsePositiveIntEnv(process.env.EXPENSE_CHAT_STT_TIMEOUT_MS, DEFAULT_STT_TIMEOUT_MS);
}

function combineAbortSignals(signal: AbortSignal, timeoutMs: number): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const anyFn = (AbortSignal as typeof AbortSignal & { any?: (signals: AbortSignal[]) => AbortSignal }).any;
  if (typeof anyFn === 'function') {
    return anyFn([signal, timeoutSignal]);
  }
  return timeoutSignal;
}

export class WhisperCppSpeechTranscriber implements SpeechTranscriber {
  readonly enabled = true;
  readonly providerName = 'whisper-cpp';

  constructor(
    private readonly url: URL,
    private readonly model: string,
    private readonly timeoutMs: number = getSttTimeoutMs(),
  ) {}

  async transcribe({ pcm16k, language, signal }: TranscribeAudioInput): Promise<string> {
    const wav = pcm16kToWav(pcm16k);
    const boundary = `----FincheckWhisper${randomBytes(12).toString('hex')}`;
    const body = Buffer.concat([
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="clip.wav"\r\nContent-Type: audio/wav\r\n\r\n`,
        'utf8',
      ),
      wav,
      Buffer.from(
        `\r\n--${boundary}\r\nContent-Disposition: form-data; name="language"\r\n\r\n${language}\r\n` +
        `--${boundary}\r\nContent-Disposition: form-data; name="model"\r\n\r\n${this.model}\r\n` +
        `--${boundary}\r\nContent-Disposition: form-data; name="response_format"\r\n\r\njson\r\n` +
        `--${boundary}\r\nContent-Disposition: form-data; name="temperature"\r\n\r\n0.0\r\n` +
        `--${boundary}--\r\n`,
        'utf8',
      ),
    ]);
    wav.fill(0);

    try {
      const response = await fetch(this.url, {
        method: 'POST',
        headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` },
        body,
        redirect: 'error',
        signal: combineAbortSignals(signal, this.timeoutMs),
      });
      if (!response.ok) {
        throw new Error('Whisper transcription request failed');
      }
      const data = (await response.json()) as { text?: unknown };
      return typeof data.text === 'string' ? data.text : '';
    } finally {
      body.fill(0);
    }
  }
}

function buildMaskedWsFrame(opcode: number, payload: Buffer): Buffer {
  const mask = randomBytes(4);
  let header: Buffer;
  if (payload.length < 126) {
    header = Buffer.from([0x80 | opcode, 0x80 | payload.length]);
  } else if (payload.length < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(payload.length, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(payload.length), 2);
  }
  const masked = Buffer.allocUnsafe(payload.length);
  for (let i = 0; i < payload.length; i += 1) {
    masked[i] = payload[i] ^ mask[i % 4];
  }
  const frame = Buffer.concat([header, mask, masked]);
  masked.fill(0);
  return frame;
}

function readServerWsFrame(buf: Buffer): { opcode: number; payload: Buffer; rest: Buffer } | undefined {
  if (buf.length < 2) return undefined;
  const opcode = buf[0] & 0x0f;
  const isMasked = (buf[1] & 0x80) !== 0;
  let len = buf[1] & 0x7f;
  let offset = 2;
  if (len === 126) {
    if (buf.length < 4) return undefined;
    len = buf.readUInt16BE(2);
    offset = 4;
  } else if (len === 127) {
    if (buf.length < 10) return undefined;
    len = Number(buf.readBigUInt64BE(2));
    offset = 10;
  }
  const maskBytes = isMasked ? 4 : 0;
  if (buf.length < offset + maskBytes + len) return undefined;
  const mask = isMasked ? buf.subarray(offset, offset + 4) : undefined;
  offset += maskBytes;
  const payload = Buffer.from(buf.subarray(offset, offset + len));
  if (mask) {
    for (let i = 0; i < payload.length; i += 1) {
      payload[i] ^= mask[i % 4];
    }
  }
  return { opcode, payload, rest: buf.subarray(offset + len) };
}

export class SherpaOnnxSpeechTranscriber implements SpeechTranscriber {
  readonly enabled = true;
  readonly providerName = 'sherpa-onnx';

  constructor(
    private readonly url: URL,
    private readonly model: string,
    private readonly timeoutMs: number = getSttTimeoutMs(),
  ) {}

  transcribe({ pcm16k, signal }: TranscribeAudioInput): Promise<string> {
    const sampleCount = Math.floor(pcm16k.length / 2);
    const floatBytes = sampleCount * 4;
    const payload = Buffer.allocUnsafe(8 + floatBytes);
    payload.writeInt32LE(SAMPLE_RATE, 0);
    payload.writeInt32LE(floatBytes, 4);
    for (let i = 0; i < sampleCount; i += 1) {
      payload.writeFloatLE(pcm16k.readInt16LE(i * 2) / 32768, 8 + i * 4);
    }

    const binaryFrame = buildMaskedWsFrame(0x2, payload);
    payload.fill(0);

    const isSecure = this.url.protocol === 'wss:' || this.url.protocol === 'https:';
    const port = Number(this.url.port) || (isSecure ? 443 : 80);
    const host = this.url.hostname;
    const path = `${this.url.pathname || '/'}${this.url.search}`;

    return new Promise<string>((resolve, reject) => {
      let settled = false;
      const socket = isSecure
        ? tls.connect({ host, port, servername: host })
        : net.connect({ host, port });

      let timer: ReturnType<typeof setTimeout> | undefined;

      const cleanup = () => {
        if (timer) {
          clearTimeout(timer);
          timer = undefined;
        }
        binaryFrame.fill(0);
        signal.removeEventListener('abort', onAbort);
      };

      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        socket.destroy();
        reject(err);
      };

      const onAbort = () => fail(new Error('Sherpa transcription aborted'));
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });

      timer = setTimeout(() => {
        fail(new Error('Sherpa transcription timed out'));
      }, this.timeoutMs);
      timer.unref?.();

      let upgraded = false;
      let incoming = Buffer.alloc(0);

      socket.on('error', () => fail(new Error('Sherpa transcription connection failed')));
      socket.on('close', () => {
        if (!settled) fail(new Error('Sherpa connection closed before reply'));
      });

      socket.on('connect', () => {
        if (isSecure) return;
        const key = randomBytes(16).toString('base64');
        socket.write(
          `GET ${path} HTTP/1.1\r\n` +
          `Host: ${host}:${port}\r\n` +
          'Upgrade: websocket\r\n' +
          'Connection: Upgrade\r\n' +
          `Sec-WebSocket-Key: ${key}\r\n` +
          `X-Fincheck-Model: ${this.model}\r\n` +
          'Sec-WebSocket-Version: 13\r\n\r\n',
        );
      });

      socket.on('secureConnect', () => {
        const key = randomBytes(16).toString('base64');
        socket.write(
          `GET ${path} HTTP/1.1\r\n` +
          `Host: ${host}:${port}\r\n` +
          'Upgrade: websocket\r\n' +
          'Connection: Upgrade\r\n' +
          `Sec-WebSocket-Key: ${key}\r\n` +
          `X-Fincheck-Model: ${this.model}\r\n` +
          'Sec-WebSocket-Version: 13\r\n\r\n',
        );
      });

      socket.on('data', chunk => {
        incoming = Buffer.concat([incoming, chunk]);
        if (!upgraded) {
          const headerEnd = incoming.indexOf('\r\n\r\n');
          if (headerEnd === -1) return;
          const statusLine = incoming.subarray(0, headerEnd).toString('latin1').split('\r\n')[0];
          if (!statusLine.includes(' 101 ')) {
            fail(new Error('Sherpa WebSocket upgrade rejected'));
            return;
          }
          upgraded = true;
          incoming = incoming.subarray(headerEnd + 4);
          socket.write(binaryFrame);
          binaryFrame.fill(0);
        }

        while (upgraded && !settled) {
          const frame = readServerWsFrame(incoming);
          if (!frame) break;
          incoming = frame.rest;
          if (frame.opcode === 0x1) {
            try {
              const parsed = JSON.parse(frame.payload.toString('utf8')) as { text?: unknown };
              frame.payload.fill(0);
              settled = true;
              cleanup();
              socket.write(buildMaskedWsFrame(0x1, Buffer.from('Done', 'utf8')));
              socket.end();
              resolve(typeof parsed.text === 'string' ? parsed.text : '');
            } catch {
              frame.payload.fill(0);
              fail(new Error('Invalid Sherpa response'));
            }
            return;
          }
        }
      });
    });
  }
}

export function configuredSpeechTranscriber(): SpeechTranscriber {
  const provider = process.env.EXPENSE_CHAT_STT_PROVIDER?.trim();
  const model = process.env.EXPENSE_CHAT_STT_MODEL?.trim();
  if (!provider) {
    return {
      enabled: false,
      providerName: 'disabled',
      async transcribe() {
        throw new Error('Speech transcription is disabled');
      },
    };
  }
  if (!model) {
    throw new Error('EXPENSE_CHAT_STT_MODEL is required when EXPENSE_CHAT_STT_PROVIDER is set');
  }

  switch (provider) {
    case 'whisper-cpp': {
      const base = new URL(process.env.EXPENSE_CHAT_STT_URL || 'http://127.0.0.1:51882');
      if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password) {
        throw new Error('EXPENSE_CHAT_STT_URL must be an HTTP(S) URL without credentials');
      }
      if (base.pathname === '/') {
        base.pathname = '/inference';
      }
      return new WhisperCppSpeechTranscriber(base, model);
    }
    case 'sherpa-onnx': {
      const url = new URL(process.env.EXPENSE_CHAT_STT_URL || 'ws://127.0.0.1:6006');
      if (!['ws:', 'wss:', 'http:', 'https:'].includes(url.protocol) || url.username || url.password) {
        throw new Error('EXPENSE_CHAT_STT_URL must be a WS(S) or HTTP(S) URL without credentials');
      }
      return new SherpaOnnxSpeechTranscriber(url, model);
    }
    default:
      throw new Error('EXPENSE_CHAT_STT_PROVIDER must be whisper-cpp or sherpa-onnx');
  }
}
