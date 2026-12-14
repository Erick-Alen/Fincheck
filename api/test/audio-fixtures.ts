import { execFileSync } from 'node:child_process';

const cache = new Map<string, Buffer>();

export function makeWebmClip({ seconds = 1, silent = false }: { seconds?: number; silent?: boolean } = {}): Buffer {
  const key = `webm:${seconds}:${silent}`;
  const existing = cache.get(key);
  if (existing) return Buffer.from(existing);

  const buffers = Math.round(seconds * 10);
  const wave = silent ? 'silence' : 'sine';
  const out = execFileSync('gst-launch-1.0', [
    '-q',
    'audiotestsrc', `num-buffers=${buffers}`, 'samplesperbuffer=1600', 'freq=440', `wave=${wave}`,
    '!', 'audio/x-raw,format=S16LE,rate=16000,channels=1',
    '!', 'audioconvert', '!', 'opusenc', '!', 'webmmux', '!', 'fdsink', 'fd=1',
  ]);
  cache.set(key, out);
  return Buffer.from(out);
}

export function makeMp4Clip({ seconds = 1, silent = false }: { seconds?: number; silent?: boolean } = {}): Buffer {
  const key = `mp4:${seconds}:${silent}`;
  const existing = cache.get(key);
  if (existing) return Buffer.from(existing);

  const buffers = Math.round(seconds * 10);
  const wave = silent ? 'silence' : 'sine';
  const out = execFileSync('gst-launch-1.0', [
    '-q',
    'audiotestsrc', `num-buffers=${buffers}`, 'samplesperbuffer=1600', 'freq=440', `wave=${wave}`,
    '!', 'audio/x-raw,format=S16LE,rate=16000,channels=1',
    '!', 'audioconvert', '!', 'voaacenc', '!', 'mp4mux', 'fragment-duration=100', '!', 'fdsink', 'fd=1',
  ]);
  cache.set(key, out);
  return Buffer.from(out);
}

export function makeCorruptWebm(): Buffer {
  const valid = makeWebmClip({ seconds: 0.5 });
  // Keep valid EBML + DocType=webm header (~35 bytes), corrupt segment payload
  return Buffer.concat([valid.subarray(0, 36), Buffer.from([0x18, 0x53, 0x80, 0x67, 0xff, 0x00, 0xde, 0xad])]);
}

export function makeCorruptMp4(): Buffer {
  const valid = makeMp4Clip({ seconds: 0.5 });
  // Keep valid ftyp box (first 24 bytes), append truncated moov box claiming 4096 bytes
  const brokenMoov = Buffer.from([0x00, 0x00, 0x10, 0x00, 0x6d, 0x6f, 0x6f, 0x76, 0x00, 0x01]);
  return Buffer.concat([valid.subarray(0, 24), brokenMoov]);
}
