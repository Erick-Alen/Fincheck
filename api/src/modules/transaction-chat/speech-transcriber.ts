export type SupportedAudioMime = 'audio/webm' | 'audio/mp4';

export type TranscribeAudioInput = {
  audio: Buffer;
  pcm16k: Buffer;
  mimeType: SupportedAudioMime;
  durationMs: number;
  language: 'pt';
  signal: AbortSignal;
};

export abstract class SpeechTranscriber {
  readonly enabled?: boolean;
  readonly providerName?: string;
  abstract transcribe(input: TranscribeAudioInput): Promise<string>;
}
