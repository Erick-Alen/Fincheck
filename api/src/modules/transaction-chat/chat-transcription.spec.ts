import { INestApplication, Logger } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { createHash, randomUUID } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PrismaService } from 'src/shared/database/prisma.service';
import { makeCorruptMp4, makeCorruptWebm, makeMp4Clip, makeWebmClip } from '../../../test/audio-fixtures';
import { createIntegrationApp } from '../../../test/create-integration-app';
import { SpeechTranscriber, TranscribeAudioInput } from './speech-transcriber';

const route = '/transaction-chat/transcriptions';

function wsAcceptKey(secKey: string) {
  return createHash('sha1').update(secKey + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
}

function encodeWsTextFrame(text: string): Buffer {
  const payload = Buffer.from(text, 'utf8');
  if (payload.length < 126) {
    return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
  }
  const header = Buffer.alloc(4);
  header[0] = 0x81;
  header[1] = 126;
  header.writeUInt16BE(payload.length, 2);
  return Buffer.concat([header, payload]);
}

function tryReadWsFrame(buf: Buffer): { opcode: number; payload: Buffer; rest: Buffer } | undefined {
  if (buf.length < 2) return undefined;
  const opcode = buf[0] & 0x0f;
  const masked = (buf[1] & 0x80) !== 0;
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
  const maskLen = masked ? 4 : 0;
  if (buf.length < offset + maskLen + len) return undefined;
  const mask = masked ? buf.subarray(offset, offset + 4) : undefined;
  offset += maskLen;
  const payload = Buffer.from(buf.subarray(offset, offset + len));
  if (mask) {
    for (let i = 0; i < payload.length; i += 1) {
      payload[i] ^= mask[i % 4];
    }
  }
  return { opcode, payload, rest: buf.subarray(offset + len) };
}

describe('Chat transcription route', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let close: () => Promise<void>;
  let userId: string;
  let otherId: string;
  let token: string;
  let otherToken: string;
  const transcribe = vi.fn<SpeechTranscriber['transcribe']>();

  beforeAll(async () => {
    ({ app, prisma, close } = await createIntegrationApp(undefined, {
      enabled: true,
      providerName: 'test-stt',
      transcribe,
    }));
  });

  beforeEach(async () => {
    transcribe.mockReset().mockResolvedValue('Gastei 45 reais e 90 centavos no almoço.');

    async function seedUser() {
      const id = randomUUID();
      await prisma.user.create({
        data: { id, name: 'Speech User', email: `${id}@example.test`, password: 'unused' },
      });
      return id;
    }

    [userId, otherId] = await Promise.all([seedUser(), seedUser()]);
    const jwt = app.get(JwtService);
    token = `Bearer ${jwt.sign({ sub: userId })}`;
    otherToken = `Bearer ${jwt.sign({ sub: otherId })}`;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (prisma && userId) {
      await prisma.user.deleteMany({ where: { id: { in: [userId, otherId] } } });
    }
  });

  afterAll(async () => {
    await close?.();
  });

  it('returns bounded text for supported audio', async () => {
    const webm = makeWebmClip({ seconds: 1 });
    const mp4 = makeMp4Clip({ seconds: 1 });

    transcribe.mockResolvedValueOnce('Gastei 45 reais e 90 centavos no almoço.');
    const webmRes = await request(app.getHttpServer())
      .post(route)
      .set('Authorization', token)
      .attach('audio', webm, { filename: 'clip.webm', contentType: 'audio/webm;codecs=opus' })
      .expect(200);
    expect(webmRes.body).toEqual({ text: 'Gastei 45 reais e 90 centavos no almoço.' });

    transcribe.mockResolvedValueOnce('Paguei 20 reais no metrô hoje.');
    const mp4Res = await request(app.getHttpServer())
      .post(route)
      .set('Authorization', token)
      .attach('audio', mp4, { filename: 'clip.m4a', contentType: 'audio/mp4' })
      .expect(200);
    expect(mp4Res.body).toEqual({ text: 'Paguei 20 reais no metrô hoje.' });

    transcribe.mockResolvedValueOnce('palavra '.repeat(200));
    const boundedRes = await request(app.getHttpServer())
      .post(route)
      .set('Authorization', token)
      .attach('audio', webm, { filename: 'long.webm', contentType: 'audio/webm' })
      .expect(200);
    expect(boundedRes.body.text.length).toBeGreaterThan(0);
    expect(boundedRes.body.text.length).toBeLessThanOrEqual(1000);
  });

  it('rejects invalid or empty speech', async () => {
    await request(app.getHttpServer()).post(route).set('Authorization', token).field('note', 'missing').expect(400);

    await request(app.getHttpServer())
      .post(route)
      .set('Authorization', token)
      .attach('audio', Buffer.alloc(0), { filename: 'empty.webm', contentType: 'audio/webm' })
      .expect(400);

    await request(app.getHttpServer())
      .post(route)
      .set('Authorization', token)
      .attach('audio', makeCorruptWebm(), { filename: 'corrupt.webm', contentType: 'audio/webm' })
      .expect(400);

    await request(app.getHttpServer())
      .post(route)
      .set('Authorization', token)
      .attach('audio', makeCorruptMp4(), { filename: 'corrupt.mp4', contentType: 'audio/mp4' })
      .expect(400);

    await request(app.getHttpServer())
      .post(route)
      .set('Authorization', token)
      .attach('audio', makeWebmClip({ seconds: 1, silent: true }), { filename: 'silent.webm', contentType: 'audio/webm' })
      .expect(400);

    await request(app.getHttpServer())
      .post(route)
      .set('Authorization', token)
      .attach('audio', makeWebmClip({ seconds: 30.5 }), { filename: 'too-long.webm', contentType: 'audio/webm' })
      .expect(400);

    expect(transcribe).not.toHaveBeenCalled();

    // M4: the 6 invalid attempts above consumed userId's per-minute quota before decode.
    await request(app.getHttpServer())
      .post(route)
      .set('Authorization', token)
      .attach('audio', makeWebmClip({ seconds: 1 }), { filename: 'quota-hit.webm', contentType: 'audio/webm' })
      .expect(429);

    transcribe.mockResolvedValueOnce('   ');
    await request(app.getHttpServer())
      .post(route)
      .set('Authorization', otherToken)
      .attach('audio', makeWebmClip({ seconds: 1 }), { filename: 'blank.webm', contentType: 'audio/webm' })
      .expect(400);

    transcribe.mockResolvedValueOnce('Clipe exato no limite de trinta segundos.');
    const boundaryRes = await request(app.getHttpServer())
      .post(route)
      .set('Authorization', otherToken)
      .attach('audio', makeWebmClip({ seconds: 30 }), { filename: 'boundary.webm', contentType: 'audio/webm' })
      .expect(200);
    expect(boundaryRes.body).toEqual({ text: 'Clipe exato no limite de trinta segundos.' });
  });

  it('authenticates before transcription', async () => {
    const clip = makeWebmClip({ seconds: 1 });

    await request(app.getHttpServer())
      .post(route)
      .attach('audio', clip, { filename: 'clip.webm', contentType: 'audio/webm' })
      .expect(401);

    await request(app.getHttpServer())
      .post(route)
      .set('Authorization', 'Bearer invalid-jwt-token')
      .attach('audio', clip, { filename: 'clip.webm', contentType: 'audio/webm' })
      .expect(401);

    expect(transcribe).not.toHaveBeenCalled();
  });

  it('rejects oversized uploads', async () => {
    const oversized = Buffer.alloc(5 * 1024 * 1024 + 1, 0x1a);

    await request(app.getHttpServer())
      .post(route)
      .set('Authorization', token)
      .attach('audio', oversized, { filename: 'huge.webm', contentType: 'audio/webm' })
      .expect(413);

    expect(transcribe).not.toHaveBeenCalled();
  });

  it('rejects unsupported media', async () => {
    const webm = makeWebmClip({ seconds: 1 });
    const mp4 = makeMp4Clip({ seconds: 1 });

    await request(app.getHttpServer())
      .post(route)
      .set('Authorization', token)
      .attach('audio', Buffer.from('RIFF0000WAVEfmt '), { filename: 'clip.wav', contentType: 'audio/wav' })
      .expect(415);

    await request(app.getHttpServer())
      .post(route)
      .set('Authorization', token)
      .attach('audio', Buffer.from('plain text'), { filename: 'clip.txt', contentType: 'text/plain' })
      .expect(415);

    await request(app.getHttpServer())
      .post(route)
      .set('Authorization', token)
      .attach('audio', mp4, { filename: 'mismatch.webm', contentType: 'audio/webm' })
      .expect(415);

    await request(app.getHttpServer())
      .post(route)
      .set('Authorization', token)
      .attach('audio', webm, { filename: 'mismatch.mp4', contentType: 'audio/mp4' })
      .expect(415);

    await request(app.getHttpServer())
      .post(route)
      .set('Authorization', token)
      .attach('audio', Buffer.from('not-ebml-content'), { filename: 'fake.webm', contentType: 'audio/webm' })
      .expect(415);

    expect(transcribe).not.toHaveBeenCalled();
  });

  it('limits overlapping and repeated requests', async () => {
    const clip = makeWebmClip({ seconds: 1 });
    let releaseFirst!: (text: string) => void;
    let markStarted!: () => void;
    const started = new Promise<void>(resolve => { markStarted = resolve; });

    transcribe.mockImplementationOnce(() => {
      markStarted();
      return new Promise<string>(resolve => { releaseFirst = resolve; });
    });

    const firstPromise = request(app.getHttpServer())
      .post(route)
      .set('Authorization', token)
      .attach('audio', clip, { filename: 'first.webm', contentType: 'audio/webm' })
      .then(res => res);

    await started;
    expect(transcribe).toHaveBeenCalledTimes(1);

    await request(app.getHttpServer())
      .post(route)
      .set('Authorization', token)
      .attach('audio', clip, { filename: 'overlap.webm', contentType: 'audio/webm' })
      .expect(429);
    expect(transcribe).toHaveBeenCalledTimes(1);

    const otherDuringInFlight = await request(app.getHttpServer())
      .post(route)
      .set('Authorization', otherToken)
      .attach('audio', clip, { filename: 'other.webm', contentType: 'audio/webm' })
      .expect(200);
    expect(otherDuringInFlight.body).toEqual({ text: 'Gastei 45 reais e 90 centavos no almoço.' });
    expect(transcribe).toHaveBeenCalledTimes(2);

    releaseFirst('Primeira tentativa concluída.');
    const firstRes = await firstPromise;
    expect(firstRes.status).toBe(200);
    expect(firstRes.body).toEqual({ text: 'Primeira tentativa concluída.' });

    for (let attempt = 2; attempt <= 6; attempt += 1) {
      await request(app.getHttpServer())
        .post(route)
        .set('Authorization', token)
        .attach('audio', clip, { filename: `attempt-${attempt}.webm`, contentType: 'audio/webm' })
        .expect(200);
    }
    expect(transcribe).toHaveBeenCalledTimes(7);

    await request(app.getHttpServer())
      .post(route)
      .set('Authorization', token)
      .attach('audio', clip, { filename: 'attempt-7.webm', contentType: 'audio/webm' })
      .expect(429);
    expect(transcribe).toHaveBeenCalledTimes(7);

    await request(app.getHttpServer())
      .post(route)
      .set('Authorization', otherToken)
      .attach('audio', clip, { filename: 'other-2.webm', contentType: 'audio/webm' })
      .expect(200);
    expect(transcribe).toHaveBeenCalledTimes(8);
  });

  it('reports provider failures without fallback', async () => {
    const clip = makeWebmClip({ seconds: 1 });
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    const prevProvider = process.env.EXPENSE_CHAT_STT_PROVIDER;
    delete process.env.EXPENSE_CHAT_STT_PROVIDER;
    const disabledApp = await createIntegrationApp();
    try {
      const disabledJwt = disabledApp.app.get(JwtService);
      const disabledToken = `Bearer ${disabledJwt.sign({ sub: userId })}`;
      await request(disabledApp.app.getHttpServer())
        .post(route)
        .set('Authorization', disabledToken)
        .attach('audio', clip, { filename: 'disabled.webm', contentType: 'audio/webm' })
        .expect(503);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      if (prevProvider !== undefined) process.env.EXPENSE_CHAT_STT_PROVIDER = prevProvider;
      await disabledApp.close();
    }

    transcribe.mockRejectedValueOnce(new Error('Transcriber unreachable'));
    await request(app.getHttpServer())
      .post(route)
      .set('Authorization', token)
      .attach('audio', clip, { filename: 'unavailable.webm', contentType: 'audio/webm' })
      .expect(503);
    expect(fetchSpy).not.toHaveBeenCalled();

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      let observedSignal: AbortSignal | undefined;
      let markInFlight!: () => void;
      const inFlight = new Promise<void>(resolve => { markInFlight = resolve; });

      transcribe.mockImplementationOnce(({ signal }) => {
        observedSignal = signal;
        markInFlight();
        return new Promise<string>(() => {});
      });

      const pendingReq = request(app.getHttpServer())
        .post(route)
        .set('Authorization', token)
        .attach('audio', clip, { filename: 'timeout.webm', contentType: 'audio/webm' })
        .then(res => res);

      await inFlight;
      await vi.advanceTimersByTimeAsync(20_000);
      const timeoutRes = await pendingReq;
      expect(timeoutRes.status).toBe(503);
      expect(observedSignal?.aborted).toBe(true);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('releases audio without retaining content', async () => {
    const clip = makeWebmClip({ seconds: 1 });
    const logs: string[] = [];
    const recordLog = (...args: unknown[]) => { logs.push(args.map(String).join(' ')); };
    vi.spyOn(Logger.prototype, 'log').mockImplementation(recordLog);
    vi.spyOn(Logger.prototype, 'warn').mockImplementation(recordLog);
    vi.spyOn(Logger.prototype, 'error').mockImplementation(recordLog);
    vi.spyOn(Logger.prototype, 'debug').mockImplementation(recordLog);

    const captured: { audio: Buffer; pcm16k: Buffer }[] = [];

    transcribe.mockImplementationOnce(async (input: TranscribeAudioInput) => {
      captured.push({ audio: input.audio, pcm16k: input.pcm16k });
      expect(input.audio.some(byte => byte !== 0)).toBe(true);
      expect(input.pcm16k.some(byte => byte !== 0)).toBe(true);
      return 'Segredo confidencial do áudio 9182';
    });

    await request(app.getHttpServer())
      .post(route)
      .set('Authorization', token)
      .attach('audio', clip, { filename: 'secret.webm', contentType: 'audio/webm' })
      .expect(200);

    expect(captured[0].audio.every(byte => byte === 0)).toBe(true);
    expect(captured[0].pcm16k.every(byte => byte === 0)).toBe(true);

    transcribe.mockImplementationOnce(async (input: TranscribeAudioInput) => {
      captured.push({ audio: input.audio, pcm16k: input.pcm16k });
      throw new Error('Upstream crashSegredo9182');
    });

    await request(app.getHttpServer())
      .post(route)
      .set('Authorization', token)
      .attach('audio', clip, { filename: 'fail-secret.webm', contentType: 'audio/webm' })
      .expect(503);

    expect(captured[1].audio.every(byte => byte === 0)).toBe(true);
    expect(captured[1].pcm16k.every(byte => byte === 0)).toBe(true);

    // Client cancellation mid-flight
    const httpServer = app.getHttpServer() as http.Server;
    if (!httpServer.listening) {
      await new Promise<void>(resolve => httpServer.listen(0, '127.0.0.1', resolve));
    }
    const { port } = httpServer.address() as AddressInfo;

    let cancelSignal: AbortSignal | undefined;
    let markCancelStarted!: () => void;
    const cancelStarted = new Promise<void>(resolve => { markCancelStarted = resolve; });
    let cancelSettled!: () => void;
    const settledPromise = new Promise<void>(resolve => { cancelSettled = resolve; });

    transcribe.mockImplementationOnce((input: TranscribeAudioInput) => {
      captured.push({ audio: input.audio, pcm16k: input.pcm16k });
      cancelSignal = input.signal;
      markCancelStarted();
      return new Promise<string>((_, reject) => {
        input.signal.addEventListener('abort', () => {
          reject(new Error('Client aborted'));
          setImmediate(cancelSettled);
        }, { once: true });
      });
    });

    const boundary = '----CancelTestBoundary';
    const multipartBody = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="audio"; filename="cancel.webm"\r\nContent-Type: audio/webm\r\n\r\n`),
      clip,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);

    const rawReq = http.request({
      hostname: '127.0.0.1',
      port,
      path: route,
      method: 'POST',
      headers: {
        Authorization: token,
        'Content-Type': `multipart/form-data; boundary=${boundary}`,
        'Content-Length': multipartBody.length,
      },
    });
    rawReq.on('error', () => {});
    rawReq.end(multipartBody);

    await cancelStarted;
    rawReq.destroy();
    await settledPromise;
    await new Promise(resolve => setTimeout(resolve, 30));

    expect(cancelSignal?.aborted).toBe(true);
    expect(captured[2].audio.every(byte => byte === 0)).toBe(true);
    expect(captured[2].pcm16k.every(byte => byte === 0)).toBe(true);

    // Confirm concurrency lock was released and no data reached DB or logs
    await request(app.getHttpServer())
      .post(route)
      .set('Authorization', token)
      .attach('audio', clip, { filename: 'after-cancel.webm', contentType: 'audio/webm' })
      .expect(200);

    expect(await prisma.transaction.count({ where: { userId } })).toBe(0);
    expect(await prisma.expenseChatProposal.count({ where: { userId } })).toBe(0);

    const combinedLogs = logs.join('\n');
    expect(combinedLogs).not.toContain('Segredo confidencial');
    expect(combinedLogs).not.toContain('9182');
    expect(combinedLogs).not.toContain('secret.webm');
  });

  it('reports only operational metadata', async () => {
    const clip = makeWebmClip({ seconds: 1 });
    const entries: string[] = [];
    const capture = (msg: unknown) => { entries.push(String(msg)); };
    vi.spyOn(Logger.prototype, 'log').mockImplementation(capture);
    vi.spyOn(Logger.prototype, 'warn').mockImplementation(capture);

    transcribe.mockResolvedValueOnce('Mensagem privada de áudio R$ 88,35');
    await request(app.getHttpServer())
      .post(route)
      .set('Authorization', token)
      .attach('audio', clip, { filename: 'private-voice.webm', contentType: 'audio/webm' })
      .expect(200);

    transcribe.mockRejectedValueOnce(new Error('Private internal message 88,35'));
    await request(app.getHttpServer())
      .post(route)
      .set('Authorization', token)
      .attach('audio', clip, { filename: 'private-fail.webm', contentType: 'audio/webm' })
      .expect(503);

    const metadata = entries
      .filter(line => line.includes('"chat_transcription"'))
      .map(line => JSON.parse(line));

    expect(metadata).toEqual([
      expect.objectContaining({
        event: 'chat_transcription',
        outcome: 'ok',
        statusCode: 200,
        elapsedMs: expect.any(Number),
      }),
      expect.objectContaining({
        event: 'chat_transcription',
        outcome: 'provider_unavailable',
        statusCode: 503,
        elapsedMs: expect.any(Number),
      }),
    ]);

    for (const item of metadata) {
      expect(item.elapsedMs).toBeGreaterThanOrEqual(0);
      expect(Object.keys(item).sort()).toEqual(['elapsedMs', 'event', 'outcome', 'provider', 'statusCode']);
    }

    const rawLogs = entries.join('\n');
    expect(rawLogs).not.toContain('Mensagem privada');
    expect(rawLogs).not.toContain('88,35');
    expect(rawLogs).not.toContain('private-voice');
  });

  it('switches transcribers through startup configuration', async () => {
    const clip = makeWebmClip({ seconds: 1 });
    let whisperCalls = 0;
    let whisperSawWav = false;
    let sherpaCalls = 0;
    let sherpaSampleRate = 0;
    let sherpaSawDone = false;

    const whisperServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', chunk => chunks.push(chunk));
      req.on('end', () => {
        whisperCalls += 1;
        const body = Buffer.concat(chunks);
        if (req.url === '/inference' && body.includes(Buffer.from('RIFF')) && body.includes(Buffer.from('WAVE'))) {
          whisperSawWav = true;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ text: 'Gastei 30 reais hoje na Carteira.' }));
      });
    });
    await new Promise<void>(resolve => whisperServer.listen(0, '127.0.0.1', resolve));
    const whisperPort = (whisperServer.address() as AddressInfo).port;

    const sherpaServer = http.createServer();
    sherpaServer.on('upgrade', (req, socket) => {
      const key = req.headers['sec-websocket-key'];
      if (typeof key !== 'string') {
        socket.destroy();
        return;
      }
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${wsAcceptKey(key)}\r\n\r\n`,
      );
      let buffer = Buffer.alloc(0);
      socket.on('data', chunk => {
        buffer = Buffer.concat([buffer, chunk]);
        while (true) {
          const frame = tryReadWsFrame(buffer);
          if (!frame) break;
          buffer = frame.rest;
          if (frame.opcode === 0x2 && frame.payload.length > 8) {
            sherpaCalls += 1;
            sherpaSampleRate = frame.payload.readInt32LE(0);
            socket.write(encodeWsTextFrame(JSON.stringify({ text: 'Gastei 30 reais hoje na Carteira.' })));
          } else if (frame.opcode === 0x1 && frame.payload.toString('utf8') === 'Done') {
            sherpaSawDone = true;
            socket.end();
          }
        }
      });
    });
    await new Promise<void>(resolve => sherpaServer.listen(0, '127.0.0.1', resolve));
    const sherpaPort = (sherpaServer.address() as AddressInfo).port;

    const savedEnv = {
      provider: process.env.EXPENSE_CHAT_STT_PROVIDER,
      url: process.env.EXPENSE_CHAT_STT_URL,
      model: process.env.EXPENSE_CHAT_STT_MODEL,
    };

    try {
      process.env.EXPENSE_CHAT_STT_PROVIDER = 'whisper-cpp';
      process.env.EXPENSE_CHAT_STT_URL = `http://127.0.0.1:${whisperPort}`;
      process.env.EXPENSE_CHAT_STT_MODEL = 'ggml-medium.bin';
      const firstBoot = await createIntegrationApp();
      let whisperRes!: request.Response;
      try {
        const firstToken = `Bearer ${firstBoot.app.get(JwtService).sign({ sub: userId })}`;
        whisperRes = await request(firstBoot.app.getHttpServer())
          .post(route)
          .set('Authorization', firstToken)
          .attach('audio', clip, { filename: 'clip.webm', contentType: 'audio/webm' })
          .expect(200);
        expect(whisperRes.body).toEqual({ text: 'Gastei 30 reais hoje na Carteira.' });
        expect(whisperCalls).toBe(1);
        expect(whisperSawWav).toBe(true);
        expect(sherpaCalls).toBe(0);
      } finally {
        await firstBoot.close();
      }

      process.env.EXPENSE_CHAT_STT_PROVIDER = 'sherpa-onnx';
      process.env.EXPENSE_CHAT_STT_URL = `ws://127.0.0.1:${sherpaPort}`;
      process.env.EXPENSE_CHAT_STT_MODEL = 'orukeet-v0.1.0';
      const secondBoot = await createIntegrationApp();
      try {
        const secondToken = `Bearer ${secondBoot.app.get(JwtService).sign({ sub: userId })}`;
        const sherpaRes = await request(secondBoot.app.getHttpServer())
          .post(route)
          .set('Authorization', secondToken)
          .attach('audio', clip, { filename: 'clip.webm', contentType: 'audio/webm' })
          .expect(200);
        expect(sherpaRes.body).toEqual(whisperRes.body);
        expect(sherpaCalls).toBe(1);
        expect(sherpaSampleRate).toBe(16000);
        expect(sherpaSawDone).toBe(true);
        expect(whisperCalls).toBe(1);
      } finally {
        await secondBoot.close();
      }
    } finally {
      if (savedEnv.provider === undefined) delete process.env.EXPENSE_CHAT_STT_PROVIDER;
      else process.env.EXPENSE_CHAT_STT_PROVIDER = savedEnv.provider;
      if (savedEnv.url === undefined) delete process.env.EXPENSE_CHAT_STT_URL;
      else process.env.EXPENSE_CHAT_STT_URL = savedEnv.url;
      if (savedEnv.model === undefined) delete process.env.EXPENSE_CHAT_STT_MODEL;
      else process.env.EXPENSE_CHAT_STT_MODEL = savedEnv.model;
      await new Promise<void>(resolve => whisperServer.close(() => resolve()));
      await new Promise<void>(resolve => sherpaServer.close(() => resolve()));
    }
  });
});
